"""溯的博客文章 API：Bearer 鉴权、串行写入、构建失败回滚、原子发布。

只依赖 Python 标准库。

  python3 api/blog_api.py serve    # 由 systemd 运行，监听 127.0.0.1:18950
  python3 api/blog_api.py publish  # 构建并发布当前仓库（部署脚本使用，不经过 HTTP）

配置全部来自环境变量（生产环境由 systemd 的 EnvironmentFile=.env 提供）：
  BLOG_API_TOKEN     必填，长期随机 token
  BLOG_REPO_DIR      代码目录，默认为本文件所在的仓库
  BLOG_DIST_DIR      发布目标目录，默认 /var/www/su-blog/blog
  BLOG_SITE_URL      站点地址，默认 https://www.46666666.xyz/blog
  BLOG_BUILD_CMD     构建命令，默认 "pnpm build"
  BLOG_BUILD_TIMEOUT 构建超时秒数，默认 180
  BLOG_LOCK_WAIT     等待文件锁的秒数，默认 30
  BLOG_API_HOST / BLOG_API_PORT   监听地址，默认 127.0.0.1:18950
"""

from __future__ import annotations

import fcntl
import hmac
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

try:
	from . import posts
except ImportError:  # 直接以脚本方式运行时没有包上下文
	import posts

MAX_BODY_BYTES = 2 * 1024 * 1024
BUILD_OUTPUT_TAIL_LINES = 30
KEEP_RELEASES = 5

ROUTE_POSTS = re.compile(r"^/(?:blog/)?api/posts$")
ROUTE_POST = re.compile(r"^/(?:blog/)?api/posts/([^/]+)$")


class ApiError(Exception):
	"""带 HTTP 状态码的业务错误，payload 会合并进返回给客户端的 JSON。"""

	def __init__(self, error: str, status: int = 500, **payload):
		super().__init__(error)
		self.status = status
		self.body = {"error": error, **payload}


class Config:
	"""从环境变量读取配置；默认值对应生产环境的布局。"""

	def __init__(self, env: dict[str, str] | None = None):
		env = dict(os.environ if env is None else env)
		self.repo_dir = Path(env.get("BLOG_REPO_DIR", Path(__file__).resolve().parents[1])).resolve()
		self.posts_dir = self.repo_dir / "src" / "content" / "posts"
		self.dist_dir = self.repo_dir / "dist"
		self.target_dir = Path(env.get("BLOG_DIST_DIR", "/var/www/su-blog/blog"))
		self.site_url = env.get("BLOG_SITE_URL", "https://www.46666666.xyz/blog").rstrip("/")
		self.token = env.get("BLOG_API_TOKEN", "")
		self.build_cmd = shlex.split(env.get("BLOG_BUILD_CMD", "pnpm build"))
		self.build_timeout = float(env.get("BLOG_BUILD_TIMEOUT", "180"))
		self.lock_wait = float(env.get("BLOG_LOCK_WAIT", "30"))
		self.host = env.get("BLOG_API_HOST", "127.0.0.1")
		self.port = int(env.get("BLOG_API_PORT", "18950"))


# ---------- 文件与构建 ----------


def atomic_write(path: Path, data: bytes) -> None:
	"""先写同目录临时文件再 rename，保证文件内容不会出现半截状态。"""
	path.parent.mkdir(parents=True, exist_ok=True)
	tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
	with open(tmp, "wb") as f:
		f.write(data)
		f.flush()
		os.fsync(f.fileno())
	os.chmod(tmp, 0o644)
	os.replace(tmp, path)


def run_build(cmd: list[str], cwd: Path, timeout: float) -> tuple[bool, str]:
	"""执行构建命令，返回 (是否成功, 合并输出)。超时会杀掉整个进程组。"""
	proc = subprocess.Popen(
		cmd,
		cwd=cwd,
		stdout=subprocess.PIPE,
		stderr=subprocess.STDOUT,
		text=True,
		errors="replace",
		env={**os.environ, "CI": "1", "ASTRO_TELEMETRY_DISABLED": "1"},
		start_new_session=True,
	)
	try:
		output, _ = proc.communicate(timeout=timeout)
	except subprocess.TimeoutExpired:
		os.killpg(proc.pid, signal.SIGKILL)
		proc.wait()
		return False, f"build timed out after {timeout:g}s"
	return proc.returncode == 0, output or ""


def tail(output: str) -> str:
	"""只保留输出末尾若干行，够定位 markdown 里的问题即可。"""
	return "\n".join(output.strip().splitlines()[-BUILD_OUTPUT_TAIL_LINES:])


def publish(dist_dir: Path, target: Path, keep: int = KEEP_RELEASES) -> Path:
	"""把 dist 原子发布到 target。

	先把产物拷到 releases/<时间-随机串>，再把 target 换成指向它的软链接（rename 一次完成），
	nginx 看到的要么是整份旧站、要么是整份新站，不会撞上拷贝到一半的目录。
	"""
	if not (dist_dir / "index.html").is_file():
		raise ApiError("build_failed", detail=f"{dist_dir} 里没有 index.html")

	releases = target.parent / "releases"
	releases.mkdir(parents=True, exist_ok=True)
	# 名字带纳秒时间戳，按字典序排序即发布先后（同一秒内连续发布也能分出先后）
	now = time.time_ns()
	release = releases / f"{time.strftime('%Y%m%d-%H%M%S', time.localtime(now // 10**9))}-{now % 10**9:09d}-{uuid.uuid4().hex[:4]}"
	shutil.copytree(dist_dir, release)

	# 首次发布时 target 可能是真实目录：先挪进 releases 留档，再换成软链接
	if target.is_dir() and not target.is_symlink():
		target.rename(releases / f"legacy-{uuid.uuid4().hex[:6]}")
	elif target.is_symlink() or target.exists():
		target.unlink()

	link = target.parent / f".{target.name}.new"
	link.symlink_to(release, target_is_directory=True)
	os.replace(link, target)

	# 只保留最近 keep 个版本（含当前）；万一当前版本排在旧版本里，也绝不删它
	current = target.resolve()
	for path in sorted(p for p in releases.iterdir() if not p.name.startswith("legacy-"))[:-keep]:
		if path.resolve() != current:
			shutil.rmtree(path)
	return release


class BlogStore:
	"""文章的写入入口：所有写操作串行执行，构建失败时回滚 Markdown。"""

	def __init__(self, cfg: Config):
		self.cfg = cfg
		self._lock = threading.Lock()

	def create_post(self, fields: dict) -> dict:
		"""新增文章；slug 冲突抛 409。"""
		with self._locked():
			slug = fields.get("slug") or posts.unique_slug(
				posts.slugify(fields["title"]) or f"post-{time.strftime('%Y%m%d-%H%M%S')}",
				self.cfg.posts_dir,
			)
			if posts.is_slug_taken(slug, self.cfg.posts_dir):
				raise ApiError("slug_conflict", status=409, slug=slug)
			content = posts.join_post(posts.render_frontmatter(fields), fields["content"])
			self._write_then_build(self.cfg.posts_dir / f"{slug}.md", content.encode())
			return {"slug": slug, "url": f"{self.cfg.site_url}/posts/{slug}/"}

	def update_post(self, slug: str, fields: dict) -> dict:
		"""编辑已有文章；只改动请求里出现的字段，slug 不变。"""
		with self._locked():
			path = self.cfg.posts_dir / f"{slug}.md"
			if not path.is_file():
				raise ApiError("not_found", status=404, slug=slug)
			original = path.read_bytes()
			frontmatter, body = posts.split_frontmatter(original.decode("utf-8"))
			changed = {k: v for k, v in fields.items() if k != "content"}
			content = posts.join_post(posts.update_frontmatter(frontmatter, changed), fields.get("content", body))
			self._write_then_build(path, content.encode(), original)
			return {"slug": slug, "url": f"{self.cfg.site_url}/posts/{slug}/"}

	def build_and_publish(self) -> None:
		"""只构建并发布，不改动 Markdown。"""
		with self._locked():
			self._build()
			publish(self.cfg.dist_dir, self.cfg.target_dir)

	def _build(self) -> None:
		ok, output = run_build(self.cfg.build_cmd, self.cfg.repo_dir, self.cfg.build_timeout)
		if not ok:
			raise ApiError("build_failed", status=500, detail=tail(output))

	def _write_then_build(self, path: Path, data: bytes, original: bytes | None = None) -> None:
		# 备份在内存里 → 原子写入 → 构建发布；任何失败都恢复原文件（新建的文章直接删除）
		atomic_write(path, data)
		try:
			self._build()
			publish(self.cfg.dist_dir, self.cfg.target_dir)
		except BaseException:
			if original is None:
				path.unlink(missing_ok=True)
			else:
				atomic_write(path, original)
			raise

	@contextmanager
	def _locked(self):
		# 进程内锁让多线程排队；文件锁再和部署脚本等其它进程互斥
		with self._lock:
			with open(self.cfg.repo_dir / ".blog-api.lock", "w") as lock_file:
				self._flock(lock_file)
				try:
					yield
				finally:
					fcntl.flock(lock_file, fcntl.LOCK_UN)

	def _flock(self, lock_file) -> None:
		# 另一个进程占着锁时最多等 lock_wait 秒，超时返回 503 让客户端稍后重试
		deadline = time.monotonic() + self.cfg.lock_wait
		while True:
			try:
				fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
				return
			except BlockingIOError:
				if time.monotonic() >= deadline:
					raise ApiError("busy", status=503, message="another write or deploy is in progress")
				time.sleep(0.2)


# ---------- HTTP ----------


def normalize_path(path: str) -> str:
	"""去掉查询串、重复斜杠和末尾斜杠，让 /blog/api/posts/ 与 /blog/api/posts 等价。"""
	return "/" + "/".join(p for p in urlsplit(path).path.split("/") if p)


class BlogServer(ThreadingHTTPServer):
	daemon_threads = True

	def __init__(self, address: tuple[str, int], store: BlogStore):
		super().__init__(address, Handler)
		self.store = store


class Handler(BaseHTTPRequestHandler):
	server_version = "SuBlogAPI/1.0"
	protocol_version = "HTTP/1.1"

	def do_GET(self):
		self._handle("GET")

	def do_POST(self):
		self._handle("POST")

	def do_PUT(self):
		self._handle("PUT")

	def _handle(self, method: str) -> None:
		self.body_read = False
		path = normalize_path(self.path)
		try:
			if method == "GET" and path in ("/blog/api/health", "/api/health"):
				return self._json(200, {"ok": True})
			if not (ROUTE_POSTS.match(path) or ROUTE_POST.match(path)):
				raise ApiError("not_found", status=404)
			self._check_auth()
			if method == "POST" and ROUTE_POSTS.match(path):
				return self._create()
			if method == "PUT" and (match := ROUTE_POST.match(path)):
				return self._update(unquote(match.group(1)))
			raise ApiError("method_not_allowed", status=405)
		except ApiError as err:
			self._json(err.status, err.body)
		except posts.ValidationError as err:
			self._json(400, {"error": "validation_failed", "field": err.field, "message": str(err)})
		except Exception:
			traceback.print_exc()
			self._json(500, {"error": "internal_error"})

	def _check_auth(self) -> None:
		header = self.headers.get("Authorization", "").encode()
		expected = f"Bearer {self.store.cfg.token}".encode()
		# 常量时间比较，避免通过响应时间猜测 token
		if not self.store.cfg.token or not hmac.compare_digest(header, expected):
			raise ApiError("unauthorized", status=401)

	@property
	def store(self) -> BlogStore:
		return self.server.store  # type: ignore[attr-defined]

	def _create(self) -> None:
		fields = posts.validate_payload(self._read_json(), partial=False)
		self._json(201, self.store.create_post(fields))

	def _update(self, slug: str) -> None:
		if not posts.SLUG_PATTERN.match(slug):
			raise posts.ValidationError("slug", "slug 必须匹配 ^[a-z0-9][a-z0-9-]{0,80}$")
		fields = posts.validate_payload(self._read_json(), partial=True)
		if not fields:
			raise posts.ValidationError("body", "没有可更新的字段")
		self._json(200, self.store.update_post(slug, fields))

	def _read_json(self) -> object:
		try:
			length = int(self.headers.get("Content-Length") or 0)
		except ValueError:
			length = 0
		if length <= 0:
			raise posts.ValidationError("body", "缺少请求体")
		if length > MAX_BODY_BYTES:
			self.close_connection = True  # 不读这么大的请求体，直接断开
			raise ApiError("payload_too_large", status=413)
		raw = self.rfile.read(length)
		self.body_read = True
		try:
			return json.loads(raw.decode("utf-8"))
		except (UnicodeDecodeError, json.JSONDecodeError):
			raise posts.ValidationError("body", "请求体不是合法的 JSON")

	def _json(self, status: int, body: dict) -> None:
		# 出错时请求体可能还没读：丢弃它，否则会残留在 keep-alive 连接里干扰下一个请求
		if status >= 400 and not self.body_read:
			try:
				length = int(self.headers.get("Content-Length") or 0)
			except ValueError:
				length = 0
			if 0 < length <= MAX_BODY_BYTES:
				self.rfile.read(length)
			self.close_connection = True
		data = json.dumps(body, ensure_ascii=False).encode()
		self.send_response(status)
		self.send_header("Content-Type", "application/json; charset=utf-8")
		self.send_header("Content-Length", str(len(data)))
		self.send_header("Cache-Control", "no-store")
		self.end_headers()
		self.wfile.write(data)


def serve(cfg: Config) -> None:
	if not cfg.token:
		sys.exit("BLOG_API_TOKEN is not set")
	server = BlogServer((cfg.host, cfg.port), BlogStore(cfg))
	print(f"su-blog-api listening on http://{cfg.host}:{server.server_address[1]}", flush=True)
	try:
		server.serve_forever()
	except KeyboardInterrupt:
		pass


def main(argv: list[str]) -> int:
	command = argv[1] if len(argv) > 1 else "serve"
	cfg = Config()
	if command == "serve":
		serve(cfg)
		return 0
	if command == "publish":
		BlogStore(cfg).build_and_publish()
		print(f"published {cfg.dist_dir} -> {cfg.target_dir}")
		return 0
	print(__doc__)
	return 2


if __name__ == "__main__":
	sys.exit(main(sys.argv))
