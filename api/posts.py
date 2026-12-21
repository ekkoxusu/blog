"""文章数据的纯逻辑：字段校验、frontmatter 生成与局部编辑、slug 生成。

只依赖标准库，不碰文件系统和网络，方便单测。
"""

from __future__ import annotations

import json
import re
import unicodedata
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

# slug 规格来自需求：^[a-z0-9][a-z0-9-]{0,80}$
SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,80}$")
# 上海自 1991 年起无夏令时，固定 +08:00 即可，免去对 tzdata 的依赖
SHANGHAI = timezone(timedelta(hours=8))

# Fuwari 文章 frontmatter 中由 API 写入的键，顺序即 POST 时的输出顺序
FIELD_ORDER = ("title", "published", "description", "tags", "category", "draft")

LIMITS = {
	"title": 200,
	"description": 500,
	"category": 100,
	"tags": 32,
}
MAX_CONTENT_BYTES = 1024 * 1024


class ValidationError(ValueError):
	"""字段不合法，field 指出出错的字段名。"""

	def __init__(self, field: str, message: str):
		super().__init__(message)
		self.field = field


# ---------- 校验 ----------


def validate_payload(body: object, *, partial: bool, now: datetime | None = None) -> dict:
	"""校验请求体并返回规范化后的字段字典。

	partial=False（POST）时 title/content 必填、其余取默认值；
	partial=True（PUT）时只校验并返回请求体里出现的字段。
	"""
	if not isinstance(body, dict):
		raise ValidationError("body", "请求体必须是 JSON 对象")

	def wanted(key: str) -> bool:
		return key in body or not partial

	fields: dict = {}
	if wanted("title"):
		fields["title"] = _text(body.get("title"), "title", required=True)
	if wanted("content"):
		content = body.get("content")
		if not isinstance(content, str) or not content.strip():
			raise ValidationError("content", "content 必须是非空字符串")
		if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
			raise ValidationError("content", "content 超过 1MB")
		fields["content"] = content.replace("\r\n", "\n")
	if "slug" in body:
		slug = body.get("slug")
		if partial:
			raise ValidationError("slug", "PUT 不能修改 slug")
		if not isinstance(slug, str) or not SLUG_PATTERN.match(slug):
			raise ValidationError("slug", "slug 必须匹配 ^[a-z0-9][a-z0-9-]{0,80}$")
		fields["slug"] = slug
	if wanted("description"):
		fields["description"] = _text(body.get("description"), "description")
	if wanted("tags"):
		fields["tags"] = _tags(body.get("tags"))
	if wanted("category"):
		fields["category"] = _text(body.get("category"), "category")
	if wanted("draft"):
		draft = body.get("draft")
		# POST 不传时取 schema 的默认值 false
		if draft is None and not partial:
			draft = False
		if not isinstance(draft, bool):
			raise ValidationError("draft", "draft 必须是布尔值")
		fields["draft"] = draft
	if wanted("published"):
		fields["published"] = normalize_published(body.get("published"), now)
	return fields


def _text(value: object, field: str, required: bool = False) -> str:
	"""非必填时 None 视为空串；超长或类型不对则报错。"""
	if value is None and not required:
		return ""
	if not isinstance(value, str):
		raise ValidationError(field, f"{field} 必须是字符串")
	value = value.strip()
	if required and not value:
		raise ValidationError(field, f"{field} 不能为空")
	if len(value) > LIMITS[field]:
		raise ValidationError(field, f"{field} 超过 {LIMITS[field]} 字")
	return value


def _tags(value: object) -> list[str]:
	if value is None:
		return []
	if not isinstance(value, list) or any(not isinstance(t, str) for t in value):
		raise ValidationError("tags", "tags 必须是字符串数组")
	tags = [t.strip() for t in value if t.strip()]
	if len(tags) > LIMITS["tags"]:
		raise ValidationError("tags", f"tags 最多 {LIMITS['tags']} 个")
	return tags


def normalize_published(value: object, now: datetime | None = None) -> str:
	"""把 published 规范化为上海时区的 YYYY-MM-DD。

	Fuwari 以 UTC 日期展示文章日期，所以 frontmatter 里只写日期，避免带时区的
	时间换算后显示成前一天。支持 YYYY-MM-DD 或 ISO 8601 时间；无时区的时间按上海时间处理。
	"""
	if value is None or value == "":
		current = now or datetime.now(SHANGHAI)
		return current.astimezone(SHANGHAI).strftime("%Y-%m-%d")
	if not isinstance(value, str):
		raise ValidationError("published", "published 必须是 YYYY-MM-DD 或 ISO 8601 字符串")

	try:
		return date.fromisoformat(value).isoformat()
	except ValueError:
		pass

	try:
		parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
	except ValueError:
		raise ValidationError("published", "published 不是合法的日期或时间")
	if parsed.tzinfo is None:
		parsed = parsed.replace(tzinfo=SHANGHAI)
	return parsed.astimezone(SHANGHAI).strftime("%Y-%m-%d")


# ---------- slug ----------


def slugify(text: str) -> str:
	"""取标题里的 ASCII 字母数字生成 slug；纯中文标题会得到空串。"""
	ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
	return re.sub(r"[^a-z0-9]+", "-", ascii_text.lower()).strip("-")[:80].rstrip("-")


def is_slug_taken(slug: str, posts_dir: Path) -> bool:
	# 文章既可能是 <slug>.md，也可能是 <slug>/index.md
	return (posts_dir / f"{slug}.md").exists() or (posts_dir / slug).exists()


def unique_slug(base: str, posts_dir: Path) -> str:
	"""base 已被占用时依次尝试 base-2、base-3…，返回第一个可用的 slug。"""
	if not is_slug_taken(base, posts_dir):
		return base
	stem = base[:70]  # 给 "-<序号>" 后缀留出长度
	n = 2
	while is_slug_taken(f"{stem}-{n}", posts_dir):
		n += 1
	return f"{stem}-{n}"


# ---------- frontmatter ----------


def yaml_str(value: str) -> str:
	# JSON 字符串是合法的 YAML 双引号标量，能安全转义引号、反斜杠和换行
	return json.dumps(value, ensure_ascii=False)


def render_field(key: str, value: object) -> str:
	"""把单个字段渲染成一行 frontmatter。"""
	if key == "published":
		return f"published: {value}"
	if key == "draft":
		return f"draft: {'true' if value else 'false'}"
	if key == "tags":
		return f"tags: [{', '.join(yaml_str(t) for t in value)}]"
	return f"{key}: {yaml_str(value)}"


def render_frontmatter(fields: dict) -> list[str]:
	return [render_field(key, fields[key]) for key in FIELD_ORDER if key in fields]


def join_post(frontmatter: list[str], body: str) -> str:
	"""拼成完整的文章文件：frontmatter 块 + 空行 + 正文。"""
	return "---\n" + "\n".join(frontmatter) + "\n---\n\n" + body.lstrip("\n").rstrip() + "\n"


def split_frontmatter(text: str) -> tuple[list[str], str]:
	"""把 Markdown 拆成 frontmatter 行列表与正文；没有 frontmatter 时返回空列表。"""
	lines = text.split("\n")
	if not lines or lines[0].strip() != "---":
		return [], text
	for i in range(1, len(lines)):
		if lines[i].rstrip() == "---":
			return lines[1:i], "\n".join(lines[i + 1 :]).lstrip("\n")
	return [], text


KEY_PATTERN = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*):(\s|$)")


def key_spans(lines: list[str]) -> dict[str, tuple[int, int]]:
	"""找出每个顶层键的行范围 [start, end)。

	键的值若写在缩进的续行里（如块列表 `- a`），续行归属该键；
	键之后的空行、顶层注释不属于任何键，替换时原样保留。
	"""
	starts = [i for i, line in enumerate(lines) if KEY_PATTERN.match(line)]
	spans: dict[str, tuple[int, int]] = {}
	for n, start in enumerate(starts):
		match = KEY_PATTERN.match(lines[start])
		assert match
		spans[match.group(1)] = (start, _value_end(lines, start + 1))
	return spans


def _value_end(lines: list[str], i: int) -> int:
	# 从第 i 行起吃掉缩进的续行；空行只有在其后第一条非空行仍是续行时才跳过
	while i < len(lines) and (
		lines[i][:1] in (" ", "\t")
		or (not lines[i].strip() and _next_is_indented(lines, i))
	):
		i += 1
	return i


def _next_is_indented(lines: list[str], i: int) -> bool:
	for line in lines[i:]:
		if line.strip():
			return line[:1] in (" ", "\t")
	return False


def update_frontmatter(lines: list[str], fields: dict) -> list[str]:
	"""只替换 fields 里出现的键对应的行，其它行原样保留；没有的键追加到末尾。"""
	spans = key_spans(lines)
	result = list(lines)
	# 从后往前改，前面的行号才不会偏移
	for key in sorted(fields, key=lambda k: spans.get(k, (len(lines), 0))[0], reverse=True):
		if key not in spans:
			continue
		start, end = spans[key]
		result[start:end] = [render_field(key, fields[key])]
	missing = [render_field(key, fields[key]) for key in FIELD_ORDER if key in fields and key not in spans]
	return result + missing
