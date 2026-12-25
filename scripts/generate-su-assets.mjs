#!/usr/bin/env node
/**
 * Generate static hand-drawn cursive 「溯」 assets from src/data/su-glyph.ts:
 *   - public/images/su-handdrawn.svg
 *   - public/images/su-handdrawn.png (1024x1024)
 *   - public/favicon/su-favicon.svg
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const glyphSource = fs.readFileSync(
	path.join(rootDir, "src/data/su-glyph.ts"),
	"utf8",
);

const silMatch = glyphSource.match(
	/export const SU_SILHOUETTE_PATH\s*=\s*"([^"]+)"/,
);
if (!silMatch) {
	throw new Error("Could not find SU_SILHOUETTE_PATH in src/data/su-glyph.ts");
}
const silhouette = silMatch[1];

// 1. Hand-drawn cursive showcase SVG (512x512 warm-paper rounded card)
const handdrawnSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="溯 草书手绘标识">
  <title>溯</title>
  <defs>
    <linearGradient id="su-paper" x1="0" y1="0" x2="512" y2="512" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#fbfaf7" />
      <stop offset="100%" stop-color="#f3efe8" />
    </linearGradient>
    <linearGradient id="su-ink" x1="22" y1="28" x2="192" y2="198" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#141416" />
      <stop offset="68%" stop-color="#262422" />
      <stop offset="100%" stop-color="#c97b36" />
    </linearGradient>
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="96" fill="url(#su-paper)" stroke="#e4dfd6" stroke-width="4" />
  <g transform="translate(52 52) scale(1.85)">
    <path d="${silhouette}" fill="url(#su-ink)" fill-rule="evenodd" />
  </g>
</svg>
`;

// 2. Favicon SVG (bold cursive silhouette inside warm rounded tile)
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="64" height="64" role="img" aria-label="溯">
  <title>溯</title>
  <defs>
    <linearGradient id="su-fav-ink" x1="22" y1="28" x2="192" y2="198" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#141416" />
      <stop offset="68%" stop-color="#262422" />
      <stop offset="100%" stop-color="#c97b36" />
    </linearGradient>
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="112" fill="#fafafa" stroke="#d4d4d8" stroke-width="18" />
  <g transform="translate(42 42) scale(1.95)">
    <path d="${silhouette}" fill="url(#su-fav-ink)" fill-rule="evenodd" />
  </g>
</svg>
`;

const imagesDir = path.join(rootDir, "public/images");
const faviconDir = path.join(rootDir, "public/favicon");
fs.mkdirSync(imagesDir, { recursive: true });
fs.mkdirSync(faviconDir, { recursive: true });

const svgOutPath = path.join(imagesDir, "su-handdrawn.svg");
const pngOutPath = path.join(imagesDir, "su-handdrawn.png");
const favOutPath = path.join(faviconDir, "su-favicon.svg");

fs.writeFileSync(svgOutPath, handdrawnSvg, "utf8");
fs.writeFileSync(favOutPath, faviconSvg, "utf8");

await sharp(Buffer.from(handdrawnSvg))
	.resize(1024, 1024)
	.png({ compressionLevel: 9 })
	.toFile(pngOutPath);

console.log("Generated:", {
	svg: path.relative(rootDir, svgOutPath),
	png: path.relative(rootDir, pngOutPath),
	favicon: path.relative(rootDir, favOutPath),
});
