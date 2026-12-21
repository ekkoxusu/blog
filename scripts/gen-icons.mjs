// 从已安装的 @iconify-json 图标集里抽出 Svelte 组件用到的图标，生成本地图标数据 src/utils/icons.ts。
// 这样 @iconify/svelte 不必在运行时请求 api.iconify.design（国内经常连不上）。
// 用法：node scripts/gen-icons.mjs

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const SRC = path.resolve("src");

// 递归找出所有 Svelte 组件
function svelteFiles(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.isDirectory()) return svelteFiles(path.join(dir, entry.name));
		return entry.name.endsWith(".svelte") ? [path.join(dir, entry.name)] : [];
	});
}

// 组件里 icon="..." 字面量
const used = new Set(
	svelteFiles(SRC).flatMap((file) =>
		[...readFileSync(file, "utf8").matchAll(/\bicon="([^"]+)"/g)].map(
			(m) => m[1],
		),
	),
);

// 取单个图标的数据，别名解析到源图标
function iconData(set, name) {
	if (set.icons[name]) return set.icons[name];
	const alias = set.aliases?.[name];
	if (!alias) throw new Error(`Icon ${set.prefix}:${name} not found`);
	const { parent, ...props } = alias;
	return { ...set.icons[parent], ...props };
}

const loaded = new Map();
const groups = new Map();
for (const name of [...used].sort()) {
	const [prefix, iconName] = name.split(":");
	if (!loaded.has(prefix)) {
		loaded.set(
			prefix,
			JSON.parse(
				readFileSync(
					require.resolve(`@iconify-json/${prefix}/icons.json`),
					"utf8",
				),
			),
		);
	}
	const set = loaded.get(prefix);
	// 只带上 addCollection 需要的前缀、默认尺寸和用到的图标
	if (!groups.has(prefix)) {
		groups.set(prefix, {
			prefix,
			icons: {},
			width: set.width,
			height: set.height,
		});
	}
	groups.get(prefix).icons[iconName] = iconData(set, iconName);
}

const header = `// 由 scripts/gen-icons.mjs 生成，请勿手改：Svelte 组件用到的图标数据。
// 在组件里 import 本模块即可本地注册图标，@iconify/svelte 就不会去请求 api.iconify.design。
import { addCollection } from "@iconify/svelte";

`;
const body = [...groups.values()]
	.map((group) => `addCollection(${JSON.stringify(group)});`)
	.join("\n");
writeFileSync(path.join(SRC, "utils", "icons.ts"), `${header}${body}\n`);
console.log(
	`Generated src/utils/icons.ts with ${used.size} icons: ${[...used].join(", ")}`,
);
