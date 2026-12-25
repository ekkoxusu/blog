# 博客「溯」手绘风格图片与开屏勾画动画设计

日期：2026-12-25
参考实现：`/Users/su/work/me/FreeHand/frontend/src/components/SuSplash.tsx`、`/Users/su/work/me/FreeHand/frontend/src/components/SuLogo.tsx`
目标仓库：`/Users/su/work/me/blog`（Astro + Fuwari + Swup，线上地址 `https://www.46666666.xyz/blog/`）

## 1. 目标与范围

1. 设计极简钢笔/行书手写风格的汉字「溯」矢量字形（13 笔真实笔顺 + 提按加重段），延续 `Su` 的墨色渐暖琥珀金笔尖风格。
2. 在博客中实现首屏手绘勾画开屏动画：逐笔书写「溯」并伴随琥珀金笔尖光晕，成字停留后飞入左侧个人卡片（`Profile.astro`）中的「溯」签名位置。
3. 将静态手绘图片导出为 `public/images/su-handdrawn.svg` 与 `public/images/su-handdrawn.png`（1024×1024），并新增 `public/favicon/su-favicon.svg` 更新站点 Favicon。
4. 本地完成构建、测试与浏览器实测（亮/暗模式、飞入落点、重播与跳过），用户确认后再推送至 `vm118` 部署线上。

## 2. 字形与 13 笔勾画流程

统一数据源置于 `src/data/su-glyph.ts`（`viewBox="0 0 220 220"`），供开屏动画、个人卡片签名、静态图与 Favicon 共用：

- **左部「氵」（3 笔）**：1. 上点 → 2. 中点 → 3. 提
- **中部「屰」（6 笔）**：4. 左点 → 5. 右短撇 → 6. 中横 → 7. 左竖折 → 8. 右短竖 → 9. 中竖撇
- **右部「月」（4 笔）**：10. 竖撇 → 11. 横折钩 → 12. 上短横 → 13. 下短横

提按质感（Pressure Accents）叠加在主骨架关键笔段上（提笔起锋、中横、中竖撇主干、月左竖、横折钩转折与主竖），在 `strokeLinecap="round"` 与 `strokeLinejoin="round"` 下呈现自然粗细过渡。

### 配色与明暗适配

- **亮色模式**：墨色线性渐变 `#141416 → #262422 → #c97b36`；遮罩背景跟随博客亮色 `--page-bg`
- **暗色模式**：暖宣白线性渐变 `#f2efe9 → #dcd6cc → #e5a95c`；遮罩背景跟随博客暗色 `--page-bg`
- **笔尖光晕**：核心 `#c97b36`（暗色 `#e5a95c`）+ 径向柔光 `#e5a95c → #d97757`

## 3. 开屏动画生命周期与交互

组件：`src/components/SuSplash.astro`，挂载在 `src/layouts/Layout.astro` 顶层（Swup 内容替换区外）。

- **防闪烁**：在 `Layout.astro` 的 `<head>` inline script 中同步判定是否需要播放开屏（检查 `prefers-reduced-motion`、`?splash=1` 与 `sessionStorage['su-blog.splashed']`），需要播放时立即为 `<html>` 添加 `su-splash-pending` 类，防止博客内容在动画启动前短暂闪现。
- **时间轴**：
  - `0–120ms`：画布就位
  - `120–1850ms`：13 笔按路径长度权重分配时长依次勾画（笔画间 `24ms` 提笔间隔，部件切换 `58ms` 呼吸停顿）；笔尖光晕沿当前笔画 `getPointAtLength()` 移动，换笔瞬间柔和淡隐
  - `1850–2180ms`：成字停留展示，笔尖光晕淡出
  - `2180–2950ms`：测量 `[data-su-brand-anchor="profile"]` 的视口矩形，以 `cubic easeInOut` 平滑位移缩放到目标签名位置并淡出遮罩；若目标不在视口内，则原地轻缩并淡出
- **交互与兜底**：
  - 点击遮罩任意位置或按任意键跳过书写阶段，直接进入飞入收尾
  - 点击左侧 `Profile.astro` 的「溯」手写签名可随时重播开屏动画（通过自定义事件 `su-splash:replay` 触发，兼容 Swup 页面切换）
  - 安全超时 `6000ms` 自动结束并清理遮罩，避免任何异常导致页面不可交互

## 4. 组件与文件清单

- `src/data/su-glyph.ts`：「溯」13 笔路径、提按加重段、分段停顿元数据
- `src/components/SuMark.astro`：静态手绘「溯」SVG 组件（支持亮/暗模式，用于 Profile 卡片并作为飞入锚点）
- `src/components/SuSplash.astro`：全屏逐笔书写与飞入动画组件（原生 SVG + TypeScript，无框架开销）
- `src/components/widget/Profile.astro`：用 `SuMark` 替换纯文本「溯」并支持点击重播
- `src/layouts/Layout.astro`：首屏防闪烁判定 + 挂载 `SuSplash`
- `src/styles/components.css`：开屏遮罩、签名按钮与暗色渐变变量样式
- `scripts/generate-su-assets.mjs`：从 `src/data/su-glyph.ts` 一键导出 `public/images/su-handdrawn.svg`、`public/images/su-handdrawn.png`、`public/favicon/su-favicon.svg`
- `src/config.ts`：配置 `favicon` 使用 `/favicon/su-favicon.svg`

## 5. 验证计划

1. 运行 `pnpm run format` / `pnpm check` / `pnpm test` / `pnpm build`，确保类型、Biome、单测与 Astro + Pagefind 构建全绿。
2. 通过 `scripts/generate-su-assets.mjs` 生成静态手绘 SVG/PNG 与 Favicon，并用图像查看确认「溯」字比例、笔锋和清晰度。
3. 启动本地预览服务器，在浏览器实测亮/暗模式开屏动画、飞入 Profile 卡片落点、跳过与点击重播、以及 Swup 跨页跳转不重复触发。
