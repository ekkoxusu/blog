#!/usr/bin/env node
// 内容自检：69 篇计划新文 + 100 篇掘金改写 + 4 篇旧博客 + welcome + ai-daily 的存在性、frontmatter、
// 分类/标签、日期序列与间隔、字数、参考来源、本地/外链图片、重复标题等。
// 失败以非零码退出；成功打印统计摘要。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plan } from "./content-plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_DIR = path.join(ROOT, "src/content/posts");
const PUBLIC_DIR = path.join(ROOT, "public");
const errors = [];
const fail = (msg) => errors.push(msg);

function parseFrontmatter(raw, file) {
	const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!m) {
		fail(`${file}: 缺少合法的 --- frontmatter ---`);
		return { data: {}, body: raw };
	}
	const data = {};
	const lines = m[1].split(/\r?\n/);
	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const idx = line.indexOf(":");
		if (idx === -1) {
			fail(`${file}: frontmatter 行无法解析: ${line}`);
			continue;
		}
		const key = line.slice(0, idx).trim();
		let val = line.slice(idx + 1).trim();
		if (val.startsWith('"') || val.startsWith("'")) {
			try {
				val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1);
			} catch {
				fail(`${file}: frontmatter ${key} 引号不合法`);
				val = val.slice(1, -1);
			}
		} else if (val.startsWith("[")) {
			if (!val.endsWith("]")) fail(`${file}: frontmatter ${key} 数组未闭合`);
			val = val
				.slice(1, -1)
				.split(",")
				.map((s) => s.trim().replace(/^["']|["']$/g, ""))
				.filter(Boolean);
		} else if (val === "true" || val === "false") {
			val = val === "true";
		}
		data[key] = val;
	}
	return { data, body: raw.slice(m[0].length) };
}

function countHan(text, { stripCode = true } = {}) {
	let t = text;
	if (stripCode) t = t.replace(/```[\s\S]*?```/g, "");
	return (t.match(/[\u4e00-\u9fff]/g) || []).length;
}

function isValidDate(s) {
	return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

function dayDiff(a, b) {
	return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
}

const files = fs.readdirSync(POSTS_DIR).filter((f) => f.endsWith(".md"));
const slugs = new Set();
const titles = new Map();
const parsed = new Map();
for (const f of files) {
	const slug = f.replace(/\.md$/, "");
	if (slugs.has(slug)) fail(`slug 重复: ${slug}`);
	slugs.add(slug);
	const raw = fs.readFileSync(path.join(POSTS_DIR, f), "utf8");
	const { data, body } = parseFrontmatter(raw, f);
	parsed.set(slug, { file: f, raw, data, body });
	if (data.title) {
		if (titles.has(data.title)) fail(`标题重复: "${data.title}" (${titles.get(data.title)} 与 ${f})`);
		titles.set(data.title, f);
	}
}

function checkCommon(slug, info, label, { allowEmptyCategory = false } = {}) {
	const { file, data, body } = info;
	if (!data.title || typeof data.title !== "string") fail(`${file}: title 缺失`);
	if (!isValidDate(data.published)) fail(`${file}: published 不合法 (${data.published})`);
	if (data.draft !== false) fail(`${file}: draft 必须为 false`);
	if (!Array.isArray(data.tags)) fail(`${file}: tags 必须为数组`);
	if (typeof data.category !== "string" || (!allowEmptyCategory && !data.category.trim())) fail(`${file}: category 缺失`);
	if (typeof data.description !== "string") fail(`${file}: description 缺失`);
	if (!body.trim()) fail(`${file}: 正文为空`);

	// 正文内不允许重复 H1、重复小标题
	const withoutCode = body.replace(/```[\s\S]*?```/g, "");
	if (/^#\s+\S/m.test(withoutCode)) fail(`${file}: 正文出现 H1，会与页面标题重复`);
	const headings = [...withoutCode.matchAll(/^#{2,6}\s+(.+?)\s*#*$/gm)].map((m) => m[1].trim());
	const seenH = new Set();
	for (const h of headings) {
		if (seenH.has(h)) fail(`${file}: 正文标题重复 "${h}"`);
		seenH.add(h);
	}

	// 禁止任何外链图片/热链
	if (/!\[[^\]]*\]\(\s*(?:https?:)?\/\//i.test(body)) fail(`${file}: 存在外链 Markdown 图片`);
	if (/<img\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//i.test(body)) fail(`${file}: 存在外链 <img> 图片`);
	if (/raw\.githubusercontent\.com|github\.com\/[^)\s]+\/(?:raw|blob)\/[^)\s]+\.(?:png|jpe?g|gif|webp|svg)/i.test(body)) fail(`${file}: 存在 GitHub 图片热链`);

	// 正文本地图片路径必须真实存在
	const localImgs = [
		...[...body.matchAll(/!\[[^\]]*\]\(\s*(\/[^)\s]+)\s*\)/g)].map((m) => m[1]),
		...[...body.matchAll(/<img\b[^>]*\bsrc\s*=\s*["'](\/[^"']+)["']/gi)].map((m) => m[1]),
	];
	for (const src of localImgs) {
		const clean = src.split(/[?#]/)[0];
		if (!fs.existsSync(path.join(PUBLIC_DIR, clean.replace(/^\//, "")))) fail(`${file}: 本地图片不存在 public${clean} (${label})`);
	}
	return { localImgs, withoutCode };
}

function checkLinksAndRefs(slug, info, { minRefs = 2, maxRefs = 4, minHan = 2000, requireCode = true } = {}) {
	const { file, body } = info;
	const { withoutCode } = checkCommon(slug, info, "plan");
	if (countHan(body) < minHan) fail(`${file}: 正文汉字数 ${countHan(body)} < ${minHan}`);

	const refMatch = body.match(/^##\s+参考(?:来源|资料)?\s*$/m);
	if (!refMatch) {
		fail(`${file}: 缺少 "## 参考来源" 章节`);
	} else {
		const tail = body.slice(refMatch.index + refMatch[0].length);
		const urls = [...tail.matchAll(/https?:\/\/[^\s)>]+/g)].map((m) => m[0].replace(/[.,;，。；]+$/, ""));
		const uniqueUrls = [...new Set(urls)];
		if (uniqueUrls.length < minRefs || uniqueUrls.length > maxRefs) fail(`${file}: 参考来源链接数 ${uniqueUrls.length} 不在 ${minRefs}-${maxRefs}`);
		for (const u of uniqueUrls) {
			try {
				const parsedUrl = new URL(u);
				if (!parsedUrl.hostname.includes(".")) throw new Error();
			} catch {
				fail(`${file}: 参考来源 URL 不合法: ${u}`);
			}
		}
	}
	if (requireCode) {
		const codeBlocks = [...body.matchAll(/```([a-zA-Z0-9+#-]*)\n[\s\S]*?```/g)];
		if (codeBlocks.length === 0) fail(`${file}: 缺少代码块示例`);
		const hasTable = /^\|.+\|\s*$/m.test(withoutCode);
		const hasAscii = /[┌└├─│→⇄⇅]/.test(withoutCode);
		if (!hasTable && !hasAscii) fail(`${file}: 缺少 Markdown 表格或 ASCII 结构图`);
	}
}

// 1) 69 篇计划文章
for (const p of plan) {
	const info = parsed.get(p.slug);
	if (!info) {
		fail(`缺少计划文章: src/content/posts/${p.slug}.md`);
		continue;
	}
	const { file, data } = info;
	if (file !== `${p.slug}.md`) fail(`${p.slug}: 文件名不符`);
	if (data.title !== p.title) fail(`${file}: title 与计划不一致\n  期望: ${p.title}\n  实际: ${data.title}`);
	if (data.category !== p.category) fail(`${file}: category 期望 "${p.category}"，实际 "${data.category}"`);
	if (JSON.stringify(data.tags) !== JSON.stringify(p.tags)) fail(`${file}: tags 期望 ${JSON.stringify(p.tags)}，实际 ${JSON.stringify(data.tags)}`);
	if (data.published !== p.published) fail(`${file}: published 期望 ${p.published}，实际 ${data.published}`);
	const dlen = (data.description || "").length;
	if (dlen < 30 || dlen > 80) fail(`${file}: description 长度 ${dlen} 不在 30-80`);
	checkLinksAndRefs(p.slug, info, { minRefs: 2, maxRefs: 4, minHan: 2000, requireCode: true });
}

// 2) 日期序列独立校验（按计划顺序从实际 frontmatter 读取）
for (const year of [2024, 2026]) {
	const items = plan.filter((p) => p.year === year);
	const minGap = year === 2024 ? 3 : 2;
	const maxGap = year === 2024 ? 15 : 30;
	const start = `${year}-01-01`;
	const end = year === 2024 ? "2024-12-31" : "2026-12-21";
	let prev = null;
	for (const p of items) {
		const info = parsed.get(p.slug);
		if (!info) continue;
		const d = info.data.published;
		if (!isValidDate(d) || d < start || d > end) fail(`${p.slug}: published ${d} 不在 ${start}~${end}`);
		if (prev) {
			const gap = dayDiff(prev, d);
			if (gap < minGap || gap > maxGap) fail(`${p.slug}: 与上一篇间隔 ${gap} 天不在 ${minGap}-${maxGap}`);
		}
		prev = d;
	}
}

// 3) 旧博客迁移文章
const oldPosts = [
	{ slug: "old-blog-redis-fast", published: "2022-03-09", tags: ["Redis"], images: 3 },
	{ slug: "old-blog-dubbo-production-issue", published: "2022-03-18", tags: ["生产问题", "Dubbo"], images: 2 },
	{ slug: "old-blog-druid-pool-issue", published: "2022-03-31", tags: ["生产问题", "Druid"], images: 2 },
	{ slug: "old-blog-flash-sale-chapter1", published: "2022-06-27", tags: ["秒杀", "高并发"], images: 0 },
];
for (const o of oldPosts) {
	const info = parsed.get(o.slug);
	if (!info) {
		fail(`缺少旧博客文章: ${o.slug}.md`);
		continue;
	}
	const { file, data } = info;
	const { localImgs } = checkCommon(o.slug, info, "old");
	if (data.category !== "旧博客") fail(`${file}: 旧博客 category 应为 "旧博客"，实际 "${data.category}"`);
	if (data.published !== o.published) fail(`${file}: 旧博客 published 应为 ${o.published}，实际 ${data.published}`);
	for (const t of o.tags) if (!data.tags.includes(t)) fail(`${file}: 旧博客 tags 缺少 "${t}"`);
	if (localImgs.length < o.images) fail(`${file}: 本地图片数 ${localImgs.length} < ${o.images}`);
	for (const src of localImgs) if (!src.startsWith("/images/old-blog/")) fail(`${file}: 旧博客图片路径应在 /images/old-blog/ 下，实际 ${src}`);
	if (countHan(info.body) < 300) fail(`${file}: 旧博客正文汉字数过少 (${countHan(info.body)})`);
	if (!/^##\s+参考(?:来源|资料)?\s*$/m.test(info.body)) {
		// 旧文不强制参考来源章节，但必须保留原外链（如 dubbo 示例代码）
	}
}
const oldImageFiles = [
	"public/images/old-blog/redis/redis-data-structure-mapping.jpg",
	"public/images/old-blog/redis/global-hash-table.jpg",
	"public/images/old-blog/redis/incremental-rehash.jpg",
	"public/images/old-blog/prod/dubbo-flow.jpg",
	"public/images/old-blog/prod/dubbo-heap.jpg",
	"public/images/old-blog/prod/druid-shrink-flow.jpg",
	"public/images/old-blog/prod/druid-leak-phenomenon.jpg",
];
for (const p of oldImageFiles) if (!fs.existsSync(path.join(ROOT, p))) fail(`旧博客图片文件缺失: ${p}`);

// 4) welcome 与 ai-daily
const welcome = parsed.get("welcome");
if (!welcome) fail("缺少 welcome.md");
else {
	const { file, data } = welcome;
	checkCommon("welcome", welcome, "welcome");
	if (data.category !== "随笔") fail(`${file}: welcome category 应为 "随笔"`);
	if (data.published !== "2023-10-21") fail(`${file}: welcome published 应为 2023-10-21`);
}
const daily = parsed.get("ai-daily-2026-12-21");
if (!daily) fail("缺少 ai-daily-2026-12-21.md（服务器已有文章，必须保留）");
else {
	checkCommon("ai-daily-2026-12-21", daily, "ai-daily", { allowEmptyCategory: true });
	if (daily.data.published !== "2026-12-21") fail("ai-daily-2026-12-21.md: published 被改动");
	if (!daily.body.includes("Seedance") || !daily.body.includes("3FS")) fail("ai-daily-2026-12-21.md: 正文内容疑似被改动");
}

// 5) 精确数量检查（防意外清空/覆盖）：69 篇计划 + 100 篇掘金改写 + 4 旧博客 + welcome + ai-daily = 175
const juejinPlan = JSON.parse(fs.readFileSync(path.join(ROOT, "juejin-plan.json"), "utf8"));
const juejinSlugs = (juejinPlan.articles || []).map((a) => a.slug);
if (juejinPlan.articles?.length !== 100) fail(`掘金计划文章数应为 100，实际 ${juejinPlan.articles?.length}`);
for (const a of juejinPlan.articles || []) {
	if (!a.slug || a.slug === a.prefix || !/^[a-z0-9-]+$/.test(a.slug)) fail(`掘金计划 slug 未同步或不合法: ${a.id} -> ${a.slug}`);
}
const expectedSlugs = new Set([...plan.map((p) => p.slug), ...juejinSlugs, ...oldPosts.map((o) => o.slug), "welcome", "ai-daily-2026-12-21"]);
for (const s of expectedSlugs) if (!parsed.has(s)) fail(`缺少文章: ${s}.md`);
const extra = [...slugs].filter((s) => !expectedSlugs.has(s));
if (extra.length) fail(`存在未在计划中的文章文件: ${extra.join(", ")}`);

// 6) 数量与分类/标签统计断言：33 Agent + 36 Java = 69 新文，加旧博客/welcome/ai-daily 共 75（连同 100 篇掘金改写共 175）
const byCategory = {};
const byTag = {};
for (const p of plan) {
	byCategory[p.category] = (byCategory[p.category] || 0) + 1;
	for (const t of p.tags) byTag[t] = (byTag[t] || 0) + 1;
}
if (plan.length !== 69) fail(`计划文章数应为 69，实际 ${plan.length}`);
if (parsed.size !== 175) fail(`文章总数应为 175（69 计划 + 100 掘金 + 4 旧博客 + welcome + ai-daily），实际 ${parsed.size}`);
for (const [cat, n] of Object.entries({ Java: 18, JVM: 9, MySQL: 9, Agent: 33 })) {
	if (byCategory[cat] !== n) fail(`分类 ${cat} 应为 ${n} 篇，实际 ${byCategory[cat] ?? 0}`);
}
for (const [tag, n] of Object.entries({ Java: 18, 高并发: 9, 高可用: 9, JVM: 9, MySQL: 9, Agent: 33 })) {
	if (byTag[tag] !== n) fail(`标签 ${tag} 应为 ${n} 篇，实际 ${byTag[tag] ?? 0}`);
}

if (errors.length) {
	console.error(`\n内容校验失败，共 ${errors.length} 个问题：`);
	for (const e of errors) console.error(`- ${e}`);
	process.exit(1);
}

const hanCounts = plan.map((p) => countHan(parsed.get(p.slug).body));
console.log("内容校验通过 ✓");
console.log(`文章总数: ${parsed.size}（新文 ${plan.length} + 掘金改写 ${juejinSlugs.length} + 旧博客 ${oldPosts.length} + welcome 1 + ai-daily 1）`);
console.log("新文分类统计:", JSON.stringify(byCategory));
console.log("新文标签统计:", JSON.stringify(byTag));
console.log(`新文正文汉字数: min=${Math.min(...hanCounts)} max=${Math.max(...hanCounts)} avg=${Math.round(hanCounts.reduce((a, b) => a + b, 0) / hanCounts.length)}`);
console.log(`2024 序列: ${plan.filter((p) => p.year === 2024)[0].published} ~ ${plan.filter((p) => p.year === 2024).at(-1).published}`);
console.log(`2026 序列: ${plan.filter((p) => p.year === 2026)[0].published} ~ ${plan.filter((p) => p.year === 2026).at(-1).published}`);
console.log(`旧博客图片: ${oldImageFiles.length} 张本地文件全部存在`);
