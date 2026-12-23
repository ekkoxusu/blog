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
		url: github("FreeHand"),
	},
	{
		date: "2026-12-21",
		name: "stock-web",
		description: "A 股研究台：行情、持仓、回测、AI 评测与 MCP 能力",
	},
	{
		date: "2026-12-20",
		name: "xhs-reader",
		description: "小红书分享链接清爽阅读页",
	},
	{
		date: "2026-12-16",
		name: "yiqiqu",
		description: "一起取 MVP",
	},
	{
		date: "2026-12-15",
		name: "doAnything",
		description: "DoAnything 前端与品牌页面",
	},
	{
		date: "2026-12-11",
		name: "open-webui",
		description: "AI 界面 fork",
		url: github("open-webui"),
	},
	{
		date: "2026-11-17",
		name: "Dejavu",
		description: "网页操作录制为标准数据包供 AI Agent 复现",
		url: github("Dejavu"),
	},
	{
		date: "2026-11-13",
		name: "LinkSense",
		description:
			"The open-source alternative to WorkBuddy / ChatGPT Enterprise",
		url: github("LinkSense"),
	},
	{
		date: "2026-11-12",
		name: "web-edit",
		description: "像改 PPT 一样改网页，可视化拖拽编辑 Ctrl+S 写回 HTML",
		url: github("web-edit"),
	},
	{
		date: "2026-11-10",
		name: "BettaFish",
		description: "微舆：多 Agent 舆情分析助手",
		url: github("BettaFish"),
	},
	{
		date: "2026-10-21",
		name: "edgeever",
		description:
			"AI-native knowledge base，Evernote/Obsidian alternative，instant sync + MCP",
		url: github("edgeever"),
	},
	{
		date: "2026-08-07",
		name: "flash_chrome_plugin",
		description: "浏览器摸鱼插件",
		url: github("flash_chrome_plugin"),
	},
];
