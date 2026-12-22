#!/usr/bin/env node
// 掘金小册改写文章排期：四本书章节日期严格递增、落在各自 [mtime+1天, mtime+1年] 窗口内，
// 与现有文章及彼此不撞日；按章节序号均匀分布，冲突时就近前后微调。
// 用法：node scripts/juejin-plan.mjs [--write] [--check]
// 默认只校验并打印；--write 写入 juejin-plan.json；--check 不写文件，仅校验已有 JSON。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_DIR = path.join(ROOT, "src/content/posts");
const PLAN_FILE = path.join(ROOT, "juejin-plan.json");

export const BOOKS = [
	{
		key: "seckill",
		bookSlug: "seckill",
		prefix: "juejin-seckill",
		dirName: "高并发秒杀的设计精要与实现",
		title: "高并发秒杀的设计精要与实现",
		author: "秦二爷",
		category: "秒杀",
		mtime: "2024-02-04",
		window: ["2024-02-05", "2025-02-04"],
		count: 19,
		sourceImages: 175,
		sourceGifs: 1,
		themeTags: ["秒杀", "高并发"],
	},
	{
		key: "distributed",
		bookSlug: "distributed",
		prefix: "juejin-distributed-lock",
		dirName: "Hello，分布式锁",
		title: "Hello，分布式锁",
		author: "编程界的小學生",
		category: "分布式",
		mtime: "2023-07-05",
		window: ["2023-07-06", "2024-07-05"],
		count: 17,
		sourceImages: 44,
		sourceGifs: 0,
		themeTags: ["分布式", "分布式锁"],
	},
	{
		key: "redis",
		bookSlug: "redis",
		prefix: "juejin-redis-deep",
		dirName: "Redis 深度历险：核心原理与应用实践",
		title: "Redis 深度历险：核心原理与应用实践",
		author: "老錢",
		category: "Redis",
		mtime: "2023-05-15",
		window: ["2023-05-16", "2024-05-15"],
		count: 45,
		sourceImages: 139,
		sourceGifs: 13,
		themeTags: ["Redis"],
	},
	{
		key: "framework",
		bookSlug: "framework",
		prefix: "juejin-springboot-middleware",
		dirName: "SpringBoot 中间件设计和开发",
		title: "SpringBoot 中间件设计和开发",
		author: "小傅哥",
		category: "框架",
		mtime: "2023-05-22",
		window: ["2023-05-23", "2024-05-22"],
		count: 19,
		sourceImages: 71,
		sourceGifs: 0,
		themeTags: ["框架", "SpringBoot"],
	},
];

function fail(msg) {
	throw new Error(`juejin-plan 校验失败：${msg}`);
}

function assert(cond, msg) {
	if (!cond) fail(msg);
}

const DAY = 86400000;
const toMs = (s) => Date.parse(`${s}T00:00:00Z`);
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (s, n) => fromMs(toMs(s) + n * DAY);
const diffDays = (a, b) => Math.round((toMs(b) - toMs(a)) / DAY);

function isValidDate(s) {
	return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromMs(toMs(s)) === s;
}

function addOneYear(s) {
	const [y, m, d] = s.split("-").map(Number);
	const nd = new Date(Date.UTC(y + 1, m - 1, d));
	if (nd.getUTCMonth() !== m - 1) nd.setUTCDate(0); // 2/29 -> 2/28
	return fromMs(nd.getTime());
}

function existingPostDates() {
	const byDate = new Map();
	for (const f of fs.readdirSync(POSTS_DIR).filter((x) => x.endsWith(".md"))) {
		if (f.startsWith("juejin-")) continue; // 新书日期由本脚本排期
		const raw = fs.readFileSync(path.join(POSTS_DIR, f), "utf8");
		const m = raw.match(/^---\r?\n[\s\S]*?\r?\n---/);
		if (!m) continue;
		const pm = m[0].match(/^published:\s*["']?([^"'\r\n]+?)["']?\s*$/m);
		if (!pm) continue;
		const date = pm[1].trim();
		if (!isValidDate(date)) fail(`${f} 的 published 不合法: ${date}`);
		if (!byDate.has(date)) byDate.set(date, []);
		byDate.get(date).push(f);
	}
	return byDate;
}

// 已有改写文章的文件名 -> slug（用于同步 plan 中的最终 slug）
function existingJuejinSlugs() {
	const slugs = new Map(); // prefix -> [fullSlug]
	for (const f of fs.readdirSync(POSTS_DIR).filter((x) => /^juejin-.*\.md$/.test(x))) {
		const slug = f.replace(/\.md$/, "");
		for (const b of BOOKS) {
			if (slug.startsWith(`${b.prefix}-`)) {
				if (!slugs.has(b.prefix)) slugs.set(b.prefix, []);
				slugs.get(b.prefix).push(slug);
				break;
			}
		}
	}
	return slugs;
}

export function buildPlan({ syncSlugs = true } = {}) {
	const occupied = existingPostDates();
	const taken = new Set(occupied.keys());
	const articles = [];
	for (const book of BOOKS) {
		assert(isValidDate(book.mtime), `${book.key} mtime 不合法`);
		assert(book.window[1] === addOneYear(book.mtime), `${book.key} 窗口结束日应为 mtime 后一年`);
		assert(book.window[0] === addDays(book.mtime, 1), `${book.key} 窗口开始日应为 mtime 次日`);
		const [start, end] = book.window;
		const span = diffDays(start, end);
		const dates = [];
		let prev = null;
		for (let i = 0; i < book.count; i++) {
			const remaining = book.count - 1 - i;
			const lo = Math.max(toMs(start), prev ? toMs(prev) + DAY : toMs(start));
			const hi = toMs(end) - remaining * DAY; // 给后续章节至少留 1 天/篇
			assert(lo <= hi, `${book.key} 第 ${i + 1} 章窗口不足`);
			const idealOffset = Math.round(((i + 1) * span) / (book.count + 1));
			const ideal = toMs(start) + idealOffset * DAY;
			let chosen = null;
			for (let delta = 0; delta <= span * 2 && chosen === null; delta++) {
				for (const cand of delta === 0 ? [ideal] : [ideal + delta * DAY, ideal - delta * DAY]) {
					if (cand < lo || cand > hi) continue;
					const iso = fromMs(cand);
					if (taken.has(iso)) continue;
					chosen = { iso, ms: cand };
					break;
				}
			}
			assert(chosen, `${book.key} 第 ${i + 1} 章找不到可用日期`);
			dates.push(chosen.iso);
			taken.add(chosen.iso);
			prev = chosen.iso;
		}
		const chapterSlugs = syncSlugs ? existingJuejinSlugs().get(book.prefix) || [] : [];
		for (let i = 0; i < book.count; i++) {
			const chapter = String(i + 1).padStart(2, "0");
			const prefix = `${book.prefix}-${chapter}`;
			const matched = chapterSlugs.filter((s) => s.startsWith(`${prefix}-`));
			assert(matched.length <= 1, `${book.key} 第 ${chapter} 章匹配到多个已生成文章: ${matched.join(", ")}`);
			const slug = matched.length === 1 ? matched[0] : prefix;
			articles.push({
				id: `${book.key}-${chapter}`,
				book: book.key,
				chapter: i + 1,
				published: dates[i],
				prefix,
				slug,
				slugReady: matched.length === 1,
			});
		}
	}
	validatePlan({ books: BOOKS, articles }, occupied);
	return { books: BOOKS, articles };
}

export function validatePlan(plan, occupied = existingPostDates()) {
	const { articles } = plan;
	const expectedTotal = BOOKS.reduce((a, b) => a + b.count, 0);
	assert(articles.length === expectedTotal, `总篇数应为 ${expectedTotal}，实际 ${articles.length}`);
	assert(new Set(articles.map((a) => a.id)).size === articles.length, "文章 id 重复");
	assert(new Set(articles.map((a) => a.slug)).size === articles.length, "文章 slug 重复");
	const usedDates = new Map(occupied);
	const globalDates = new Set(usedDates.keys());

	for (const book of BOOKS) {
		const items = articles.filter((a) => a.book === book.key);
		assert(items.length === book.count, `${book.key} 篇数应为 ${book.count}，实际 ${items.length}`);
		const [start, end] = book.window;
		let prev = null;
		items.forEach((item, idx) => {
			assert(item.chapter === idx + 1, `${item.id} 章节序号不连续`);
			assert(item.published >= start && item.published <= end, `${item.id} 日期 ${item.published} 超出窗口 ${start}~${end}`);
			assert(item.published.startsWith(start.slice(0, 4)) || item.published <= end, `${item.id} 日期异常`);
			if (prev !== null) assert(item.published > prev, `${item.id} 日期未严格递增 (${prev} -> ${item.published})`);
			prev = item.published;
			assert(!occupied.has(item.published), `${item.id} 日期 ${item.published} 与现有文章冲突: ${(occupied.get(item.published) || []).join(", ")}`);
			assert(!globalDates.has(item.published), `${item.id} 日期 ${item.published} 与新书其他文章冲突`);
			globalDates.add(item.published);
			assert(/^[a-z0-9-]+$/.test(item.slug), `${item.id} slug 非 ASCII kebab-case: ${item.slug}`);
			assert(item.slug === item.prefix || item.slug.startsWith(`${item.prefix}-`), `${item.id} slug 应以 ${item.prefix} 开头: ${item.slug}`);
			if (item.chapter > 1) {
				const prevItem = items[idx - 1];
				const gap = diffDays(prevItem.published, item.published);
				assert(gap >= 1, `${item.id} 与上一章间隔 ${gap} 天 < 1`);
			}
		});
	}
	return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const write = process.argv.includes("--write");
	const check = process.argv.includes("--check");
	if (write && check) fail("--write 与 --check 不能同时使用");
	let plan;
	if (check && fs.existsSync(PLAN_FILE)) {
		const saved = JSON.parse(fs.readFileSync(PLAN_FILE, "utf8"));
		validatePlan(saved);
		plan = saved;
	} else {
		plan = buildPlan();
		validatePlan(plan);
		if (write) {
			const payload = {
				rule: {
					window: "各书 mtime 次日 ~ mtime+1年（含边界）",
					order: "严格按章节顺序递增",
					spacing: "窗口内均匀分布，冲突就近前后微调，全局日期唯一",
					slug: "juejin-<book>-<NN>-<ai-kebab-slug>",
				},
				books: plan.books.map((b) => ({
					key: b.key,
					bookSlug: b.bookSlug,
					prefix: b.prefix,
					dirName: b.dirName,
					title: b.title,
					author: b.author,
					category: b.category,
					mtime: b.mtime,
					window: b.window,
					count: b.count,
					sourceImages: b.sourceImages,
					sourceGifs: b.sourceGifs,
					themeTags: b.themeTags,
				})),
				count: plan.articles.length,
				articles: plan.articles,
			};
			fs.writeFileSync(PLAN_FILE, `${JSON.stringify(payload, null, 2)}\n`);
		}
	}
	for (const book of BOOKS) {
		const items = plan.articles.filter((a) => a.book === book.key);
		const gaps = items.slice(1).map((a, i) => diffDays(items[i].published, a.published));
		console.log(`\n== ${book.title}（${items.length} 篇，${items[0].published} ~ ${items.at(-1).published}，窗口 ${book.window.join(" ~ ")}）==`);
		console.log(`间隔范围: ${Math.min(...gaps)}~${Math.max(...gaps)} 天，平均 ${(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2)} 天`);
		items.forEach((a) => console.log(`${a.published} ${a.prefix} ${a.slugReady ? "-> " + a.slug : ""}`));
	}
	console.log(`\nOK: ${plan.articles.length} 篇掘金改写文章排期通过窗口/递增/全局唯一/无冲突断言${write ? `，已写入 ${path.relative(ROOT, PLAN_FILE)}` : ""}`);
}
