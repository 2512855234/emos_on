// 从 Font Awesome Free 官方 SVG 生成内联 sprite。
// 用法：node scripts/build-icons.mjs
// 图标版权：Font Awesome Free 6.x，图标部分为 CC BY 4.0（https://fontawesome.com/license/free）
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = join(__dirname, "..", "src", "icons-sprite.html");
const VERSION = "6.5.1";
// cdnjs 的 font-awesome 包不含独立 svgs/ 目录，改用官方 npm 包镜像（内容逐字一致）
const BASE = `https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@${VERSION}/svgs`;

const SOLID = [
  "house", "film", "list", "cloud-arrow-up", "cloud-arrow-down", "ellipsis",
  "user", "user-group", "id-card", "key", "lock", "database", "carrot", "heart",
  "network-wired", "right-to-bracket", "right-from-bracket", "rotate", "rotate-right",
  "magnifying-glass", "chevron-left", "chevron-right", "chevron-up", "chevron-down",
  "arrow-left", "arrow-up-from-bracket", "download", "play", "pause", "stop", "plug",
  "folder-open", "folder-tree", "floppy-disk", "list-ol", "list-check",
  "check", "plus", "pen", "trash-can", "broom", "xmark",
];
const BRANDS = ["telegram"];

async function fetchSymbol(style, name) {
  const url = `${BASE}/${style}/${name}.svg`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${style}/${name}: HTTP ${response.status}`);
  const svg = await response.text();
  const viewBox = svg.match(/viewBox="([^"]+)"/)?.[1];
  const paths = Array.from(svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)).map((m) => m[1]);
  if (!viewBox || !paths.length) throw new Error(`${style}/${name}: 无法解析 viewBox 或 path`);
  return `  <symbol id="i-${name}" viewBox="${viewBox}">${paths.map((d) => `<path d="${d}"/>`).join("")}</symbol>`;
}

const targets = [
  ...SOLID.map((name) => ["solid", name]),
  ...BRANDS.map((name) => ["brands", name]),
];

const symbols = [];
const failures = [];
// 并发 6，避免打满 CDN
const queue = targets.slice();
await Promise.all(Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const [style, name] = queue.shift();
    try {
      symbols.push([name, await fetchSymbol(style, name)]);
    } catch (e) {
      failures.push(e.message);
    }
  }
}));

if (failures.length) {
  console.error("以下图标抓取失败：\n" + failures.join("\n"));
  process.exit(1);
}

const order = new Map(targets.map(([, name], index) => [name, index]));
symbols.sort((a, b) => order.get(a[0]) - order.get(b[0]));

const content = [
  `<!-- 由 scripts/build-icons.mjs 自动生成，请勿手改。重新生成：npm run icons -->`,
  `<!-- 图标来源：Font Awesome Free ${VERSION}，图标部分采用 CC BY 4.0 许可 https://fontawesome.com/license/free -->`,
  `<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">`,
  ...symbols.map(([, symbol]) => symbol),
  `</svg>`,
  ``,
].join("\n");

writeFileSync(OUT_FILE, content, "utf8");
console.log(`已生成 ${symbols.length} 个图标 → ${OUT_FILE}`);