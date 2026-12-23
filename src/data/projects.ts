// 作品时间线的数据源：新增项目时在数组里加一项即可，页面按日期从新到旧排列
export interface Project {
	// 最近一次更新日期（YYYY-MM-DD）：公开项目取 GitHub 的最后推送日期，私有项目取本地最后一次提交日期
	date: string;
	name: string;
	description: string;
	// 公开项目的链接；私有/未公开项目不填
	url?: string;
	// 可选：public 目录下的图标路径，例如 /images/projects/xxx.webp
	icon?: string;
	// 可选：技术栈/标签
	tags?: string[];
}

const github = (repo: string) => `https://github.com/ekkoxusu/${repo}`;

export const projects: Project[] = [
	{
		date: "2026-12-23",
		name: "溯的扫帚（Broom）",
		description:
			"原生 SwiftUI + AppKit 打造的 macOS 状态栏内存管理器：只显示已启用的桌面 App 与本地 node/java 开发服务，按 physical footprint 占比排序，悬停可一键退出/停止；设置里管理启用清单，开机自启默认关闭。",
		icon: "/images/projects/su-broom-icon.webp",
		tags: ["macOS", "Swift", "SwiftUI", "AppKit", "SMAppService"],
	},
	{
		date: "2026-12-21",
		name: "FreeHand（SuAgent）",
		description:
			"AG-UI + OpenUI 可操作卡片与全量 React 前端 fork；The bitter lesson applied to agent harnesses",
		icon: "/images/projects/freehand-icon.webp",
		url: github("FreeHand"),
	},
	{
		date: "2026-12-20",
		name: "xhs-reader",
		description: "小红书分享链接清爽阅读页",
		icon: "/images/projects/xhs-reader-icon.webp",
	},
	{
		date: "2026-11-17",
		name: "Dejavu",
		description: "网页操作录制为标准数据包供 AI Agent 复现",
		icon: "/images/projects/dejavu-icon.webp",
		url: github("Dejavu"),
	},
	{
		date: "2026-11-13",
		name: "LinkSense",
		description:
			"The open-source alternative to WorkBuddy / ChatGPT Enterprise",
		icon: "/images/projects/linksense-icon.webp",
		url: github("LinkSense"),
	},
	{
		date: "2026-11-12",
		name: "web-edit",
		description: "像改 PPT 一样改网页，可视化拖拽编辑 Ctrl+S 写回 HTML",
		icon: "/images/projects/web-edit-icon.webp",
		url: github("web-edit"),
	},
	{
		date: "2026-11-10",
		name: "BettaFish",
		description: "微舆：多 Agent 舆情分析助手",
		icon: "/images/projects/bettafish-icon.webp",
		url: github("BettaFish"),
	},
	{
		date: "2026-10-21",
		name: "edgeever",
		description:
			"AI-native knowledge base，Evernote/Obsidian alternative，instant sync + MCP",
		icon: "/images/projects/edgeever-icon.webp",
		url: github("edgeever"),
	},
	{
		date: "2026-08-07",
		name: "flash_chrome_plugin",
		description: "浏览器摸鱼插件",
		icon: "/images/projects/flash-chrome-plugin-icon.webp",
		url: github("flash_chrome_plugin"),
	},
];
