import assert from "node:assert/strict";
import { test } from "node:test";
import { sortPinnedFirst } from "../src/utils/pin-sort.ts";

type Post = { slug: string; data: { pinned?: boolean } };
const p = (slug: string, pinned?: boolean): Post => ({
	slug,
	data: pinned === undefined ? {} : { pinned },
});

test("置顶文章排在最前，普通文章保持原日期顺序", () => {
	const input = [p("a"), p("b", true), p("c"), p("d", false)];
	assert.deepEqual(
		sortPinnedFirst(input).map((x) => x.slug),
		["b", "a", "c", "d"],
	);
	assert.deepEqual(
		input.map((x) => x.slug),
		["a", "b", "c", "d"],
	);
});

test("多个置顶文章保持相对顺序，不重复不丢失", () => {
	const input = [p("a"), p("b", true), p("c"), p("d", true), p("e")];
	const out = sortPinnedFirst(input);
	assert.deepEqual(
		out.map((x) => x.slug),
		["b", "d", "a", "c", "e"],
	);
	assert.equal(out.length, input.length);
	assert.equal(new Set(out.map((x) => x.slug)).size, input.length);
});

test("分页切块后不重复不丢", () => {
	const input = [p("a"), p("b"), p("c"), p("d"), p("e", true), p("f"), p("g")];
	const sorted = sortPinnedFirst(input);
	const pageSize = 3;
	const pages: Post[][] = [];
	for (let i = 0; i < sorted.length; i += pageSize) {
		pages.push(sorted.slice(i, i + pageSize));
	}
	const flat = pages.flat();
	assert.equal(pages.length, 3);
	assert.equal(flat.length, input.length);
	assert.deepEqual(
		flat.map((x) => x.slug),
		["e", "a", "b", "c", "d", "f", "g"],
	);
	assert.equal(flat[0].slug, "e");
});
