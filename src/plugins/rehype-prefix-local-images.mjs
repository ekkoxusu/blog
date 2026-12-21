import { visit } from "unist-util-visit";

// Markdown 中写的本地图片路径是 /images/...，站点部署在 /blog 子路径下，
// 渲染时补上 base 前缀，保证生产环境能正确访问 public 下的本地图片。
export function rehypePrefixLocalImages() {
	return (tree) => {
		visit(tree, "element", (node) => {
			if (node.tagName !== "img" || !node.properties) return;
			const src = node.properties.src;
			if (typeof src === "string" && src.startsWith("/images/")) {
				node.properties.src = `/blog${src}`;
			}
		});
	};
}
