<script lang="ts">
import { onMount } from "svelte";

import I18nKey from "../i18n/i18nKey";
import { i18n } from "../i18n/translation";
import { getPostUrlBySlug, url } from "../utils/url-utils";

export let sortedPosts: Post[] = [];

interface Post {
	slug: string;
	data: {
		title: string;
		tags: string[];
		category?: string | null;
		published: Date;
	};
}

interface Group {
	year: number;
	posts: Post[];
}

let groups: Group[] = [];
let ready = false;

function formatDate(date: Date) {
	const month = (date.getMonth() + 1).toString().padStart(2, "0");
	const day = date.getDate().toString().padStart(2, "0");
	return `${month}-${day}`;
}

onMount(() => {
	// 要筛选的标签与分类来自 URL 查询参数，不是组件入参
	const params = new URLSearchParams(window.location.search);
	const tags: string[] = params.has("tag") ? params.getAll("tag") : [];
	const categories: string[] = params.has("category")
		? params.getAll("category")
		: [];
	const uncategorized = params.get("uncategorized");

	let filteredPosts: Post[] = sortedPosts;

	if (tags.length > 0) {
		filteredPosts = filteredPosts.filter(
			(post) =>
				Array.isArray(post.data.tags) &&
				post.data.tags.some((tag) => tags.includes(tag)),
		);
	}

	if (categories.length > 0) {
		filteredPosts = filteredPosts.filter(
			(post) => post.data.category && categories.includes(post.data.category),
		);
	}

	if (uncategorized) {
		filteredPosts = filteredPosts.filter((post) => !post.data.category);
	}

	const grouped = filteredPosts.reduce(
		(acc, post) => {
			const year = post.data.published.getFullYear();
			if (!acc[year]) {
				acc[year] = [];
			}
			acc[year].push(post);
			return acc;
		},
		{} as Record<number, Post[]>,
	);

	const groupedPostsArray = Object.keys(grouped).map((yearStr) => ({
		year: Number.parseInt(yearStr, 10),
		posts: grouped[Number.parseInt(yearStr, 10)],
	}));

	groupedPostsArray.sort((a, b) => b.year - a.year);

	groups = groupedPostsArray;
	ready = true;
});
</script>

<div class="card-base archive-card">
    {#if !ready}
        <div class="timeline-status" aria-busy="true">加载中…</div>
    {:else if groups.length === 0}
        <div class="timeline-empty">
            <p class="empty-title">没有匹配的文章</p>
            <p class="empty-hint">当前筛选条件下没有找到文章，试试其他分类或标签。</p>
            <a class="empty-link" href={url("/archive/")}>查看全部文章</a>
        </div>
    {:else}
        <div class="timeline">
            {#each groups as group (group.year)}
                <section class="timeline-year" aria-label={`${group.year} 年`}>
                    <header class="year-head">
                        <span class="year-badge">{group.year}</span>
                        <span class="year-count">
                            {group.posts.length} {i18n(group.posts.length === 1 ? I18nKey.postCount : I18nKey.postsCount)}
                        </span>
                    </header>

                    <ol class="timeline-list">
                        {#each group.posts as post (post.slug)}
                            <li class="timeline-item">
                                <a
                                        href={getPostUrlBySlug(post.slug)}
                                        aria-label={post.data.title}
                                        class="timeline-row"
                                >
                                    <time
                                            class="timeline-date"
                                            datetime={post.data.published.toISOString().slice(0, 10)}
                                    >
                                        {formatDate(post.data.published)}
                                    </time>

                                    <span class="timeline-rail" aria-hidden="true">
                                        <span class="timeline-dot"></span>
                                    </span>

                                    <span class="timeline-content">
                                        <span class="timeline-title">{post.data.title}</span>
                                        {#if post.data.category || post.data.tags?.length}
                                            <span class="timeline-meta">
                                                {#if post.data.category}
                                                    <span class="timeline-category">{post.data.category}</span>
                                                {/if}
                                                {#if post.data.tags?.length}
                                                    <span class="timeline-tags">
                                                        {#each post.data.tags as tag}
                                                            <span class="timeline-tag">#{tag}</span>
                                                        {/each}
                                                    </span>
                                                {/if}
                                            </span>
                                        {/if}
                                    </span>
                                </a>
                            </li>
                        {/each}
                    </ol>
                </section>
            {/each}
        </div>
    {/if}
</div>

<style>
    .archive-card {
        padding: 1.5rem 1.25rem;
    }

    .timeline-status {
        padding: 2rem 0;
        text-align: center;
        font-size: 0.875rem;
        color: var(--btn-content);
        opacity: 0.7;
    }

    .timeline-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.5rem;
        padding: 2.5rem 1rem;
        text-align: center;
    }

    .empty-title {
        font-size: 1rem;
        font-weight: 700;
        color: rgb(0 0 0 / 0.75);
    }

    .empty-hint {
        font-size: 0.875rem;
        color: rgb(0 0 0 / 0.5);
    }

    .empty-link {
        margin-top: 0.5rem;
        padding: 0.35rem 0.9rem;
        border-radius: 9999px;
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--btn-content);
        background: var(--btn-regular-bg);
        transition: background-color 0.2s, color 0.2s;
    }

    .empty-link:hover {
        background: var(--btn-regular-bg-hover);
    }

    .empty-link:focus-visible {
        outline: 2px solid var(--primary);
        outline-offset: 2px;
    }

    .timeline {
        display: flex;
        flex-direction: column;
        gap: 2rem;
    }

    .timeline-year {
        min-width: 0;
    }

    .year-head {
        display: flex;
        align-items: center;
        gap: 0.65rem;
        margin-bottom: 0.85rem;
    }

    .year-head::after {
        content: "";
        flex: 1;
        height: 1px;
        background: var(--line-divider);
    }

    .year-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0.15rem 0.8rem;
        border-radius: 9999px;
        background: var(--btn-regular-bg);
        border: 1px solid color-mix(in oklch, var(--primary) 35%, transparent);
        color: var(--btn-content);
        font-size: 1.3rem;
        font-weight: 800;
        line-height: 1.4;
        letter-spacing: 0.02em;
        font-variant-numeric: tabular-nums;
    }

    .year-count {
        font-size: 0.8rem;
        color: rgb(0 0 0 / 0.5);
        white-space: nowrap;
    }

    .timeline-list {
        --date-w: 3.1rem;
        --rail-w: 1.1rem;
        position: relative;
        margin: 0;
        padding: 0;
        list-style: none;
    }

    /* 连续竖直主线：主题色由深到浅贯穿该年所有文章节点 */
    .timeline-list::before {
        content: "";
        position: absolute;
        left: calc(var(--date-w) + var(--rail-w) / 2 - 1px);
        top: 1.15rem;
        bottom: 0.6rem;
        width: 2px;
        border-radius: 2px;
        background: linear-gradient(
            to bottom,
            color-mix(in oklch, var(--primary) 60%, transparent),
            color-mix(in oklch, var(--primary) 25%, transparent) 65%,
            var(--line-divider)
        );
        pointer-events: none;
        z-index: 1;
    }

    .timeline-item {
        min-width: 0;
    }

    .timeline-row {
        display: grid;
        grid-template-columns: var(--date-w) var(--rail-w) minmax(0, 1fr);
        align-items: start;
        padding: 0.45rem 0.5rem 0.45rem 0;
        border-radius: 0.75rem;
        color: inherit;
        text-decoration: none;
        transition: background-color 0.2s ease;
    }

    .timeline-row:hover {
        background: var(--btn-plain-bg-hover);
    }

    .timeline-row:active {
        background: var(--btn-plain-bg-active);
    }

    .timeline-row:focus-visible {
        outline: 2px solid var(--primary);
        outline-offset: 2px;
    }

    .timeline-date {
        justify-self: end;
        margin-top: 0.15rem;
        padding: 0.1rem 0.38rem;
        border-radius: 9999px;
        background: var(--btn-regular-bg);
        color: var(--btn-content);
        font-family: "JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.68rem;
        line-height: 1.5;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        transition: background-color 0.2s ease;
    }

    .timeline-row:hover .timeline-date,
    .timeline-row:focus-visible .timeline-date {
        background: var(--btn-regular-bg-hover);
    }

    .timeline-rail {
        position: relative;
        z-index: 2;
        display: flex;
        justify-content: center;
        align-self: stretch;
        padding-top: 0.35rem;
    }

    .timeline-dot {
        width: 0.7rem;
        height: 0.7rem;
        border-radius: 9999px;
        background: var(--card-bg);
        border: 2px solid var(--primary);
        box-shadow: 0 0 0 3px var(--card-bg);
        transition: transform 0.2s ease, background-color 0.2s ease, box-shadow 0.2s ease;
    }

    .timeline-row:hover .timeline-dot,
    .timeline-row:focus-visible .timeline-dot {
        transform: scale(1.3);
        background: var(--primary);
        box-shadow: 0 0 0 4px color-mix(in oklch, var(--primary) 22%, var(--card-bg));
    }

    .timeline-row:active .timeline-dot {
        transform: scale(1.15);
    }

    .timeline-content {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
    }

    .timeline-title {
        display: block;
        font-size: 0.95rem;
        font-weight: 700;
        line-height: 1.5;
        color: rgb(0 0 0 / 0.9);
        overflow-wrap: anywhere;
        transition: color 0.2s ease, transform 0.2s ease;
    }

    .timeline-row:hover .timeline-title,
    .timeline-row:focus-visible .timeline-title {
        color: var(--primary);
        transform: translateX(2px);
    }

    .timeline-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.3rem 0.5rem;
        min-width: 0;
    }

    .timeline-category {
        display: inline-flex;
        align-items: center;
        padding: 0.05rem 0.5rem;
        border-radius: 9999px;
        font-size: 0.68rem;
        font-weight: 600;
        line-height: 1.5;
        white-space: nowrap;
        background: color-mix(in oklch, var(--primary) 14%, var(--card-bg));
        color: color-mix(in oklch, var(--primary) 60%, black);
    }

    .timeline-tags {
        display: inline-flex;
        flex-wrap: wrap;
        gap: 0.1rem 0.4rem;
        min-width: 0;
        font-size: 0.7rem;
        line-height: 1.5;
        color: rgb(0 0 0 / 0.38);
    }

    .timeline-tag {
        white-space: nowrap;
    }

    :global(.dark) .empty-title {
        color: rgb(255 255 255 / 0.75);
    }

    :global(.dark) .empty-hint {
        color: rgb(255 255 255 / 0.5);
    }

    :global(.dark) .year-count {
        color: rgb(255 255 255 / 0.5);
    }

    :global(.dark) .timeline-title {
        color: rgb(255 255 255 / 0.9);
    }

    :global(.dark) .timeline-category {
        color: var(--primary);
    }

    :global(.dark) .timeline-tags {
        color: rgb(255 255 255 / 0.38);
    }

    @media (min-width: 640px) {
        .archive-card {
            padding: 1.75rem 2rem;
        }

        .timeline-list {
            --date-w: 3.4rem;
            --rail-w: 1.35rem;
        }

        .year-badge {
            font-size: 1.5rem;
        }

        .timeline-row {
            padding: 0.55rem 0.75rem 0.55rem 0;
        }

        .timeline-title {
            font-size: 1rem;
        }

        .timeline-date {
            font-size: 0.72rem;
        }
    }

    @media (max-width: 639px) {
        .timeline-tags {
            display: none;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .timeline-row,
        .timeline-date,
        .timeline-dot,
        .timeline-title {
            transition: none;
        }
    }
</style>
