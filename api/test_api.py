"""文章 API 的集成测试：用假的构建脚本在临时目录里跑完整的 HTTP 流程。

运行：pnpm test:api（即 python3 -m unittest discover -s api -p "test_*.py"）
"""

import json
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import blog_api  # noqa: E402
import posts  # noqa: E402

TOKEN = "test-token-0123456789abcdef"

# 假的构建命令：按 build_mode.txt 的内容决定成功、失败或变慢，并把产物写到 dist/
FAKE_BUILD = '''
import os, sys, time
from pathlib import Path
repo = Path.cwd()
mode = (repo / "build_mode.txt").read_text().strip()
with (repo / "build.log").open("a") as log:
    log.write(f"start {time.time():.6f}\\n")
if mode == "slow":
    time.sleep(0.6)
if mode == "fail":
    sys.exit("syntax error in markdown")
dist = repo / "dist"
dist.mkdir(exist_ok=True)
names = sorted(p.stem for p in (repo / "src/content/posts").glob("*.md"))
(dist / "index.html").write_text(",".join(names))
with (repo / "build.log").open("a") as log:
    log.write(f"end {time.time():.6f}\\n")
'''


class ApiTest(unittest.TestCase):
	def setUp(self):
		self.tmp = Path(tempfile.mkdtemp(prefix="su-blog-test-"))
		(self.tmp / "src/content/posts").mkdir(parents=True)
		(self.tmp / "fake_build.py").write_text(FAKE_BUILD)
		self.set_mode("ok")
		self.cfg = blog_api.Config(
			{
				"BLOG_REPO_DIR": str(self.tmp),
				"BLOG_DIST_DIR": str(self.tmp / "www/blog"),
				"BLOG_SITE_URL": "https://example.com/blog",
				"BLOG_API_TOKEN": TOKEN,
				"BLOG_BUILD_CMD": f"{sys.executable} {self.tmp / 'fake_build.py'}",
				"BLOG_LOCK_WAIT": "2",
			}
		)
		self.server = blog_api.BlogServer(("127.0.0.1", 0), blog_api.BlogStore(self.cfg))
		threading.Thread(target=self.server.serve_forever, daemon=True).start()
		self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

	def tearDown(self):
		self.server.shutdown()
		self.server.server_close()
		shutil.rmtree(self.tmp)

	# --- 工具方法 ---

	def set_mode(self, mode: str) -> None:
		(self.tmp / "build_mode.txt").write_text(mode)

	def request(self, method: str, path: str, body=None, token: str | None = TOKEN, raw: bytes | None = None):
		"""发请求并返回 (状态码, JSON)；4xx/5xx 也照样返回而不是抛异常。"""
		data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
		req = urllib.request.Request(self.base + path, data=data, method=method)
		if data is not None:
			req.add_header("Content-Type", "application/json")
		if token:
			req.add_header("Authorization", f"Bearer {token}")
		try:
			with urllib.request.urlopen(req, timeout=20) as resp:
				return resp.status, json.loads(resp.read())
		except urllib.error.HTTPError as err:
			return err.code, json.loads(err.read())

	def post_file(self, slug: str) -> Path:
		return self.cfg.posts_dir / f"{slug}.md"

	def published(self) -> str:
		return (self.cfg.target_dir / "index.html").read_text()

	# --- 用例 ---

	def test_health_needs_no_auth(self):
		self.assertEqual(self.request("GET", "/blog/api/health", token=None), (200, {"ok": True}))
		self.assertEqual(self.request("GET", "/api/health", token=None), (200, {"ok": True}))

	def test_missing_or_wrong_token_is_401(self):
		payload = {"title": "x", "content": "y"}
		self.assertEqual(self.request("POST", "/blog/api/posts", payload, token=None)[0], 401)
		self.assertEqual(self.request("POST", "/blog/api/posts", payload, token="wrong")[0], 401)
		self.assertEqual(self.request("PUT", "/blog/api/posts/x", {"title": "x"}, token=None)[0], 401)
		self.assertEqual(list(self.cfg.posts_dir.iterdir()), [])
		# 被拒的请求之后连接上的下一个请求仍然正常
		self.assertEqual(self.request("GET", "/blog/api/health", token=None)[0], 200)

	def test_create_builds_and_publishes(self):
		status, body = self.request(
			"POST",
			"/blog/api/posts",
			{
				"title": "Hello World",
				"content": "第一段\n\n第二段",
				"description": "d",
				"tags": ["随笔", "站点"],
				"category": "随笔",
				"published": "2026-12-21",
			},
		)
		self.assertEqual(status, 201)
		self.assertEqual(body, {"slug": "hello-world", "url": "https://example.com/blog/posts/hello-world/"})
		self.assertEqual(
			self.post_file("hello-world").read_text(),
			'---\ntitle: "Hello World"\npublished: 2026-12-21\ndescription: "d"\n'
			'tags: ["随笔", "站点"]\ncategory: "随笔"\ndraft: false\n---\n\n第一段\n\n第二段\n',
		)
		# 构建已执行并发布到了 nginx 目录
		self.assertTrue(self.cfg.target_dir.is_symlink())
		self.assertEqual(self.published(), "hello-world")

	def test_defaults_and_auto_slug(self):
		status, body = self.request("POST", "/blog/api/posts", {"title": "欢迎来到溯的博客", "content": "正文"})
		self.assertEqual(status, 201)
		self.assertRegex(body["slug"], r"^post-\d{8}-\d{6}$")
		self.assertEqual(
			self.post_file(body["slug"]).read_text(),
			'---\ntitle: "欢迎来到溯的博客"\npublished: %s\ndescription: ""\ntags: []\n'
			'category: ""\ndraft: false\n---\n\n正文\n' % datetime.now(posts.SHANGHAI).strftime("%Y-%m-%d"),
		)

	def test_slug_conflict_is_409(self):
		payload = {"title": "Dup", "content": "x", "slug": "dup"}
		self.assertEqual(self.request("POST", "/blog/api/posts", payload)[0], 201)
		status, body = self.request("POST", "/blog/api/posts", payload)
		self.assertEqual((status, body["error"]), (409, "slug_conflict"))
		# 不指定 slug 时自动避开已占用的名字
		self.assertEqual(self.request("POST", "/blog/api/posts", {"title": "Dup", "content": "y"})[1]["slug"], "dup-2")

	def test_validation_errors_are_400(self):
		good = {"title": "ok", "content": "ok"}
		cases = [
			({"content": "no title"}, "title"),
			({"title": "x"}, "content"),
			({"title": "x", "content": "   "}, "content"),
			({**good, "slug": "Bad_Slug"}, "slug"),
			({**good, "slug": "-leading"}, "slug"),
			({**good, "published": "2026/12/21"}, "published"),
			({**good, "published": 123}, "published"),
			({**good, "draft": "yes"}, "draft"),
			({**good, "tags": "a"}, "tags"),
			({**good, "title": ["x"]}, "title"),
			("not a dict", "body"),
		]
		for payload, field in cases:
			with self.subTest(payload=payload):
				status, body = self.request("POST", "/blog/api/posts", payload)
				self.assertEqual((status, body["error"], body["field"]), (400, "validation_failed", field))
		status, body = self.request("POST", "/blog/api/posts", raw=b"{not json")
		self.assertEqual((status, body["field"]), (400, "body"))
		self.assertEqual(self.request("POST", "/blog/api/posts/nope", good)[0], 405)
		self.assertEqual(self.request("POST", "/blog/api/other", good)[0], 404)
		self.assertEqual(self.request("GET", "/blog/api/posts")[0], 405)
		self.assertEqual(self.request("GET", "/blog/api/posts/nope")[0], 405)
		self.assertEqual(self.request("PUT", "/blog/api/posts", {"title": "x"})[0], 405)
		self.assertEqual(list(self.cfg.posts_dir.iterdir()), [])

	def test_update_only_changes_given_fields(self):
		original = (
			'---\ntitle: "Old"\npublished: 2026-01-02\ndescription: "keep"\ntags:\n  - a\n  - b\n'
			'category: "cat"\ndraft: true\nimage: ""\n# 备注\nlang: zh_CN\n---\n\n# Old body\n\n文字\n'
		)
		self.post_file("edit").write_text(original)

		status, body = self.request("PUT", "/blog/api/posts/edit", {"title": 'New "title"', "content": "# New body"})
		self.assertEqual((status, body), (200, {"slug": "edit", "url": "https://example.com/blog/posts/edit/"}))
		self.assertEqual(
			self.post_file("edit").read_text(),
			'---\ntitle: "New \\"title\\""\npublished: 2026-01-02\ndescription: "keep"\ntags:\n  - a\n  - b\n'
			'category: "cat"\ndraft: true\nimage: ""\n# 备注\nlang: zh_CN\n---\n\n# New body\n',
		)

		# 只改 tags 和 published：块列表被替换成一行，其余行保持不变
		status, _ = self.request("PUT", "/blog/api/posts/edit", {"tags": ["c"], "published": "2026-12-21T00:30:00+08:00"})
		self.assertEqual(status, 200)
		self.assertEqual(
			self.post_file("edit").read_text(),
			'---\ntitle: "New \\"title\\""\npublished: 2026-12-21\ndescription: "keep"\ntags: ["c"]\n'
			'category: "cat"\ndraft: true\nimage: ""\n# 备注\nlang: zh_CN\n---\n\n# New body\n',
		)

	def test_update_missing_post_is_404(self):
		status, body = self.request("PUT", "/blog/api/posts/ghost", {"title": "x"})
		self.assertEqual((status, body["error"]), (404, "not_found"))
		self.assertEqual(self.request("PUT", "/blog/api/posts/Bad", {"title": "x"})[0], 400)
		self.assertEqual(self.request("PUT", "/blog/api/posts/ghost", {"slug": "x"})[0], 400)

	def test_build_failure_rolls_back(self):
		original = '---\ntitle: "Keep"\npublished: 2026-01-02\n---\n\nbody\n'
		self.post_file("keep").write_text(original)
		self.request("POST", "/blog/api/posts", {"title": "Base", "content": "x", "slug": "base"})
		before = self.published()
		self.set_mode("fail")

		status, body = self.request("PUT", "/blog/api/posts/keep", {"title": "Changed"})
		self.assertEqual((status, body["error"]), (500, "build_failed"))
		self.assertIn("syntax error in markdown", body["detail"])
		self.assertEqual(self.post_file("keep").read_text(), original)

		status, body = self.request("POST", "/blog/api/posts", {"title": "New", "content": "x", "slug": "new"})
		self.assertEqual((status, body["error"]), (500, "build_failed"))
		self.assertFalse(self.post_file("new").exists())
		# 线上目录没有被动过
		self.assertEqual(self.published(), before)

	def test_writes_are_serialized(self):
		self.set_mode("slow")
		results = []

		def worker(n: int) -> None:
			results.append(self.request("POST", "/blog/api/posts", {"title": f"Post {n}", "content": "x"})[0])

		threads = [threading.Thread(target=worker, args=(n,)) for n in range(3)]
		for t in threads:
			t.start()
		for t in threads:
			t.join()
		self.assertEqual(results, [201, 201, 201])

		# 三次构建的 [start, end] 区间互不重叠
		lines = {}
		for line in (self.tmp / "build.log").read_text().splitlines():
			kind, stamp = line.split()
			lines.setdefault("starts" if kind == "start" else "ends", []).append(float(stamp))
		intervals = sorted(zip(lines["starts"], lines["ends"]))
		for (_, end), (start, _) in zip(intervals, intervals[1:]):
			self.assertLessEqual(end, start)
		self.assertEqual(len(self.published().split(",")), 3)

	def test_publish_switches_symlink_and_prunes(self):
		for n in range(7):
			self.assertEqual(self.request("POST", "/blog/api/posts", {"title": f"P{n}", "content": "x", "slug": f"p{n}"})[0], 201)
		releases = self.cfg.target_dir.parent / "releases"
		self.assertTrue(self.cfg.target_dir.is_symlink())
		self.assertLessEqual(len([p for p in releases.iterdir() if not p.name.startswith("legacy-")]), blog_api.KEEP_RELEASES)
		self.assertEqual(self.published(), ",".join(f"p{n}" for n in range(7)))


class PublishTest(unittest.TestCase):
	def test_real_directory_target_is_kept_as_legacy(self):
		tmp = Path(tempfile.mkdtemp(prefix="su-blog-test-"))
		try:
			dist = tmp / "dist"
			(dist / "sub").mkdir(parents=True)
			(dist / "index.html").write_text("new")
			target = tmp / "www/blog"
			target.mkdir(parents=True)
			(target / "index.html").write_text("old")
			blog_api.publish(dist, target)
			self.assertTrue(target.is_symlink())
			self.assertEqual((target / "index.html").read_text(), "new")
			self.assertEqual((target / "sub").is_dir(), True)
			legacy = [p for p in (tmp / "www/releases").iterdir() if p.name.startswith("legacy-")]
			self.assertEqual((legacy[0] / "index.html").read_text(), "old")
			# 产物缺失时视为构建失败
			shutil.rmtree(dist / "sub")
			(dist / "index.html").unlink()
			with self.assertRaises(blog_api.ApiError):
				blog_api.publish(dist, target)
		finally:
			shutil.rmtree(tmp)


class PostsTest(unittest.TestCase):
	def test_normalize_published_uses_shanghai_date(self):
		cases = {
			"2026-12-21": "2026-12-21",
			"2026-12-21T00:30:00+08:00": "2026-12-21",
			"2026-12-20T16:30:00Z": "2026-12-21",
			"2026-12-20 23:30:00": "2026-12-20",
			"2026-12-20T20:00:00-05:00": "2026-12-21",
		}
		for value, expected in cases.items():
			with self.subTest(value=value):
				self.assertEqual(posts.normalize_published(value), expected)
		noon = datetime(2026, 12, 21, 0, 5, tzinfo=posts.SHANGHAI)
		self.assertEqual(posts.normalize_published(None, noon), "2026-12-21")
		self.assertEqual(posts.normalize_published("", noon), "2026-12-21")
		for bad in ("not a date", "2026-13-01", "", 42):
			if bad == "":
				continue
			with self.subTest(bad=bad), self.assertRaises(posts.ValidationError):
				posts.normalize_published(bad)

	def test_split_and_join_roundtrip(self):
		text = '---\ntitle: "T"\n---\n\n# Body\nline\n'
		self.assertEqual(posts.split_frontmatter(text), (['title: "T"'], "# Body\nline\n"))
		self.assertEqual(posts.split_frontmatter("no frontmatter\n"), ([], "no frontmatter\n"))
		self.assertEqual(posts.split_frontmatter("---\nunclosed: true\n"), ([], "---\nunclosed: true\n"))
		self.assertEqual(posts.join_post(["title: T"], "\n\nbody\n\n"), "---\ntitle: T\n---\n\nbody\n")

	def test_yaml_strings_are_escaped(self):
		self.assertEqual(posts.render_field("title", 'a "b" \\ c\n:d'), 'title: "a \\"b\\" \\\\ c\\n:d"')
		self.assertEqual(posts.render_field("tags", []), "tags: []")
		self.assertEqual(posts.render_field("draft", True), "draft: true")


if __name__ == "__main__":
	unittest.main()
