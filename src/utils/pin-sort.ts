// 首页置顶排序：pinned 文章优先，其余保持原顺序（稳定、不增不减）
export function sortPinnedFirst<T extends { data: { pinned?: boolean } }>(
	posts: readonly T[],
): T[] {
	const pinned: T[] = [];
	const rest: T[] = [];
	for (const post of posts) {
		(post.data.pinned === true ? pinned : rest).push(post);
	}
	return [...pinned, ...rest];
}
