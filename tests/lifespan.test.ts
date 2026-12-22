import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BIRTH_EPOCH_MS,
	formatCountdown,
	LIFESPAN_YEARS,
	lifeProgress,
	remainingLifespan,
	TARGET_EPOCH_MS,
} from "../src/utils/lifespan.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// 构造一个 Asia/Shanghai 的时刻
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
	Date.parse(
		`${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}+08:00`,
	);

type Remaining = NonNullable<ReturnType<typeof remainingLifespan>>;

// 独立的笨办法：从 now 出发逐年、逐日、逐秒步进，数出整年数与余量，用来对照被测函数的闭式计算
function expected(nowMs: number) {
	const addYears = (ms: number, years: number) => {
		const d = new Date(ms);
		d.setUTCFullYear(d.getUTCFullYear() + years);
		return d.getTime();
	};
	let years = 0;
	while (addYears(nowMs, years + 1) <= TARGET_EPOCH_MS) years++;
	const anchor = addYears(nowMs, years);

	let cursor = anchor;
	let days = 0;
	while (cursor + DAY_MS <= TARGET_EPOCH_MS) {
		cursor += DAY_MS;
		days++;
	}
	let seconds = 0;
	while (cursor + 1000 <= TARGET_EPOCH_MS) {
		cursor += 1000;
		seconds++;
	}
	return {
		years,
		days,
		hours: Math.floor(seconds / 3600),
		minutes: Math.floor((seconds % 3600) / 60),
		seconds: seconds % 60,
		anchor,
	};
}

test("目标与出生时间戳和独立计算一致", () => {
	// +08:00 的 0 点等于前一日 16:00Z，用 UTC 算术独立重算
	assert.equal(TARGET_EPOCH_MS, Date.UTC(2075, 6, 24, 16));
	assert.equal(BIRTH_EPOCH_MS, Date.UTC(1995, 6, 24, 16));
	assert.equal(TARGET_EPOCH_MS, 3331209600000);
	assert.equal(BIRTH_EPOCH_MS, 806601600000);
});

test("从出生到目标恰好是 80 个整年", () => {
	const leapDays = (() => {
		let n = 0;
		for (let y = 1996; y <= 2075; y++) {
			if (new Date(Date.UTC(y, 1, 29)).getUTCMonth() === 1) n++;
		}
		return n;
	})();
	assert.equal(
		TARGET_EPOCH_MS - BIRTH_EPOCH_MS,
		(LIFESPAN_YEARS * 365 + leapDays) * DAY_MS,
	);
	assert.deepEqual(remainingLifespan(BIRTH_EPOCH_MS), {
		years: LIFESPAN_YEARS,
		days: 0,
		hours: 0,
		minutes: 0,
		seconds: 0,
	});
});

test("固定时刻的差值与逐步步进的结果一致", () => {
	const instants = [
		at(2026, 12, 21),
		at(2026, 12, 21, 17, 30, 45),
		at(2026, 7, 25), // 生日当天
		at(2026, 7, 24, 23, 59, 59), // 生日前一秒
		at(1995, 7, 25, 0, 0, 1),
		at(2024, 2, 29, 12),
		TARGET_EPOCH_MS - 1000,
		TARGET_EPOCH_MS - DAY_MS,
	];
	for (const now of instants) {
		const want = expected(now);
		const got = remainingLifespan(now);
		assert.ok(got);
		assert.deepEqual(got, {
			years: want.years,
			days: want.days,
			hours: want.hours,
			minutes: want.minutes,
			seconds: want.seconds,
		});
		// now + 整年 + 余量恰好拼回目标时刻，且再多推一年就会超过目标
		assert.equal(
			want.anchor +
				got.days * DAY_MS +
				got.hours * 3_600_000 +
				got.minutes * 60_000 +
				got.seconds * 1000,
			TARGET_EPOCH_MS,
		);
		const next = new Date(want.anchor);
		next.setUTCFullYear(next.getUTCFullYear() + 1);
		assert.ok(
			want.anchor <= TARGET_EPOCH_MS && TARGET_EPOCH_MS < next.getTime(),
		);
	}
});

test("目标时刻前 1 秒 / 1 天", () => {
	assert.deepEqual(remainingLifespan(TARGET_EPOCH_MS - 1000), {
		years: 0,
		days: 0,
		hours: 0,
		minutes: 0,
		seconds: 1,
	});
	assert.deepEqual(remainingLifespan(TARGET_EPOCH_MS - DAY_MS), {
		years: 0,
		days: 1,
		hours: 0,
		minutes: 0,
		seconds: 0,
	});
	// 跨过午夜间秒：1 天整 -> 23:59:59
	assert.deepEqual(remainingLifespan(TARGET_EPOCH_MS - DAY_MS + 1000), {
		years: 0,
		days: 0,
		hours: 23,
		minutes: 59,
		seconds: 59,
	});
});

test("到达或超过目标时刻后返回 null", () => {
	assert.equal(remainingLifespan(TARGET_EPOCH_MS), null);
	assert.equal(remainingLifespan(TARGET_EPOCH_MS + 1), null);
});

test("每过一秒余量恰好少一秒", () => {
	const start = at(2026, 12, 21, 8, 0, 0);
	const toMs = (r: Remaining) =>
		r.days * DAY_MS +
		r.hours * 3_600_000 +
		r.minutes * 60_000 +
		r.seconds * 1000;
	for (let i = 0; i < 5; i++) {
		const a = remainingLifespan(start + i * 1000);
		const b = remainingLifespan(start + (i + 1) * 1000);
		assert.ok(a && b);
		assert.equal(toMs(a) - toMs(b), 1000);
	}
});

test("格式化输出补零", () => {
	assert.equal(
		formatCountdown({
			years: 49,
			days: 17897,
			hours: 0,
			minutes: 5,
			seconds: 3,
		}),
		"49 年 17897 天 00:05:03",
	);
	assert.equal(
		formatCountdown({ years: 0, days: 0, hours: 0, minutes: 0, seconds: 1 }),
		"0 年 0 天 00:00:01",
	);
});

test("打印固定时刻 2026-12-21 00:00 (Asia/Shanghai) 的结果", () => {
	const now = at(2026, 12, 21);
	const got = remainingLifespan(now);
	assert.ok(got);
	console.log(`2026-12-21T00:00:00+08:00 -> ${formatCountdown(got)}`);
});

// 独立对照：逐个周年时刻比较 now，得到已满周岁数
function expectedCompleted(nowMs: number): number {
	const anniversaries = Array.from({ length: LIFESPAN_YEARS + 1 }, (_, k) => {
		const d = new Date(BIRTH_EPOCH_MS);
		d.setUTCFullYear(d.getUTCFullYear() + k);
		return d.getTime();
	});
	return anniversaries.filter((ms) => ms <= nowMs).length - 1;
}

function assertProgressMatches(nowMs: number) {
	const got = lifeProgress(nowMs);
	const completed = expectedCompleted(nowMs);
	const currentIndex =
		completed < LIFESPAN_YEARS ? completed : -1;
	assert.equal(got.total, LIFESPAN_YEARS);
	assert.equal(got.completed, completed);
	assert.equal(got.currentIndex, currentIndex);
	assert.equal(got.statuses.length, LIFESPAN_YEARS);
	const counts = { past: 0, current: 0, future: 0 };
	for (const [i, status] of got.statuses.entries()) {
		counts[status]++;
		const expectedStatus =
			i < completed ? "past" : i === currentIndex ? "current" : "future";
		assert.equal(status, expectedStatus, `index ${i} at ${nowMs}`);
	}
	assert.equal(counts.past, completed);
	assert.equal(counts.current, currentIndex === -1 ? 0 : 1);
	assert.equal(counts.future, got.future);
	assert.equal(counts.past + counts.current + counts.future, LIFESPAN_YEARS);
}

test("lifeProgress 在固定时刻与独立逐年计数一致", () => {
	const instants = [
		BIRTH_EPOCH_MS,
		at(1995, 7, 25, 0, 0, 1),
		at(2024, 2, 29, 12),
		at(2026, 7, 24, 23, 59, 59), // 31 岁生日前一秒
		at(2026, 7, 25), // 31 岁生日当天 0 点
		at(2026, 12, 21),
		at(2026, 12, 22),
		at(2074, 7, 25),
		at(2075, 7, 24, 23, 59, 59),
		TARGET_EPOCH_MS - 1000,
		TARGET_EPOCH_MS,
		TARGET_EPOCH_MS + 1000,
	];
	for (const now of instants) assertProgressMatches(now);
});

test("lifeProgress 关键节点", () => {
	// 出生时：第 1 个点（索引 0）是当前年，其余未来
	const birth = lifeProgress(BIRTH_EPOCH_MS);
	assert.equal(birth.completed, 0);
	assert.equal(birth.currentIndex, 0);
	assert.equal(birth.future, LIFESPAN_YEARS - 1);
	assert.equal(birth.statuses[0], "current");

	// 31 岁生日前一日仍是 30 岁，生日当天 0 点整满 31
	const before = lifeProgress(at(2026, 7, 24, 23, 59, 59));
	assert.equal(before.completed, 30);
	assert.equal(before.currentIndex, 30);
	assert.equal(before.statuses[30], "current");
	assert.equal(before.statuses[31], "future");

	const birthday = lifeProgress(at(2026, 7, 25));
	assert.equal(birthday.completed, 31);
	assert.equal(birthday.currentIndex, 31);
	assert.equal(birthday.statuses[30], "past");
	assert.equal(birthday.statuses[31], "current");

	// 2026-12-22：已过 31 年、当前 1、未来 48
	const progress = lifeProgress(at(2026, 12, 22));
	assert.equal(progress.completed, 31);
	assert.equal(progress.currentIndex, 31);
	assert.equal(progress.future, 48);
	assert.equal(
		progress.statuses.filter((s) => s === "past").length,
		31,
	);
	assert.equal(
		progress.statuses.filter((s) => s === "current").length,
		1,
	);
	assert.equal(
		progress.statuses.filter((s) => s === "future").length,
		48,
	);

	// 79 -> 80：最后一秒最后一个点是当前，目标时刻及之后全部 past
	const beforeTarget = lifeProgress(TARGET_EPOCH_MS - 1000);
	assert.equal(beforeTarget.completed, 79);
	assert.equal(beforeTarget.currentIndex, 79);
	assert.equal(beforeTarget.future, 0);
	assert.equal(beforeTarget.statuses[79], "current");

	for (const now of [TARGET_EPOCH_MS, TARGET_EPOCH_MS + 1]) {
		const done = lifeProgress(now);
		assert.equal(done.completed, 80);
		assert.equal(done.currentIndex, -1);
		assert.equal(done.future, 0);
		assert.ok(done.statuses.every((s) => s === "past"));
	}
});
