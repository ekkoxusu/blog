// 寿命倒计时的纯计算逻辑：不依赖 DOM，可在 `pnpm test`（node --test）里直接运行

export const LIFESPAN_YEARS = 80;
// 出生时刻与 80 岁目标时刻（Asia/Shanghai 自 1991 年起无夏令时，固定 +08:00）
export const BIRTH_EPOCH_MS = Date.parse("1995-07-25T00:00:00+08:00");
export const TARGET_EPOCH_MS = Date.parse("2075-07-25T00:00:00+08:00");

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export type LifeStatus = "past" | "current" | "future";

export interface LifeProgress {
	total: number;
	completed: number;
	currentIndex: number;
	future: number;
	statuses: LifeStatus[];
}

// 80 个点对应第 1..80 年：已满周岁为 past，当前所在年为 current，其余为 future
export function lifeProgress(nowMs: number): LifeProgress {
	let completed = 0;
	while (
		completed < LIFESPAN_YEARS &&
		shiftYearsForward(BIRTH_EPOCH_MS, completed + 1) <= nowMs
	) {
		completed++;
	}
	const currentIndex = completed < LIFESPAN_YEARS ? completed : -1;
	const statuses: LifeStatus[] = Array.from(
		{ length: LIFESPAN_YEARS },
		(_, i) =>
			i < completed ? "past" : i === currentIndex ? "current" : "future",
	);
	const future = statuses.filter((status) => status === "future").length;
	return { total: LIFESPAN_YEARS, completed, currentIndex, future, statuses };
}

export interface LifespanRemaining {
	years: number;
	days: number;
	hours: number;
	minutes: number;
	seconds: number;
}

// 把某个时刻按日历向后推 years 年（月、日、时分秒保持不变），返回新的时间戳
function shiftYearsForward(ms: number, years: number): number {
	const date = new Date(ms);
	date.setUTCFullYear(date.getUTCFullYear() + years);
	return date.getTime();
}

// 计算 nowMs 到 targetMs 的剩余时间：整年按日历周年（从 now 出发）计数，余量按固定单位拆分
export function remainingLifespan(
	nowMs: number,
	targetMs = TARGET_EPOCH_MS,
): LifespanRemaining | null {
	if (nowMs >= targetMs) return null;

	// 从 now 出发能整年推到的最远周年时刻，不得超过目标时刻
	const years =
		new Date(targetMs).getUTCFullYear() - new Date(nowMs).getUTCFullYear();
	const fullYears =
		shiftYearsForward(nowMs, years) > targetMs ? years - 1 : years;

	const restMs = targetMs - shiftYearsForward(nowMs, fullYears);
	const days = Math.floor(restMs / DAY_MS);
	const withinDay = restMs - days * DAY_MS;
	const hours = Math.floor(withinDay / HOUR_MS);
	const minutes = Math.floor((withinDay % HOUR_MS) / MINUTE_MS);
	const seconds = Math.floor((withinDay % MINUTE_MS) / 1000);
	return { years: fullYears, days, hours, minutes, seconds };
}

const pad = (n: number) => String(n).padStart(2, "0");

// 格式化为 “X 年 Y 天 HH:MM:SS”
export function formatCountdown(remaining: LifespanRemaining): string {
	const { years, days, hours, minutes, seconds } = remaining;
	return `${years} 年 ${days} 天 ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}
