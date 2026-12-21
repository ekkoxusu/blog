// 时间线通用工具：把带日期（YYYY-MM-DD）的条目按年份分组，供归档与作品时间线复用
export interface TimelineGroup<T> {
	year: number;
	items: T[];
}

// 先按日期从新到旧排序（同日保持原顺序），再按年份分组，年份同样从新到旧
export function groupByYear<T extends { date: string }>(
	items: T[],
): TimelineGroup<T>[] {
	const sorted = [...items].sort((a, b) =>
		a.date < b.date ? 1 : a.date > b.date ? -1 : 0,
	);

	const groups = new Map<number, T[]>();
	for (const item of sorted) {
		const year = Number(item.date.slice(0, 4));
		if (!groups.has(year)) groups.set(year, []);
		groups.get(year)?.push(item);
	}

	return [...groups.entries()]
		.sort(([a], [b]) => b - a)
		.map(([year, list]) => ({ year, items: list }));
}

// 取 YYYY-MM-DD 中的月日部分用于时间线左侧显示
export function monthDay(date: string): string {
	return date.slice(5);
}
