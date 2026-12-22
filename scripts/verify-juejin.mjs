#!/usr/bin/env node
// 校验 4 本掘金小册改写文章（100 篇）与重制图片（432 个引用，源自 429 张原图）：
// 排期窗口/递增/全局不撞日、分类/篇数、slug/标题唯一、frontmatter、来源声明、
// 占位符清空、无原图 hash 引用与外链图片、本地图片存在且非空、
// 重制图 sha256 != 原图、GIF 动图帧数与可解码（PIL 回读）、清单与正文引用一一对应。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validatePlan } from "./juejin-plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_DIR = path.join(ROOT, "src/content/posts");
const PUBLIC_DIR = path.join(ROOT, "public");
const PLAN_FILE = path.join(ROOT, "juejin-plan.json");
const IMAGES_MANIFEST = path.join(ROOT, "juejin-images.json");
const SOURCE_ROOT = process.env.JUEJIN_SOURCE || path.resolve(ROOT, "../juejin-book-fetcher/output");
const errors = [];
const fail = (msg) => errors.push(msg);

const plan = JSON.parse(fs.readFileSync(PLAN_FILE, "utf8"));
const books = Object.fromEntries(plan.books.map((b) => [b.key, b]));
const imagesManifest = JSON.parse(fs.readFileSync(IMAGES_MANIFEST, "utf8"));

function sha256File(p) {
	const h = crypto.createHash("sha256");
	h.update(fs.readFileSync(p));
	return h.digest("hex");
}

function parseFrontmatter(raw, file) {
	const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!m) {
		fail(`${file}: 缺少合法 frontmatter`);
		return { data: {}, body: raw };
	}
	const data = {};
	for (const line of m[1].split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const idx = line.indexOf(":");
		if (idx === -1) {
			fail(`${file}: frontmatter 行无法解析: ${line}`);
			continue;
		}
		const key = line.slice(0, idx).trim();
		let val = line.slice(idx + 1).trim();
		try {
			if (val.startsWith('"') || val.startsWith("'")) val = JSON.parse(val.startsWith("'") ? `"${val.slice(1, -1)}"` : val);
			else if (val.startsWith("[")) {
				if (val.startsWith('["')) val = JSON.parse(val);
				else val = val.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
			} else if (val === "true" || val === "false") val = val === "true";
		} catch {
			fail(`${file}: frontmatter ${key} 解析失败`);
		}
		data[key] = val;
	}
	return { data, body: raw.slice(m[0].length) };
}

function isValidDate(s) {
	return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const countHan = (t) => (t.replace(/```[\s\S]*?```/g, "").match(/[\u4e00-\u9fff]/g) || []).length;
const sourceLine = (b) => `> 本文基于本人已购掘金小册《${b.title}》（${b.author}）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。`;

// 1) 计划与日期规则
validatePlan(plan);
if (plan.count !== 100) fail(`plan.count 应为 100，实际 ${plan.count}`);
if (plan.articles.length !== 100) fail(`plan.articles 应为 100，实际 ${plan.articles.length}`);
for (const b of plan.books) {
	const n = plan.articles.filter((a) => a.book === b.key).length;
	if (n !== b.count) fail(`${b.key} 计划篇数 ${n} != ${b.count}`);
}

// 全部文章日期查重
const allPosts = fs.readdirSync(POSTS_DIR).filter((f) => f.endsWith(".md"));
const dateMap = new Map();
const allTitles = new Map();
for (const f of allPosts) {
	const raw = fs.readFileSync(path.join(POSTS_DIR, f), "utf8");
	const { data } = parseFrontmatter(raw, f);
	if (data.published && isValidDate(data.published)) {
		if (!dateMap.has(data.published)) dateMap.set(data.published, []);
		dateMap.get(data.published).push(f);
	}
	if (data.title) {
		if (!allTitles.has(data.title)) allTitles.set(data.title, []);
		allTitles.get(data.title).push(f);
	}
}
if (allPosts.length !== 175) fail(`文章总数应为 175（75 旧 + 100 新），实际 ${allPosts.length}`);

// 2) 新文章文件集合与 slug/标题唯一性
const juejinFiles = allPosts.filter((f) => /^juejin-.*\.md$/.test(f));
if (juejinFiles.length !== 100) fail(`juejin-*.md 应恰好 100 个，实际 ${juejinFiles.length}`);
const planByPrefix = new Map(plan.articles.map((a) => [a.prefix, a]));
const seenSlugs = new Set();
const seenSuffixes = new Map();
for (const f of juejinFiles) {
	const slug = f.replace(/\.md$/, "");
	if (seenSlugs.has(slug)) fail(`slug 重复: ${slug}`);
	seenSlugs.add(slug);
	if (!/^[a-z0-9-]+$/.test(slug)) fail(`${f}: 文件名 slug 非 ASCII kebab-case: ${slug}`);
	const m = slug.match(/^(juejin-(?:seckill|distributed-lock|redis-deep|springboot-middleware)-\d{2})-(.+)$/);
	if (!m) {
		fail(`${f}: 文件名不符合 juejin-<book>-<NN>-<slug>.md`);
		continue;
	}
	const prefix = m[1];
	const suffix = m[2];
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(suffix)) fail(`${f}: slug 后缀不合法: ${suffix}`);
	if (!planByPrefix.has(prefix)) fail(`${f}: 前缀 ${prefix} 不在计划中`);
	else if (seenSuffixes.has(prefix)) fail(`${f}: 前缀 ${prefix} 出现多个文件: ${seenSuffixes.get(prefix)} 与 ${f}`);
	seenSuffixes.set(prefix, f);
}

const stats = {
	hanMin: Infinity,
	hanMax: 0,
	hanSum: 0,
	imagesPerBook: {},
	gifsPerBook: {},
};
for (const b of plan.books) {
	stats.imagesPerBook[b.key] = 0;
	stats.gifsPerBook[b.key] = 0;
}

// 3) 逐篇检查
for (const art of plan.articles) {
	const book = books[art.book];
	if (!book) {
		fail(`${art.id}: 未知 book ${art.book}`);
		continue;
	}
	if (!art.slugReady || art.slug === art.prefix) fail(`${art.id}: plan 中 slug 未同步（${art.slug}）`);
	const file = `${art.slug}.md`;
	const slug = art.slug;
	if (!/^[a-z0-9-]+$/.test(slug)) fail(`${art.id}: slug 非 ASCII [a-z0-9-]+: ${slug}`);
	if (!slug.startsWith(`${art.prefix}-`)) fail(`${art.id}: slug 应以 ${art.prefix}- 开头: ${slug}`);
	if (!fs.existsSync(path.join(POSTS_DIR, file))) {
		fail(`${art.id}: 缺少文章文件 ${file}`);
		continue;
	}
	const raw = fs.readFileSync(path.join(POSTS_DIR, file), "utf8");
	const { data, body } = parseFrontmatter(raw, file);
	if (data.title !== undefined && allTitles.get(data.title)?.length > 1) fail(`${file}: 标题与其他文章重复 "${data.title}"`);
	if (!data.title || typeof data.title !== "string") fail(`${file}: title 缺失`);
	if (!isValidDate(data.published)) fail(`${file}: published 不合法 (${data.published})`);
	if (data.published !== art.published) fail(`${file}: published ${data.published} != 计划 ${art.published}`);
	const [ws, we] = book.window;
	if (data.published < ws || data.published > we) fail(`${file}: published ${data.published} 超出窗口 ${ws}~${we}`);
	const sameDate = dateMap.get(data.published) || [];
	if (sameDate.length !== 1 || sameDate[0] !== file) fail(`${file}: 日期 ${data.published} 与其他文章冲突: ${sameDate.join(", ")}`);
	if (data.category !== book.category) fail(`${file}: category 期望 "${book.category}"，实际 "${data.category}"`);
	if (data.draft !== false) fail(`${file}: draft 必须为 false`);
	if (typeof data.description !== "string" || data.description.length < 30 || data.description.length > 80) {
		fail(`${file}: description 长度 ${typeof data.description === "string" ? data.description.length : "N/A"} 不在 30-80`);
	}
	if (!Array.isArray(data.tags) || data.tags.length < 1 || data.tags.length > 5) fail(`${file}: tags 数量应在 1-5，实际 ${Array.isArray(data.tags) ? data.tags.length : "N/A"}`);
	else if (data.tags.some((t) => typeof t !== "string" || !t.trim())) fail(`${file}: tags 含空项`);
	if (!body.trim()) fail(`${file}: 正文为空`);
	if (body.includes("\n---\n") && /^\s*---/.test(body)) fail(`${file}: 正文疑似含 frontmatter`);
	if (!body.includes(sourceLine(book))) fail(`${file}: 缺少来源声明`);
	if (/\[\[IMG_\d+\]\]/.test(body)) fail(`${file}: 仍有未替换占位符`);
	if (/images\/[0-9a-f]{12}\.(?:png|jpe?g|gif)/i.test(body)) fail(`${file}: 仍含原图 hash 引用`);
	if (/!\[[^\]]*\]\(\s*(?:https?:)?\/\//i.test(body)) fail(`${file}: 存在外链 Markdown 图片`);
	if (/<img\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//i.test(body)) fail(`${file}: 存在外链 <img> 图片`);
	if (/raw\.githubusercontent\.com|github\.com\/[^)\s]+\/(?:raw|blob)\/[^)\s]+\.(?:png|jpe?g|gif|webp|svg)/i.test(body)) fail(`${file}: 存在 GitHub 图片外链`);
	if (/!\[[^\]]*\]\([^)]*images\/[0-9a-f]{12}/i.test(body)) fail(`${file}: 正文引用原始 hash 图片`);
	// 标题结构：正文不出现 H1，同级标题不重复
	const withoutCode = body.replace(/```[\s\S]*?```/g, "");
	if (/^#\s+\S/m.test(withoutCode)) fail(`${file}: 正文出现 H1`);
	const headings = [...withoutCode.matchAll(/^#{2,6}\s+(.+?)\s*#*$/gm)].map((m) => m[1].trim());
	const seenH = new Set();
	for (const h of headings) {
		if (seenH.has(h)) fail(`${file}: 正文小标题重复 "${h}"`);
		seenH.add(h);
	}
	const han = countHan(body);
	stats.hanMin = Math.min(stats.hanMin, han);
	stats.hanMax = Math.max(stats.hanMax, han);
	stats.hanSum += han;
	if (han < 800) fail(`${file}: 正文汉字数不足 800 (${han})`);

	// 本地图片
	const mdImgs = [...body.matchAll(/!\[([^\]]*)\]\(\s*(\/[^)\s]+)\s*\)/g)].map((m) => m[2]);
	const htmlImgs = [...body.matchAll(/<img\b[^>]*\bsrc\s*=\s*["'](\/[^"']+)["']/gi)].map((m) => m[1]);
	const localImgs = [...mdImgs, ...htmlImgs];
	const expectedImgs = imagesManifest.images.filter((r) => r.book === art.book && r.chapter === art.chapter);
	if (localImgs.length !== expectedImgs.length) fail(`${file}: 本地图片 ${localImgs.length} 张 != 图片清单 ${expectedImgs.length} 张`);
	const expectedPaths = new Set(expectedImgs.map((r) => r.output));
	const seenImg = new Set();
	for (const src of localImgs) {
		const clean = src.split(/[?#]/)[0];
		if (!clean.startsWith(`/images/juejin/${book.bookSlug}/${slug}-`)) {
			fail(`${file}: 图片路径不符合 /images/juejin/${book.bookSlug}/${slug}-NN.ext: ${clean}`);
			continue;
		}
		if (!/^\d{2}\.(?:png|jpg|gif)$/.test(clean.slice(clean.lastIndexOf("-") + 1))) fail(`${file}: 图片文件名编号/扩展名异常: ${clean}`);
		if (!expectedPaths.has(clean)) fail(`${file}: 图片 ${clean} 不在该章清单中`);
		if (seenImg.has(clean)) fail(`${file}: 图片重复引用 ${clean}`);
		seenImg.add(clean);
		const abs = path.join(PUBLIC_DIR, clean.replace(/^\//, ""));
		if (!fs.existsSync(abs)) fail(`${file}: 本地图片不存在 public${clean}`);
		else if (fs.statSync(abs).size === 0) fail(`${file}: 本地图片为空 public${clean}`);
	}
	for (const p of expectedPaths) if (!seenImg.has(p)) fail(`${file}: 清单图片未被正文引用 ${p}`);
}

// 4) 各书日期严格递增与间隔统计
for (const b of plan.books) {
	const items = plan.articles.filter((a) => a.book === b.key);
	const dates = items.map((a) => a.published);
	let prev = null;
	const gaps = [];
	for (let i = 0; i < items.length; i++) {
		const d = dates[i];
		if (prev && !(d > prev)) fail(`${b.key} 章节日期未严格递增: ${prev} -> ${d}`);
		if (prev) gaps.push(dayDiff(prev, d));
		prev = d;
	}
	b._summary = `${dates[0]} ~ ${dates.at(-1)}，间隔 ${Math.min(...gaps)}~${Math.max(...gaps)} 天，平均 ${(gaps.reduce((x, y) => x + y, 0) / gaps.length).toFixed(2)} 天`;
}

// 5) 图片清单校验
const expectedRefs = 432;
const expectedUniqueSources = 429;
if (imagesManifest.total !== expectedRefs) fail(`图片清单 total 应为 ${expectedRefs}（429 原图 + 3 处跨章复用），实际 ${imagesManifest.total}`);
const byBook = new Map();
const sourceSetByBook = new Map();
const outputs = new Set();
for (const r of imagesManifest.images) {
	const book = books[r.book];
	if (!book) {
		fail(`图片清单未知 book: ${r.book}`);
		continue;
	}
	byBook.set(r.book, (byBook.get(r.book) || 0) + 1);
	if (!sourceSetByBook.has(r.book)) sourceSetByBook.set(r.book, new Set());
	sourceSetByBook.get(r.book).add(r.source);
	if (!/^[a-z0-9-]+$/.test(r.source) && !/^[0-9a-f]{12}\.(?:png|jpe?g|gif)$/.test(r.source)) fail(`图片清单 source 命名异常: ${r.source}`);
	if (r.sourceSha256 === r.outputSha256) fail(`${r.book}-${r.chapter}-${r.n}: 重制图 sha256 与原图相同`);
	if (!r.output.startsWith(`/images/juejin/${book.bookSlug}/`)) fail(`图片输出路径不在 /images/juejin/${book.bookSlug}/: ${r.output}`);
	if (/([0-9a-f]{12})\.(png|jpe?g|gif)$/.test(r.output)) fail(`图片输出文件名不应包含原 hash: ${r.output}`);
	if (outputs.has(r.output)) fail(`输出图片路径重复: ${r.output}`);
	outputs.add(r.output);
	const abs = path.join(PUBLIC_DIR, r.output.replace(/^\//, ""));
	if (!fs.existsSync(abs)) {
		fail(`输出图片不存在: public${r.output}`);
		continue;
	}
	const st = fs.statSync(abs);
	if (st.size <= 0) fail(`输出图片为空: ${r.output}`);
	if (st.size !== r.outputBytes) fail(`${r.output}: 字节数 ${st.size} != 清单 ${r.outputBytes}`);
	const outSha = sha256File(abs);
	if (outSha !== r.outputSha256) fail(`${r.output}: 输出 sha256 与清单不一致`);
	// 原始导出存在时进一步核对源图 hash
	const srcAbs = path.join(SOURCE_ROOT, book.dirName, "images", r.source);
	if (fs.existsSync(srcAbs)) {
		const srcSha = sha256File(srcAbs);
		if (srcSha !== r.sourceSha256) fail(`${r.source}: 源图 sha256 与清单不一致`);
		if (srcSha === r.outputSha256) fail(`${r.source}: 输出图与源图 hash 相同`);
	}
	const ext = path.extname(r.output).slice(1);
	if (ext !== r.format) fail(`${r.output}: 扩展名 ${ext} 与格式 ${r.format} 不符`);
}
for (const b of plan.books) {
	const srcSet = sourceSetByBook.get(b.key) || new Set();
	if (srcSet.size !== b.sourceImages) fail(`${b.key}: 原图去重数 ${srcSet.size} != ${b.sourceImages}`);
	const gifSources = [...srcSet].filter((s) => s.toLowerCase().endsWith(".gif"));
	if (gifSources.length !== b.sourceGifs) fail(`${b.key}: GIF 源图数 ${gifSources.length} != ${b.sourceGifs}`);
	const actualFiles = [];
	const dir = path.join(PUBLIC_DIR, "images/juejin", b.bookSlug);
	if (fs.existsSync(dir)) {
		for (const f of fs.readdirSync(dir)) if (fs.statSync(path.join(dir, f)).isFile()) actualFiles.push(`/images/juejin/${b.bookSlug}/${f}`);
	}
	const expectedSet = new Set([...outputs].filter((p) => p.startsWith(`/images/juejin/${b.bookSlug}/`)));
	for (const f of actualFiles) if (!expectedSet.has(f)) fail(`存在清单外图片文件: public${f}`);
	if (actualFiles.length !== expectedSet.size) fail(`${b.key}: 目录图片数 ${actualFiles.length} != 清单 ${expectedSet.size}`);
	stats.imagesPerBook[b.key] = byBook.get(b.key) || 0;
	stats.gifsPerBook[b.key] = imagesManifest.images.filter((r) => r.book === b.key && r.format === "gif").length;
}
if ([...sourceSetByBook.values()].reduce((a, s) => a + s.size, 0) !== expectedUniqueSources) {
	fail(`四本书去重源图总数应为 ${expectedUniqueSources}`);
}

// 6) GIF 清单字段与 PIL 回读验证
const gifRecords = imagesManifest.images.filter((r) => r.format === "gif");
for (const r of gifRecords) {
	if (!(r.outFrames >= r.origFrames)) fail(`${r.output}: 清单帧数 ${r.outFrames} < 原帧数 ${r.origFrames}`);
	if (r.origFrames > 1 && !(r.outFrames > 1)) fail(`${r.output}: 原为动图但清单帧数非动画`);
}
const gifPaths = gifRecords.map((r) => path.join(PUBLIC_DIR, r.output.replace(/^\//, "")));
const pyCode = `
import json, sys
from PIL import Image
paths = json.load(sys.stdin)
out = []
for p in paths:
    try:
        im = Image.open(p)
        n = getattr(im, "n_frames", 1)
        durations = []
        for i in range(n):
            im.seek(i)
            im.convert("RGB").load()
            durations.append(im.info.get("duration"))
        out.append({"path": p, "frames": n, "size": list(im.size), "durations": durations[:3], "ok": True})
    except Exception as e:
        out.append({"path": p, "ok": False, "error": f"{type(e).__name__}: {e}"})
print(json.dumps(out))
`;
let gifCheck = [];
if (gifPaths.length) {
	const r = spawnSync("python3", ["-I", "-c", pyCode], { input: JSON.stringify(gifPaths), encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
	if (r.status !== 0) {
		fail(`PIL GIF 回读失败: ${(r.stderr || "").slice(0, 200)}`);
	} else {
		try {
			gifCheck = JSON.parse(r.stdout);
		} catch {
			fail("PIL GIF 回读输出无法解析");
		}
	}
}
const gifByPath = new Map(gifRecords.map((r, i) => [gifPaths[i], r]));
for (const g of gifCheck) {
	const rec = gifByPath.get(g.path);
	if (!g.ok) {
		fail(`GIF 无法解码: ${rec?.output || g.path}: ${g.error}`);
		continue;
	}
	if (!rec) continue;
	if (g.frames !== rec.outFrames) fail(`${rec.output}: PIL 帧数 ${g.frames} != 清单 ${rec.outFrames}`);
	if (g.frames < rec.origFrames) fail(`${rec.output}: PIL 帧数 ${g.frames} < 原帧数 ${rec.origFrames}`);
	if (rec.origFrames > 1 && g.frames <= 1) fail(`${rec.output}: PIL 回读不是动图`);
	if (g.size[0] !== rec.width || g.size[1] !== rec.height) fail(`${rec.output}: PIL 尺寸 ${g.size} != 清单 ${[rec.width, rec.height]}`);
}
if (gifRecords.length !== 14) fail(`GIF 数量应为 14（Redis 13 + 秒杀 1），实际 ${gifRecords.length}`);
if (gifCheck.length !== gifRecords.length) fail(`PIL 回读 GIF 数 ${gifCheck.length} != ${gifRecords.length}`);

if (errors.length) {
	console.error(`\n掘金内容校验失败，共 ${errors.length} 个问题：`);
	for (const e of errors.slice(0, 80)) console.error(`- ${e}`);
	if (errors.length > 80) console.error(`... 其余 ${errors.length - 80} 条省略`);
	process.exit(1);
}

console.log("掘金改写内容校验通过 ✓");
console.log(`文章: ${juejinFiles.length} 篇（总文章 ${allPosts.length} 篇）；分类: ${plan.books.map((b) => `${b.category} ${b.count}`).join(" / ")}`);
for (const b of plan.books) {
	console.log(`- ${b.title}（${b.author}）: ${b.count} 篇，${b._summary}，原图 ${b.sourceImages} 张 → 重制 ${stats.imagesPerBook[b.key]} 张（GIF ${stats.gifsPerBook[b.key]}）`);
}
console.log(`正文汉字数: min=${stats.hanMin} max=${stats.hanMax} avg=${Math.round(stats.hanSum / 100)}`);
console.log(
	`图片: 引用 ${imagesManifest.total} 个（去重原图 ${expectedUniqueSources} 张，跨章复用 ${imagesManifest.total - expectedUniqueSources} 处）；` +
		`源图 ${(imagesManifest.sourceBytes / 1048576).toFixed(1)}MB → 重制 ${(imagesManifest.outputBytes / 1048576).toFixed(1)}MB`
);
console.log(`GIF: ${gifRecords.length} 个全部经 PIL 回读可解码；帧数(原→新): ${gifRecords.map((r) => `${r.origFrames}→${r.outFrames}`).join(", ")}`);
console.log("日期全局唯一: 175 篇文章发布时间无重复；来源声明/占位符/本地图片/无外链/无 hash 引用断言全部通过");
