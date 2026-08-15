# 执行任务书：前端优化（加载性能 / 布局结构 / 视觉统一）

> 本文件是给 AI 执行者的完整实施说明。**你不需要事先了解本项目**，所需上下文都写在下面。
> 请**严格按组顺序执行**（E → A → B → C → D），每组完成后运行该组验证，通过再继续。

---

## 0. 项目背景（必读）

**技术栈**：Node.js + Express 托管的纯静态前端。无前端框架、无构建步骤、无 TypeScript、无 CSS 预处理器。

**涉及文件**：

| 文件 | 行数 | 说明 |
| --- | --- | --- |
| `src/index.html` | 540 | 单页面，5 个 `page-*` 容器 |
| `src/app.js` | 3395 | 前端全部逻辑，ES module |
| `src/styles.css` | 2585 | 全部样式 |
| `server/index.mjs` | 2440 | Express 服务，只改静态托管那一处 |
| `scripts/build-icons.mjs` | — | **本次新增** |
| `src/icons-sprite.html` | — | **本次新增**（由脚本生成） |

**要解决的三类问题**：

1. **加载慢**：首屏被 cdnjs 上的 Font Awesome 全量 CSS（约 108KB，渲染阻塞）+ 两个 webfont（约 270KB）拖住；Express 静态服务无压缩，218KB 资源逐字节传输；启动时序导致带 `#media` 刷新必然先闪一下仪表盘；上传时进度回调触发全表重建，每秒几十上百次。
2. **布局割裂**：仪表盘限宽 620px，其他页面 ≥960px 时撑到 1640px，切换跳动；640–959px 平板区间宽页面被压在 620px 内；断点用了 `min-640 / min-960 / max-1280 / max-820` 四种混合写法互相覆盖。
3. **视觉不统一**：同一份样式表里三套设计语言并存，散落约 55 个不同的灰色十六进制值，5 档字重，10 档圆角。

### 0.1 硬性约束

1. **不引入任何新依赖**。`package.json` 目前只有 `express`，保持不变。**不要 `npm install`**（压缩用 Node 内置 `zlib`）。
2. **不引入前端框架/构建工具**。保持原生 HTML/CSS/JS 风格。
3. **不使用浏览器自动化工具验证**（会导致执行环境崩溃）。只用 `node --check` 和文中给出的命令。
4. **不实现深色模式**。颜色收敛为 token 挂在 `:root` 即可，为将来留结构。
5. **不改动任何业务逻辑**。本次只动加载方式、布局、样式和文中点名的 bug。不要顺手"优化"接口调用、上传协议、识别算法。
6. 项目里部分中文字符串写成 `\uXXXX` 转义形式，**沿用你所修改位置的既有写法**。
7. 保持 2 空格缩进、双引号、中文注释。

### 0.2 定位方式

每个改动给的行号是**改动前的参考值**，会随编辑漂移。**以「定位锚点」（一段唯一的原始代码）为准搜索定位**，不要盲目按行号跳转。

### 0.3 组间顺序说明

**E 组（bug 修复）必须最先做** —— 它最小、最独立，且其中 E1 会影响你在后续组里对状态样式的判断。
**B 组（SVG sprite）会大范围改动 HTML**，放在 A 组之后、C/D 组之前，避免和样式改动互相干扰。

---

## 1. 组别总览

| 组 | 内容 | 主要文件 |
| --- | --- | --- |
| **E** | 8 个既有 bug 修复 | index.html / app.js / package.json |
| **A** | 加载性能：压缩、启动时序、渲染卡顿、轮询、图片 | server/index.mjs / app.js / index.html |
| **B** | 内联 SVG sprite 替换 Font Awesome | 新增脚本 + index.html + app.js + styles.css |
| **C** | 布局结构：统一容器、断点归一、网格自适应 | styles.css / app.js |
| **D** | 视觉统一：token 层 + 全表色值收敛 | styles.css / index.html |

---

# E 组：既有 bug 修复

## E1. 状态药丸加载后失去样式

**问题**：`src/app.js` 的 `setStatus()` 写的是 `className = "status status--" + kind`，但 `src/styles.css` 里只有 `.pill` / `.pill--ok` / `.pill--bad` / `.pill--unknown`，**没有任何 `.status` 规则**。所以页面第一次状态更新后，右上角药丸就退化成无样式裸文字。

**文件**：`src/app.js`　**参考行号**：约 10–13

**定位锚点**：
```js
function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = "status status--" + kind;
}
```

改为：
```js
function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = "pill pill--" + kind;
}
```

> `kind` 的取值是 `"ok"` / `"bad"` / `"unknown"`，与 `.pill--ok` / `.pill--bad` / `.pill--unknown` 一一对应，无需改调用方。

---

## E2. 「更多」面板死链会静默跳回首页

**问题**：`src/index.html` 里「求片」「线路」两个 `<a href="#">` 没有绑定 handler 也没有 `preventDefault`。点击会把 `location.hash` 清空 → 触发 `hashchange` → `pageIdFromHash()` 返回 `page-dashboard` → 静默跳回仪表盘。顶部 `.brand` 同理。

**文件**：`src/index.html`

**定位锚点 1**：
```html
        <a class="sheet__item" href="#"><i class="fas fa-heart"></i><span>求片</span></a>
        <a class="sheet__item" href="#"><i class="fas fa-network-wired"></i><span>线路</span></a>
```

改为（这两个功能尚未实现，改成禁用按钮）：
```html
        <button class="sheet__item" type="button" disabled><i class="fas fa-heart"></i><span>求片</span></button>
        <button class="sheet__item" type="button" disabled><i class="fas fa-network-wired"></i><span>线路</span></button>
```

**定位锚点 2**：
```html
      <a class="brand" href="#">EMOS</a>
```

改为：
```html
      <a class="brand" href="#dashboard">EMOS</a>
```

**配套样式**（`src/styles.css`，追加到 `.sheet__item:hover, .sheet__item:active` 规则之后）：
```css
.sheet__item {
  border: 0;
  font-family: inherit;
  cursor: pointer;
}
.sheet__item[disabled] {
  opacity: .45;
  cursor: not-allowed;
}
.sheet__item[disabled]:hover {
  background: transparent;
}
```

---

## E3. 存储下拉框文案乱码

**问题**：两处 `<select>` 的 option 显示成 `????????` / `??` / `??`（编码损坏，原文已不可恢复）。

**文件**：`src/index.html`　**参考行号**：约 156–161 和 321–326

**共 2 处**，内容完全相同，都要改。

**定位锚点**（出现两次）：
```html
              <option value="auto">????????</option>
              <option value="global">??</option>
              <option value="internal">??</option>
```

改为：
```html
              <option value="auto">自动选择</option>
              <option value="global">全球存储</option>
              <option value="internal">内部存储</option>
```

> 取值对应 `src/app.js` 顶部的 `AUTO_UPLOAD_STORAGES = [FIXED_UPLOAD_STORAGE, "default", "global", "internal"]`，**只改显示文案，不要动 `value`**。

**另外**：`src/styles.css` 末尾有一行损坏的注释 `/* aria2 ???? */`，改为 `/* aria2 直链下载 */`。

---

## E4. 引用了未定义的 CSS 变量

**文件**：`src/app.js`　**参考行号**：约 161

**定位锚点**：`style="color:var(--key-color)"`

`--key-color` 在整个项目里从未定义。改为 `var(--brand)`。

---

## E5. 媒体表占位行跨列数不对

**文件**：`src/index.html`　**参考行号**：约 124

媒体表有 5 列，但初始占位行的 `<td>` 没有 `colspan`（JS 里用的都是 `colspan="5"`）。

**定位锚点**：
```html
                  <tr class="queue-empty-row"><td>点击搜索或刷新加载片库数据</td></tr>
```

改为：
```html
                  <tr class="queue-empty-row"><td colspan="5">点击搜索或刷新加载片库数据</td></tr>
```

---

## E6. 补 aria-live

**文件**：`src/index.html`

**定位锚点 1**：`<span id="status" class="pill pill--unknown">检测中…</span>`
改为：
```html
      <span id="status" class="pill pill--unknown" role="status" aria-live="polite">检测中…</span>
```

**定位锚点 2**：`<div class="toast-container" id="toast"></div>`
改为：
```html
    <div class="toast-container" id="toast" role="status" aria-live="polite"></div>
```

---

## E7. theme-color 与实际底色不符 + 预留深色模式结构

**文件**：`src/index.html`　**定位锚点**：`<meta name="theme-color" content="#ffffff">`

改为（`#f1f5f9` 是 D 组统一后的 `--paper` 值）：
```html
  <meta name="theme-color" content="#f1f5f9">
  <meta name="color-scheme" content="light">
```

---

## E8. 清理失效的 npm script

**文件**：`package.json`

`"gen": "node scripts/gen-endpoints.mjs"` 指向一个不存在的文件。删除该行（注意删掉上一行末尾的逗号）。

改后 `scripts` 段应为：
```json
  "scripts": {
    "start": "node server/index.mjs"
  },
```

### ✅ E 组验证

```bash
node --check src/app.js
```
并确认 `src/index.html` 中已无 `????` 字样：
```bash
grep -n "????" src/index.html src/styles.css || echo "乱码已清理"
```

---

# A 组：加载性能

## A1. 服务端压缩（收益最大）

**文件**：`server/index.mjs`

当前 `app.use(express.static(join(ROOT, "src")))` 无任何压缩。用 Node 内置 `zlib` 加一个针对静态文本资源的压缩中间件，**插在 `express.static` 之前**。

### A1.1 补 import

**定位锚点**（文件顶部）：
```js
import { open as openFile } from "node:fs/promises";
```

在其后加：
```js
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
```

### A1.2 插入中间件

**定位锚点**：
```js
// 静态前端
app.use(express.static(join(ROOT, "src")));
```

替换为：
```js
// 静态前端：文本资源先走内存压缩缓存（brotli / gzip），其余交给 express.static
const STATIC_DIR = join(ROOT, "src");
const STATIC_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};
// key = 绝对路径，value 里带 mtime/size，文件一改就自动失效
const staticCompressCache = new Map();

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    return next();
  }
  if (pathname.endsWith("/")) pathname += "index.html";
  const ext = extname(pathname).toLowerCase();
  const contentType = STATIC_TYPES[ext];
  if (!contentType) return next();

  const fullPath = resolve(STATIC_DIR, "." + pathname);
  if (!isInsideDirectory(STATIC_DIR, fullPath) || !existsSync(fullPath)) return next();
  let stat;
  try {
    stat = statSync(fullPath);
  } catch {
    return next();
  }
  if (!stat.isFile()) return next();

  let entry = staticCompressCache.get(fullPath);
  if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
    const raw = readFileSync(fullPath);
    entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      etag: '"' + stat.size.toString(16) + "-" + Math.round(stat.mtimeMs).toString(16) + '"',
      raw,
      br: brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 10 } }),
      gzip: gzipSync(raw, { level: 8 }),
    };
    staticCompressCache.set(fullPath, entry);
  }

  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("ETag", entry.etag);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Content-Type", contentType);
  if (req.headers["if-none-match"] === entry.etag) return res.status(304).end();

  const accept = String(req.headers["accept-encoding"] || "");
  let body = entry.raw;
  if (/\bbr\b/.test(accept)) {
    res.setHeader("Content-Encoding", "br");
    body = entry.br;
  } else if (/\bgzip\b/.test(accept)) {
    res.setHeader("Content-Encoding", "gzip");
    body = entry.gzip;
  }
  res.setHeader("Content-Length", body.length);
  if (req.method === "HEAD") return res.end();
  res.end(body);
});

app.use(express.static(STATIC_DIR));
```

> 说明：
> - `isInsideDirectory`、`extname`、`resolve`、`existsSync`、`statSync`、`readFileSync` 在该文件中都已存在/已 import，无需额外引入。
> - 该中间件只接管上表列出的扩展名，`/api/*`、`/callback/*` 等路径的 `extname` 为空会直接 `next()`，不受影响。
> - **不要改成 `npm i compression`**。

---

## A2. 启动时序：先路由，再取数

**问题**：`page-dashboard` 在 HTML 里默认可见，而 `showPage()` 要等 `await fetch("/api/config")` 返回后才执行。所以带 `#media` 刷新时必然先渲染仪表盘再切走。

### A2.1 所有页面容器默认隐藏

**文件**：`src/index.html`　**定位锚点**：`      <div id="page-dashboard">`

改为：
```html
      <div id="page-dashboard" class="hidden">
```

> 其余 4 个（`page-media` / `page-watch` / `page-telegram` / `page-upload`）**已经**有 `class="hidden"`，不用改。

### A2.2 首页 tab 的初始高亮交给脚本

**定位锚点**：`<a class="tab is-active js-nav-home" href="#">`

改为：
```html
      <a class="tab js-nav-home" href="#">
```
（只删 `is-active`，其余不动）

### A2.3 内联路由引导

**文件**：`src/index.html`　**定位锚点**：
```js
  <script>
    // 仅控制「更多」面板的开关，与 app.js 隔离
    (function () {
      const more = document.getElementById('tab-more');
```

在 `(function () {` 之后、`const more = ...` 之前插入：

```js
      // 首屏路由：在 module 脚本执行前同步按 hash 显示正确页面，避免先闪一下仪表盘。
      var PAGES = ['dashboard', 'media', 'watch', 'telegram', 'upload'];
      var rawHash = (location.hash || '').replace(/^#/, '');
      var startPage = PAGES.indexOf(rawHash) >= 0 ? rawHash : 'dashboard';
      var startEl = document.getElementById('page-' + startPage);
      if (startEl) startEl.classList.remove('hidden');
      var navMap = { dashboard: 'js-nav-home', media: 'js-nav-media', watch: 'js-nav-watch', upload: 'js-nav-upload' };
      var navEl = navMap[startPage] ? document.querySelector('.tab.' + navMap[startPage]) : null;
      if (navEl) navEl.classList.add('is-active');

```

> 这段是解析期同步执行的普通脚本，早于 `type="module"` 的 `app.js`，不会有闪烁。**保持 `var` 写法**，与该内联脚本现有风格一致。

### A2.4 拆出 `ensurePageData()`

**文件**：`src/app.js`　**定位锚点**：
```js
  if (id === "page-media" && !mediaState.loaded) loadMedia();
  if (id === "page-watch" && !watchState.loaded) loadWatchList();
  if (id === "page-telegram") loadTelegramConfig();
  if (id === "page-upload") loadAria2Config();
  const hash = id.replace("page-", "");
```

替换为：
```js
  ensurePageData(id);
  const hash = id.replace("page-", "");
```

然后在 `showPage()` 函数**之后**插入：

```js
// 页面首次进入时才拉数据；手动「刷新」按钮走各自的 force 路径。
let telegramConfigLoaded = false;
let aria2ConfigLoaded = false;

function ensurePageData(id) {
  if (id === "page-media" && !mediaState.loaded) loadMedia();
  if (id === "page-watch" && !watchState.loaded) loadWatchList();
  if (id === "page-telegram" && !telegramConfigLoaded) loadTelegramConfig();
  if (id === "page-upload" && !aria2ConfigLoaded) loadAria2Config();
}
```

### A2.5 给两个 config 加载函数补 loaded 标记

**定位锚点**：`async function loadTelegramConfig() {`

在该函数体内、成功渲染之后（`renderTelegramConfig(...)` 那一行之后）加：
```js
    telegramConfigLoaded = true;
```

**定位锚点**：`async function loadAria2Config() {`

在 `renderAria2Config(data);` 之后加：
```js
    aria2ConfigLoaded = true;
```

> 「刷新状态」「刷新任务」按钮仍然直接调用这两个函数，**不受 loaded 标记影响**（标记只在 `ensurePageData` 里判断），无需改按钮逻辑。

### A2.6 改写 `init()`

**文件**：`src/app.js`　**定位锚点**：
```js
// ---------- 启动 ----------
(async function init() {
```

把整个 `init()` 自执行函数替换为：

```js
// ---------- 启动 ----------
(async function init() {
  // 本地状态先就位，不依赖任何网络请求
  restoreUploadQueue();
  renderQueue();
  window.addEventListener("pagehide", () => {
    clearTimeout(queuePersistTimer);
    persistUploadQueue();
  });

  try {
    const cfg = await (await fetch("/api/config")).json();
    baseUrl = cfg.baseUrl || "";
  } catch (e) {
    setStatus("读取配置失败：" + e.message, "bad");
    return;
  }
  if (!baseUrl) { setStatus("未配置 baseUrl，请编辑 server/config.json", "bad"); return; }

  refreshStatus();
  // 页面容器已由 index.html 的内联脚本按 hash 显示，这里只补数据加载
  ensurePageData(pageIdFromHash());

  // 断点续传不和首屏抢带宽
  const resume = () => resumeRestoredQueue();
  if (typeof requestIdleCallback === "function") requestIdleCallback(resume, { timeout: 2000 });
  else setTimeout(resume, 800);
})();
```

### A2.7 `refreshStatus` 并行化

**问题**：`/api/sign/check` 成功后才串行调 `fetchUserData()`，两个都打 `emos.best`，白白多一个 RTT。

**文件**：`src/app.js`　**定位锚点**：
```js
  try {
    const { ok, status, data } = await emosApi("/api/sign/check");
    if (ok && data && data.is_sign) {
```

把从 `try {` 到函数结尾的整段替换为：

```js
  try {
    // 两个请求都打 emos.best，并行发省一个 RTT；任一失败不影响另一个
    const [signResult] = await Promise.allSettled([emosApi("/api/sign/check"), fetchUserData()]);
    if (signResult.status === "rejected") {
      setStatus("查询失败：" + (signResult.reason?.message || "网络错误"), "bad");
      return;
    }
    const { ok, status, data } = signResult.value;
    if (ok && data && data.is_sign) {
      setStatus("已登录 ✓", "ok");
      userInfoEl.classList.remove("hidden");
      updateLoginUI(true);
      userInfoEl.innerHTML = `<div><i class="fas fa-id-card" style="color:var(--brand)"></i> 用户ID：<b>${data.user_id || "-"}</b></div>`;
      if (!lastUser) setDisplayName(data.user_id || "已登录");
    } else {
      setStatus(status === 403 ? "token 无效或被 Cloudflare 拦截" : "未登录 (" + status + ")", "bad");
      userInfoEl.classList.add("hidden");
      updateLoginUI(false);
      setDisplayName("");
    }
  } catch (e) {
    setStatus("查询失败：" + e.message, "bad");
  }
}
```

> 注意：这段已经合并了 E4 的 `--key-color` → `var(--brand)` 修复。
> `fetchUserData()` 内部已有 `if (ok && ...)` 守卫，失败时静默返回，无需额外处理。

---

## A3. 消除上传时的全表重建

**问题**：`renderQueue()` 会清空并重建整个 `<tbody>`，同时还调用 `renderDownloadFileList()`（又一次全量 innerHTML）。而它被挂在了上传的 `onProgress` 上 —— 分片上传的 XHR progress 事件配合并发，等于每秒几十上百次全表重建。

### A3.1 新增增量更新函数

**文件**：`src/app.js`　在 `renderQueue()` 函数**之前**插入：

```js
// 进度是高频事件（分片上传每秒可触发上百次），只改进度条本身，不重建表格。
function updateQueueItemProgress(item) {
  const row = document.querySelector('#upload-queue-body tr[data-id="' + item.id + '"]');
  const bar = row?.querySelector(".queue-progress__bar");
  const text = row?.querySelector(".queue-progress__text");
  // 行还没渲染出来（比如刚从 queued 变 uploading），退回到合并后的整表渲染
  if (!bar || !text) return scheduleQueueRender();
  bar.style.width = item.progress + "%";
  text.textContent = item.progress + "%";
}

// 同一帧内的多次 renderQueue 合并成一次
let queueRenderPending = false;
function scheduleQueueRender() {
  if (queueRenderPending) return;
  queueRenderPending = true;
  requestAnimationFrame(() => {
    queueRenderPending = false;
    renderQueue();
  });
}
```

### A3.2 `renderQueue` 末尾：按签名决定是否重绘下载列表

**定位锚点**：
```js
  renderDownloadFileList();
  scheduleQueuePersist();
}
```

替换为：
```js
  // 下载目录列表只在「哪些文件在队列里 / 状态变了」时才需要重绘，进度变化不影响它
  const managedSignature = uploadItems.map((entry) => (entry.managedPath || "") + ":" + entry.status).join("|");
  if (managedSignature !== lastManagedSignature) {
    lastManagedSignature = managedSignature;
    renderDownloadFileList();
  }
  scheduleQueuePersist();
}
```

并在 `queueRenderPending` 声明旁边补一个模块级变量：
```js
let lastManagedSignature = "";
```

### A3.3 替换两处高频调用

**定位锚点 1**（在 `uploadSingleItem()` 内）：
```js
        onProgress: (progress) => {
          item.progress = progress;
          renderQueue();
        },
```

改为：
```js
        onProgress: (progress) => {
          item.progress = progress;
          updateQueueItemProgress(item);
        },
```

**定位锚点 2**（在 `waitForManagedUpload()` 内）：
```js
        item.progress = Math.max(0, Math.min(100, Number(job.progress || 0)));
        renderQueue();
```

改为：
```js
        item.progress = Math.max(0, Math.min(100, Number(job.progress || 0)));
        updateQueueItemProgress(item);
```

> **不要**改动 `uploadSingleItem()` 里状态变化处的 `renderQueue()`（`item.status = "uploading"` / `"success"` / `"failed"` 之后那几处）——状态变了必须整行重绘。

---

## A4. aria2 队列的行级 diff + 停止滚动劫持

**问题**：`renderQuarkDownloadQueue()` 每秒全量 innerHTML 重建，并且无条件执行 `active.scrollIntoView()` —— 这会劫持页面滚动、打断 hover 和选中态。

**文件**：`src/app.js`　**定位锚点**：`function renderQuarkDownloadQueue(queue) {`

把整个函数替换为：

```js
function buildQuarkDownloadRow(item, status, labels) {
  const detail = item.error || "";
  const retry = status === "failed" ? '<button class="btn btn--mini" type="button" data-download-action="retry" data-download-id="' + escapeHtml(item.id) + '"><i class="fas fa-rotate-right"></i> 重试</button>' : "";
  const remove = '<button class="btn btn--mini" type="button" data-download-action="remove" data-download-id="' + escapeHtml(item.id) + '"><i class="fas fa-trash-can"></i> 删除</button>';
  return [
    '<div class="quark-download-item is-', status, '" data-download-row="', escapeHtml(item.id), '">',
    '<span class="quark-download-item__order">', escapeHtml(item.order || "-"), '</span>',
    '<span class="quark-download-item__file" title="', escapeHtml(item.url || ""), '"><strong>', escapeHtml(item.name || "未命名"), '</strong>', detail ? '<small>' + escapeHtml(detail) + '</small>' : '', '</span>',
    '<span class="quark-download-item__progress">', escapeHtml(item.progress || 0), '%</span>',
    '<span class="quark-download-item__status">', labels[status], '</span>',
    '<span class="quark-download-item__actions">', retry, remove, '</span>',
    '</div>',
  ].join("");
}

function renderQuarkDownloadQueue(queue) {
  const box = $("quark-download-queue");
  const items = Array.isArray(queue) ? queue : [];
  if (!items.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    quarkState.renderedRows = new Map();
    return;
  }
  const labels = { queued: "等待", downloading: "下载中", success: "完成", failed: "失败" };
  const statusOf = (item) => (Object.prototype.hasOwnProperty.call(labels, item.status) ? item.status : "queued");
  const signatures = new Map();
  items.forEach((item) => {
    signatures.set(String(item.id), [statusOf(item), item.progress || 0, item.name || "", item.error || "", item.order || ""].join(""));
  });

  const prev = quarkState.renderedRows instanceof Map ? quarkState.renderedRows : new Map();
  const sameSet = prev.size === signatures.size && Array.from(signatures.keys()).every((id) => prev.has(id));
  if (!sameSet) {
    // 队列增删：整体重建
    const rows = items.map((item) => buildQuarkDownloadRow(item, statusOf(item), labels)).join("");
    box.innerHTML = '<div class="quark-download-queue__title"><strong>aria2 串行下载队列</strong><span>' + items.length + ' 项</span></div>' + rows;
  } else {
    // 队列不变：只替换签名变化的那几行，保住滚动位置和 hover 态
    items.forEach((item) => {
      const id = String(item.id);
      if (prev.get(id) === signatures.get(id)) return;
      const row = box.querySelector('[data-download-row="' + id + '"]');
      if (row) row.outerHTML = buildQuarkDownloadRow(item, statusOf(item), labels);
    });
  }
  quarkState.renderedRows = signatures;
  box.classList.remove("hidden");

  // 只在「有新文件开始下载」的那一刻滚动一次，不要每秒都抢滚动条
  const active = items.find((item) => statusOf(item) === "downloading");
  const activeId = active ? String(active.id) : "";
  if (activeId && activeId !== quarkState.lastScrolledId) {
    quarkState.lastScrolledId = activeId;
    box.querySelector('[data-download-row="' + activeId + '"]')?.scrollIntoView({ block: "nearest" });
  }
  if (!activeId) quarkState.lastScrolledId = "";
}
```

并在 `quarkState` 初始化对象里补两个字段。**定位锚点**：
```js
let quarkState = {
  files: [],
```
在 `files: [],` 后加：
```js
  renderedRows: new Map(),
  lastScrolledId: "",
```

---

## A5. 后台标签页降频

**文件**：`src/app.js`　**定位锚点**：
```js
function beginAria2TaskPolling() {
  clearInterval(quarkState.taskTimer);
  quarkState.taskTimer = setInterval(loadQuarkTaskStatus, 1000);
}
```

替换为：
```js
function beginAria2TaskPolling() {
  clearInterval(quarkState.taskTimer);
  const interval = document.hidden ? 5000 : 1000;
  quarkState.taskInterval = interval;
  quarkState.taskTimer = setInterval(loadQuarkTaskStatus, interval);
}

// 切到后台时降频，切回来立刻拉一次
document.addEventListener("visibilitychange", () => {
  if (!quarkState.taskTimer) return;
  const wanted = document.hidden ? 5000 : 1000;
  if (wanted === quarkState.taskInterval) return;
  beginAria2TaskPolling();
  if (!document.hidden) loadQuarkTaskStatus();
});
```

---

## A6. 图片懒加载与显式尺寸

**问题**：6 处 `<img>` 都没有 `loading="lazy"`、`decoding="async"` 和尺寸。媒体页一次渲染 20 行海报 = 20 个并发外链请求，且没有尺寸会造成布局抖动。

**文件**：`src/app.js`　按下表逐处修改（尺寸取自 `src/styles.css` 中已有的规则）：

| 参考行号 | 定位锚点（片段） | 补充属性 |
| --- | --- | --- |
| ~569 | `<img src="${escapeHtml(poster)}" alt="">` 在 `media-title-cell` 内 | `width="42" height="62"` |
| ~698 | `<img class="detail-poster" src=` | `width="100" height="160"` |
| ~1363 | `renderWatchCard` 内的 `<img src=` | `width="320" height="205"` |
| ~1476 | `renderWatchDetail` 内的 `<img src=` | `width="360" height="240"` |
| ~1506 | `renderWatchVideoList` 内的 `<img src=` | `width="48" height="70"` |
| ~2778 | `renderModalVideoList` 内的 `<img src=` | `width="68" height="100"` |

**每一处**都统一加上这三样：`loading="lazy" decoding="async"` + 上表的 `width`/`height`。

示例（第一处）：
```js
        ${poster ? `<img src="${escapeHtml(poster)}" alt="" width="42" height="62" loading="lazy" decoding="async">` : '<span class="media-poster-fallback"><i class="fas fa-film"></i></span>'}
```

> 这些 `<img>` 在 CSS 里都已有固定的 `width`/`height` 规则，HTML 属性只作为加载前的占位尺寸，不会改变最终渲染尺寸。

### ✅ A 组验证

```bash
node --check src/app.js
node --check server/index.mjs
```

启动服务后验证压缩（**这是 A 组最关键的验证**）：
```bash
npm start &
sleep 2
echo "--- 未压缩 ---"
curl -s -o /dev/null -w "%{size_download}\n" http://127.0.0.1:3000/app.js
echo "--- brotli ---"
curl -s -o /dev/null -w "%{size_download}\n" -H "Accept-Encoding: br" http://127.0.0.1:3000/app.js
echo "--- 响应头 ---"
curl -sI -H "Accept-Encoding: br" http://127.0.0.1:3000/styles.css | grep -i "content-encoding\|vary\|etag"
```

预期：brotli 后的体积应在原体积的 **1/4 以下**（app.js 约 132KB → 约 28KB）；响应头须含 `Content-Encoding: br` 和 `Vary: Accept-Encoding`。

---

# B 组：内联 SVG sprite 替换 Font Awesome

## B0. 背景

`src/index.html` 从 cdnjs 加载 Font Awesome 全量 CSS（约 108KB，**渲染阻塞**），并连带拉取 `fa-solid-900.woff2` + `fa-brands-400.woff2`（约 270KB）。而项目实际只用到 **44 个图标**。

**替换为内联 SVG symbol sprite**：约 10–15KB（压缩后 3–4KB），零额外请求，`currentColor` 继承可靠。

> ⚠️ **绝对不要手写或猜测 SVG 的 `path d` 数据**。必须由脚本从官方源抓取。如果执行环境无法访问网络，**停下来报告**，不要编造路径数据（会渲染成一堆乱图形）。

## B1. 新建生成脚本

**新建文件**：`scripts/build-icons.mjs`

```js
// 从 Font Awesome Free 官方 SVG 生成内联 sprite。
// 用法：node scripts/build-icons.mjs
// 图标版权：Font Awesome Free 6.x，图标部分为 CC BY 4.0（https://fontawesome.com/license/free）
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = join(__dirname, "..", "src", "icons-sprite.html");
const VERSION = "6.5.1";
const BASE = `https://cdnjs.cloudflare.com/ajax/libs/font-awesome/${VERSION}/svgs`;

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
```

**运行**：
```bash
node scripts/build-icons.mjs
```
必须输出 `已生成 44 个图标`。若失败，停下来报告。

**在 `package.json` 的 scripts 里加**（E8 已把 `gen` 删掉，这里补 `icons`）：
```json
  "scripts": {
    "start": "node server/index.mjs",
    "icons": "node scripts/build-icons.mjs"
  },
```

## B2. 内联进 HTML

把 `src/icons-sprite.html` 的**全部内容**，粘贴到 `src/index.html` 中 `<body>` 标签之后、`<div class="app">` 之前。

**定位锚点**：
```html
<body>
  <div class="app">
```

改为：
```html
<body>
  <!-- 图标 sprite（由 scripts/build-icons.mjs 生成，更新后需同步替换此处） -->
  <svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">
  ... 此处粘贴 icons-sprite.html 中 <svg> 内的全部 <symbol> ...
  </svg>

  <div class="app">
```

## B3. 删掉 CDN 引用

**定位锚点**：
```html
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
```
整行删除。

## B4. 全量替换图标写法

把**所有** `<i class="fas fa-XXX"></i>` 和 `<i class="fab fa-XXX"></i>` 替换为：
```html
<svg class="ico" aria-hidden="true"><use href="#i-XXX"/></svg>
```

- 涉及 `src/index.html` 和 `src/app.js` **两个文件**。
- 图标名与 `fa-` 后面的部分一一对应（`fa-house` → `#i-house`，`fab fa-telegram` → `#i-telegram`）。
- 注意 `src/app.js` 里有大量写在模板字符串中的图标，同样要替换。

## B5. 三处动态拼接的图标要单独处理

这三处不能简单替换类名：

**处 1** —— `renderWatchCard()` 内，**定位锚点**：
```js
        <i class="fas fa-${item.is_subscribe ? "check" : "plus"}"></i>
```
改为：
```js
        <svg class="ico" aria-hidden="true"><use href="#i-${item.is_subscribe ? "check" : "plus"}"/></svg>
```

**处 2** —— **定位锚点**：
```js
        <i class="fas fa-chevron-${open ? "up" : "down"}"></i>
```
改为：
```js
        <svg class="ico" aria-hidden="true"><use href="#i-chevron-${open ? "up" : "down"}"/></svg>
```

**处 3** —— **定位锚点**：
```js
      icon.className = list.classList.contains("hidden") ? "fas fa-chevron-down" : "fas fa-chevron-up";
```
这里是在改已有元素的 class。改为改 `<use>` 的 href：
```js
      icon.querySelector("use")?.setAttribute("href", list.classList.contains("hidden") ? "#i-chevron-down" : "#i-chevron-up");
```
> 注意：`icon` 变量的取值处（上下文里的 `querySelector`）原本选的是 `<i>` 元素，替换后要确保它选到的是 `<svg class="ico">`。请检查该变量的赋值语句并相应调整选择器。

## B6. 补 `.ico` 基础样式

**文件**：`src/styles.css`　在 `/* ---------- 通用 ---------- */` 段落中，`.hidden` 规则旁边加：

```css
.ico {
  width: 1em;
  height: 1em;
  fill: currentColor;
  flex-shrink: 0;
  vertical-align: -0.125em;
}
```

## B7. 把原先作用于 `<i>` 的规则改到 `.ico`

样式表里有若干 `... i { font-size: Npx; color: X }` 形式的规则，需要改成作用于 `.ico`。**逐条搜索处理**，已知的有：

| 定位锚点 | 处理 |
| --- | --- |
| `.card__title i { color: var(--brand); font-size: 13px; }` | 选择器改 `.card__title .ico`，`font-size` 保留（配合 `1em` 生效） |
| `.tab i { font-size: 17px; }` | 改 `.tab .ico` |
| `.sheet__item i { font-size: 18px; color: var(--brand); }` | 改 `.sheet__item .ico` |
| `.data-label i { color: var(--brand); font-size: 11px; }` | 改 `.data-label .ico` |
| `.watch-search i { color: #7a7d84; }` | 改 `.watch-search .ico` |
| `.watch-author i { ... }` | 改 `.watch-author .ico`（这条设了 `width/height/border-radius/background`，是个圆形底，保留原有属性） |
| `.bulk-dropzone__center > i { font-size: 34px; color: #64748b; margin-bottom: 8px; }` | 改 `.bulk-dropzone__center > .ico` |
| `.detail-upload-picker > i { color: #64748b; font-size: 28px; }` | 改 `.detail-upload-picker > .ico` |

> 用下面的命令找出所有还没处理的：
> ```bash
> grep -nE "^\s*[^{]*\bi\s*\{|\si\s*,|\si\s+\{" src/styles.css
> ```
> 逐条人工判断（注意别误伤 `.quark-file-row em` 之类）。

### ✅ B 组验证

```bash
node --check src/app.js
node scripts/build-icons.mjs

# sprite 里的 symbol 数量
grep -c '<symbol' src/icons-sprite.html          # 应为 44

# 不应再有任何 FA 类名残留
grep -rn 'class="fa[sb] ' src/ && echo "!!! 仍有残留" || echo "FA 类名已清空"

# 不应再有 cdnjs 引用
grep -n 'cdnjs' src/index.html && echo "!!! CDN 未删除" || echo "CDN 引用已删除"

# 所有引用的图标 id 都应存在于 sprite 中
grep -ohE 'href="#i-[a-z-]+"' src/index.html src/app.js | sort -u
```
最后一条列出的每个 id，都要能在 `src/icons-sprite.html` 里找到对应 `<symbol id="...">`。

---

# C 组：布局结构

## C1. 统一容器 + 分页限宽

**问题**：仪表盘限宽 620px，切到其他页面时 ≥960px 撑到 1640px，切换有明显跳动；640–959px 平板区间宽页面被压在 620px 内，表格被迫横向滚动。

### C1.1 改 `:root` 的宽度变量

**文件**：`src/styles.css`　**定位锚点**：`  --max: 620px;`

改为：
```css
  --shell-max: 1280px;
```

### C1.2 改 `.app`

**定位锚点**：
```css
.app {
  max-width: var(--max);
```
改为：
```css
.app {
  max-width: var(--shell-max);
```

### C1.3 其余 `var(--max)` 的引用

`--max` 还在 `.tabbar` 和 `.sheet` 里被引用（移动端的居中限宽）。这两处**保留移动端语义**，改为固定值：

**定位锚点**（`.tabbar` 内）：`  max-width: var(--max);` → 改为 `  max-width: 620px;`
**定位锚点**（`.sheet` 内）：`  max-width: var(--max);` → 改为 `  max-width: 620px;`

### C1.4 桌面侧边导航块

**定位锚点**：
```css
  .app {
    max-width: calc(var(--max) + var(--side-nav-w));
    padding-left: var(--side-nav-w);
    padding-bottom: 0;
  }
```
改为：
```css
  .app {
    max-width: calc(var(--shell-max) + var(--side-nav-w));
    padding-left: var(--side-nav-w);
    padding-bottom: 0;
  }
```

### C1.5 删除 `.app--wide`

**定位锚点**：
```css
  .app.app--wide,
  .app:has(#page-upload:not(.hidden)) {
    max-width: calc(1640px + var(--side-nav-w));
  }
```
**整段删除**。

同时删掉 JS 里的切换。**文件**：`src/app.js`　**定位锚点**：
```js
  document.querySelector(".app")?.classList.toggle("app--wide", id === "page-upload" || id === "page-media" || id === "page-watch" || id === "page-telegram");
```
**整行删除**。

### C1.6 各页面自己限宽

**文件**：`src/styles.css`　追加到文件末尾：

```css
/* ---------- 分页限宽：容器统一，内容各自收窄 ---------- */
#page-dashboard {
  max-width: 760px;
  margin-inline: auto;
}
```
> `#page-telegram` 已由既有的 `.telegram-panel { max-width: 840px }` 限宽，无需处理。
> 媒体 / 上传 / 片单页占满容器，无需规则。

---

## C2. 断点归一

**问题**：现有断点是 `min-640` / `min-960` / `max-1280` / `max-820` 混用。`max-820` 那一段（约 177 行）实际是在把桌面布局往回掰，与 min-width 规则互相覆盖。

**改法**：改成移动优先的单向阶梯。

### C2.1 侧边导航断点下调

**定位锚点**：`@media (min-width: 960px) {`
改为：
```css
@media (min-width: 900px) {
```
> 让平板早一点拿到宽布局。

### C2.2 删除 max-width: 1280px 块

**定位锚点**：
```css
@media (max-width: 1280px) {
  .watch-grid {
    grid-template-columns: repeat(3, minmax(220px, 1fr));
  }
}
```
**整段删除**（由 C3 的自适应网格取代）。

### C2.3 `max-width: 820px` 块改为 `899px`

**定位锚点**：`@media (max-width: 820px) {`
改为：
```css
@media (max-width: 899px) {
```

> **说明**：完整的「移动优先重写」需要把这 177 行逐条搬进基础层，改动量大且容易出错。这里采取更稳的做法：**把上界对齐到侧边导航断点（900px）**，消除 820–959px 这段「既不是移动端也拿不到桌面布局」的真空区。这已经解决了平板区间的实际问题。
> 如果时间充裕可以再做彻底的移动优先重写，但**不是本次必须项**。

---

## C3. 网格自适应

**文件**：`src/styles.css`

### C3.1 片单网格

**定位锚点**：
```css
.watch-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(220px, 1fr));
  gap: 26px;
}
```
改为：
```css
.watch-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 26px;
}
```

> `@media (max-width: 899px)` 块里还有一条 `.watch-grid { grid-template-columns: 1fr; gap: 18px; }`，**保留**（窄屏强制单列比 auto-fill 更可控）。

### C3.2 仪表盘数据网格

**定位锚点**：
```css
.data-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
```
改为：
```css
.data-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
}
```

### C3.3 媒体表最小宽度

**定位锚点**：
```css
.media-table {
  width: 100%;
  min-width: 860px;
  border-collapse: collapse;
}
```
改为：
```css
.media-table {
  width: 100%;
  min-width: 720px;
  border-collapse: collapse;
}
```

并追加到文件末尾（窄屏隐藏「编号」列，减少横向滚动）：
```css
@media (max-width: 639px) {
  .media-table th:nth-child(3),
  .media-table td:nth-child(3) {
    display: none;
  }
  .media-table {
    min-width: 560px;
  }
}
```

> ⚠️ 隐藏第 3 列后，`renderMediaRows()` 里 `colspan="5"` 的占位行仍然写 5 是正确的（`colspan` 不受 `display:none` 影响），**不要改**。

---

## C4. 页面切换过渡

**文件**：`src/styles.css`　追加到文件末尾：

```css
/* 页面切换轻微淡入，掩盖 class 切换的生硬感 */
.content > div[id^="page-"]:not(.hidden) {
  animation: page-in .16s ease;
}
@keyframes page-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}
```

> 样式表里已有 `@media (prefers-reduced-motion: reduce)` 全局兜底（把所有 `animation-duration` 压到 `.01ms`），**无需额外处理**。

### ✅ C 组验证

```bash
node --check src/app.js
grep -n "app--wide" src/styles.css src/app.js && echo "!!! 未清理干净" || echo "app--wide 已删除"
grep -n "var(--max)" src/styles.css && echo "!!! 仍有引用" || echo "--max 已全部替换"
```

---

# D 组：视觉统一（slate 工作台）

## D0. 背景

同一份样式表里并存三套设计语言：

| 页面 | 特征 |
| --- | --- |
| 仪表盘 | 柔和蓝 `#3b82f6` + `--ink #18181b` + 16px 圆角 |
| 媒体 / 上传 / Telegram | slate 灰 + 近黑 `#111827` 药丸 + 12px 圆角 |
| 片单 | Google 灰 `#202124` + 橙色 `#ff8a00` + 22px 圆角 + 浮空阴影 |

**统一方向**：以 slate 为基底（4 个页面里 3 个已在用），品牌蓝保留为唯一强调色。

## D1. 改写 `:root`

**文件**：`src/styles.css`　**定位锚点**：文件开头的 `:root {` 到对应的 `}`

把整个 `:root` 块替换为：

```css
:root {
  /* ---- 文字 ---- */
  --ink: #0f172a;
  --ink-2: #334155;
  --muted: #64748b;
  --muted-2: #94a3b8;

  /* ---- 线与面 ---- */
  --line: #e2e8f0;
  --line-soft: #eef2f7;
  --paper: #f1f5f9;
  --surface: #ffffff;
  --surface-2: #f8fafc;

  /* ---- 强调 ---- */
  --brand: #3b82f6;
  --brand-ink: #2563eb;
  --brand-soft: rgba(59, 130, 246, 0.10);
  --brand-line: #bfdbfe;
  --solid: #111827;
  --solid-ink: #020617;
  --carrot: #d97706;

  /* ---- 语义 ---- */
  --ok: #15a05a;
  --ok-soft: rgba(21, 160, 90, 0.12);
  --warn: #c2410c;
  --warn-soft: #fff7ed;
  --bad: #dc2626;
  --bad-soft: rgba(220, 38, 38, 0.10);

  /* ---- 代码块 ---- */
  --code-bg: #1c1d22;
  --code-fg: #d4d7de;

  /* ---- 形状 ---- */
  --radius-lg: 16px;
  --radius: 12px;
  --radius-sm: 10px;
  --radius-xs: 8px;
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
  --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 20px rgba(15, 23, 42, 0.05);
  --shadow-lg: 0 16px 42px rgba(15, 23, 42, 0.12);

  /* ---- 尺寸 ---- */
  --tab-h: 64px;
  --side-nav-w: 86px;
  --shell-max: 1280px;
}
```

> ⚠️ 原 `:root` 里的 `--radius: 16px` 现在变成了 `--radius: 12px`，`--radius-lg` 才是 16px。样式表里已有的 `var(--radius)` 引用（`.card` 等）会因此从 16px 变成 12px —— **这是预期内的统一**，不要回改。

## D2. 全表色值收敛

对 `src/styles.css` 做全局替换，把散落的约 55 个色值收敛到 token。

**按下表逐条执行全局替换**（区分大小写无所谓，项目里都是小写）：

| 原值 | 替换为 |
| --- | --- |
| `#dfe7f1` `#dbe4ef` `#e8e8ec` `#e5ebf3` `#e7edf5` `#e5eaf1` `#dbe6f4` `#dcdce0` `#ebebef` | `var(--line)` |
| `#eef2f7` `#f1f1f4` `#e9eaed` `#f0f1f3` `#f3f3f4` `#eeeeef` | `var(--line-soft)` |
| `#f8fafc` `#f1f5f9` `#fdfefe` `#f8fbff` `#f8f8f9` `#f5f5f7` | `var(--surface-2)` |
| `#0f172a` `#18181b` `#202124` `#172033` | `var(--ink)` |
| `#334155` `#475569` `#52657f` | `var(--ink-2)` |
| `#64748b` `#73737d` `#85858d` `#8f9098` `#7a7d84` `#8a8a93` | `var(--muted)` |
| `#94a3b8` `#b0b1b8` | `var(--muted-2)` |
| `#111827` | `var(--solid)` |
| `#020617` | `var(--solid-ink)` |
| `#dbeafe` `#eff6ff` | `var(--brand-soft)` |
| `#bfdbfe` | `var(--brand-line)` |
| `#1d4ed8` `#1e3a8a` | `var(--brand-ink)` |
| `#22c55e` | `var(--ok)` |
| `#dcfce7` | `var(--ok-soft)` |
| `#fff7ed` | `var(--warn-soft)` |
| `#c2410c` | `var(--warn)` |
| `#ff8a00` | `var(--carrot)` |

**注意事项**：

1. **`:root` 块本身不要参与替换**（否则变量定义会自我引用）。先替换 `:root` 之后的全部内容。
2. `#fff` / `#ffffff` **保留不动**（纯白是语义明确的，无需 token）。
3. `.watch-card__cover` 的 `linear-gradient(115deg, var(--accent), ...)` 和 `getWatchAccent()` 的 10 色随机盘 **保留** —— 那是无封面时的占位美化，不属于风格冲突。
4. `--code-bg` / `--code-fg` 保留原值。

## D3. 字重收敛

样式表里用了 `500 / 600 / 650 / 700 / 750 / 800 / 850` 七档，其中 `650` `750` `850` **不是标准档位**（system-ui 下会触发合成加粗或直接舍入）。

**全局替换**：

| 原值 | 替换为 |
| --- | --- |
| `font-weight: 650;` | `font-weight: 600;` |
| `font-weight: 750;` | `font-weight: 600;` |
| `font-weight: 800;` | `font-weight: 700;` |
| `font-weight: 850;` | `font-weight: 700;` |

> 收敛后只剩 `500`（正文）/ `600`（次强调、表头、chip）/ `700`（标题）三档。

## D4. 圆角收敛

**全局替换**（只替换 `border-radius` 属性值，不要误伤其它属性里的数值）：

| 原值 | 替换为 |
| --- | --- |
| `border-radius: 22px` | `border-radius: var(--radius-lg)` |
| `border-radius: 20px` | `border-radius: var(--radius-lg)` |
| `border-radius: 18px` | `border-radius: var(--radius-lg)` |
| `border-radius: 16px` | `border-radius: var(--radius-lg)` |
| `border-radius: 14px` | `border-radius: var(--radius)` |
| `border-radius: 12px` | `border-radius: var(--radius)` |
| `border-radius: 10px` | `border-radius: var(--radius-sm)` |
| `border-radius: 9px` | `border-radius: var(--radius-sm)` |
| `border-radius: 8px` | `border-radius: var(--radius-xs)` |
| `border-radius: 7px` | `border-radius: var(--radius-xs)` |
| `border-radius: 5px` | `border-radius: var(--radius-xs)` |
| `border-radius: 4px` | `border-radius: var(--radius-xs)` |

**例外，保持原样不要动**：
- `border-radius: 999px`（药丸）
- `border-radius: 50%`（圆形头像）
- `border-radius: inherit`
- `border-radius: 0 0 3px 3px` / `0 3px 3px 0`（tab 指示条）
- `border-radius: 20px 20px 0 0`（上拉面板顶部，改为 `var(--radius-lg) var(--radius-lg) 0 0`）

## D5. 阴影收敛

| 原值 | 替换为 |
| --- | --- |
| `0 18px 40px rgba(24, 24, 27, 0.07)` | `var(--shadow-lg)` |
| `0 10px 28px rgba(24, 24, 27, 0.05)` | `var(--shadow)` |
| `0 16px 42px rgba(24, 24, 27, 0.14)` | `var(--shadow-lg)` |
| `0 24px 80px rgba(15, 23, 42, 0.22)` | `var(--shadow-lg)` |
| `0 10px 24px rgba(24, 24, 27, 0.08)` | `var(--shadow)` |
| `0 -8px 32px rgba(24, 24, 27, 0.12)` | `var(--shadow-lg)` |

## D6. 片单页向 slate 靠拢

片单页是视觉差异最大的一页，除了色值收敛还要处理两处结构性差异。

### D6.1 去掉三个控件的浮空阴影

`.watch-segments` / `.watch-search` / `.watch-actions` 各挂了一层 `0 10px 28px` 的阴影，和其他页扁平的 `.media-toolbar` 完全不是一个语言。

这三条规则里的 `box-shadow: var(--shadow);`（D5 替换后的结果）**整行删除**，让它们只保留 `border: 1px solid var(--line)` + `background: var(--surface)`。

### D6.2 标题层级对齐

**定位锚点**：
```css
.watch-hero h1 {
  margin: 0;
  font-size: 38px;
  line-height: 1.1;
  font-weight: 700;
  color: var(--ink);
}
```
（`font-weight` 和 `color` 已被 D2/D3 替换过）

改为：
```css
.watch-hero h1 {
  margin: 0;
  font-size: 26px;
  line-height: 1.2;
  font-weight: 700;
  color: var(--ink);
}
```

> 与 `.media-hero__title`（26px / 700）和 `.hello__title`（26px / 700）对齐。
> `@media (max-width: 899px)` 块里还有一条 `.watch-hero h1 { font-size: 30px; }`，**改为 `24px`**。

## D7. 骨架屏统一

片单页已有一套 shimmer 骨架（`.watch-card--loading` + `@keyframes watch-shimmer`），但只有它在用。抽成通用工具类后复用到媒体页和仪表盘。

### D7.1 新增通用类

**文件**：`src/styles.css`　追加到文件末尾：

```css
/* ---------- 通用骨架屏 ---------- */
.skel {
  background: linear-gradient(90deg, var(--line-soft), var(--surface-2), var(--line-soft));
  background-size: 200% 100%;
  animation: shimmer 1.2s infinite linear;
  border-radius: var(--radius-xs);
  color: transparent !important;
}
@keyframes shimmer {
  to { background-position: -200% 0; }
}
.skel-row td { padding: 14px; }
.skel-line {
  display: block;
  height: 14px;
  border-radius: 999px;
}
```

### D7.2 片单页改用通用类

**定位锚点**：
```css
.watch-card--loading .watch-card__cover,
.watch-card--loading .watch-card__body span,
.watch-card--loading .watch-card__body p {
  background: linear-gradient(90deg, var(--line-soft), var(--surface-2), var(--line-soft));
  background-size: 200% 100%;
  animation: watch-shimmer 1.2s infinite linear;
}
```
改为：
```css
.watch-card--loading .watch-card__cover,
.watch-card--loading .watch-card__body span,
.watch-card--loading .watch-card__body p {
  background: linear-gradient(90deg, var(--line-soft), var(--surface-2), var(--line-soft));
  background-size: 200% 100%;
  animation: shimmer 1.2s infinite linear;
}
```
并删除现在已无引用的 `@keyframes watch-shimmer { ... }` 块。

### D7.3 媒体页加载骨架

**文件**：`src/app.js`　**定位锚点**（在 `loadMedia()` 内）：
```js
  $("media-results-body").innerHTML = `<tr class="queue-empty-row"><td colspan="5">加载中...</td></tr>`;
```

改为：
```js
  // 骨架行占住表格高度，避免加载完成时的塌陷再撑开
  $("media-results-body").innerHTML = Array.from({ length: 8 }, () =>
    `<tr class="skel-row">${Array.from({ length: 5 }, () => '<td><span class="skel skel-line"></span></td>').join("")}</tr>`
  ).join("");
```

### ✅ D 组验证

```bash
# 色值应从 55 收敛到 15 以内，且剩下的应只出现在 :root 内
grep -oE '#[0-9a-fA-F]{6}' src/styles.css | sort -u | wc -l

# 非标准字重应已清零
grep -nE 'font-weight: (650|750|800|850)' src/styles.css && echo "!!! 仍有残留" || echo "字重已收敛"

node --check src/app.js
```

---

# F. 最终验证

## F1. 语法检查

```bash
node --check src/app.js
node --check server/index.mjs
node --check scripts/build-icons.mjs
```

## F2. 静态检查清单

```bash
grep -n "cdnjs" src/index.html || echo "✓ CDN 已删除"
grep -rn 'class="fa[sb] ' src/ || echo "✓ FA 类名已清空"
grep -n "????" src/index.html src/styles.css || echo "✓ 乱码已清理"
grep -n "app--wide\|var(--max)" src/styles.css src/app.js || echo "✓ 旧宽度机制已删除"
grep -c '<symbol' src/icons-sprite.html    # 应为 44
```

## F3. 手工核对清单

启动服务后人工逐项确认（**不要使用浏览器自动化工具**）：

1. 带 `#media` / `#watch` / `#upload` 刷新 → **直接停在目标页，不再先闪一下仪表盘**。
2. 四个主页面来回切 → 容器宽度不再跳动；有轻微淡入。
3. 窗口从 1600px 拖到 375px → 观察 900 / 640 两个断点；`.watch-grid` 平滑改列数；媒体表在窄屏下隐藏「编号」列。
4. 顶栏状态药丸在「检测中 → 已登录 / 未登录」切换后**仍是药丸样式**（验证 E1）。
5. 打开「更多」面板，「求片」「线路」显示为禁用态且点击无反应（验证 E2）。
6. 两个存储下拉框文案正常显示中文（验证 E3）。
7. 所有图标正常显示，无空白、无乱图形（验证 B 组）。特别检查：片单卡片的订阅按钮（勾/加号切换）、季集展开的上下箭头。
8. 上传一个大文件 → 进度条平滑推进，队列表格其他行不闪烁；上传中滚动页面**不被 aria2 队列拽走**（验证 A3 / A4）。
9. 切到后台标签页再切回 → 轮询恢复，数据是最新的（验证 A5）。
10. 媒体页加载时显示骨架行而非「加载中...」文本（验证 D7）。

---

## 交付要求

- 每组改完先跑该组验证，通过再进入下一组。
- 报告时如实说明：哪些验证通过、哪些失败、哪些步骤未完成。**不要在验证未通过时声称完成。**
- 如果发现本文件的描述与实际代码不符（例如定位锚点找不到、行号严重偏离），**停下来说明差异**，不要自行猜测改法。
- B 组若因网络原因无法抓取图标，**停下来报告**，不要编造 SVG 路径数据。
