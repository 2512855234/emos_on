# 执行任务书：上传模块修复 + 粘贴链接自动化流水线

> 本文件是给 AI 执行者的完整实施说明。**你不需要事先了解本项目**，所需上下文都写在下面。
> 请**严格按任务编号顺序执行**，每完成一组就运行一次验证，通过后再继续。

---

## 0. 项目背景（必读）

**技术栈**：Node.js + Express 托管的纯静态前端。无前端框架、无构建步骤、无 TypeScript。

**关键文件**（只需改这 4 个 + 新增 1 个脚本）：

| 文件 | 说明 |
| --- | --- |
| `server/index.mjs` | 本地 Express 服务：aria2 下载队列、目录解析、重命名、上传代理。约 2440 行 |
| `src/app.js` | 前端全部业务逻辑，ES module。约 3395 行 |
| `src/index.html` | 单页面，5 个 `page-*` 容器 |
| `src/styles.css` | 样式 |
| `scripts/check-rename.mjs` | **本次新增**，重命名逻辑的断言脚本 |

**这条流水线现在长什么样**：

```
粘贴直链
  └─ [前端] 点「生成队列」→ POST /api/aria2/links/parse
       └─ [服务端] normalizeDirectLinks() 判别单文件 / 目录，目录则展开成 N 条文件直链
  └─ [前端] 点「开始顺序下载」→ POST /api/aria2/task/start
       └─ [服务端] appendAria2QueueItems() 入队，并自动触发 runAria2Task() 串行下载
            └─ 每个文件下载完 → suggestMediaRename() 重命名 → 扫描下载目录
  └─ [前端] 手动点「扫描视频文件」→ 手动勾选 →「加入识别队列」
       └─ identifyQueueItem() 搜 EMOS 找到上传目标 ve-xxx / vl-xxx
  └─ [前端] 手动点「开始上传」
       └─ POST /api/downloads/upload → [服务端] 传字节流
       └─ [前端] saveUploadedFile() → POST /api/downloads/file/delete 删本地文件
```

**目标流水线**：粘贴链接后**全程无人值守**，只有「识别不出上传目标」的文件停下来等人工。

### 0.1 一个不能违反的架构约束

**识别上传目标（搜 EMOS 片库）必须由浏览器发起，不能挪到服务端。**

原因：`src/app.js` 的 `emosApi()` 函数上方有注释说明——浏览器真实 TLS 指纹才能通过 EMOS 的 Cloudflare 校验；服务端 `emosFetch()` 会被挑战页拦截（`server/index.mjs` 里有专门的 `isCloudflareChallenge()` 兜底文案就是为此）。

所以本次实现的自动化是「**服务端持久队列 + 浏览器常驻页面驱动**」：页面开着就全自动；页面关掉后，下载和已启动的上传仍在服务端继续，但不会再自动识别和上传下一个。**不要试图把识别逻辑搬到 `server/index.mjs`。**

### 0.2 硬性约束

1. **不引入任何新依赖**。`package.json` 目前只有 `express`，保持不变。不要 `npm install`。
2. **不引入前端框架/构建工具**。保持原生 HTML/CSS/JS 风格。
3. **不使用浏览器自动化工具验证**（会导致执行环境崩溃）。只用 `node --check` 和本文件提供的断言脚本。
4. **保持现有代码风格**：2 空格缩进、双引号、中文注释、`function` 声明而非箭头函数常量。
5. **不要重构无关代码**。本任务书没提到的函数一律不动。
6. 项目里部分中文字符串被写成 `\uXXXX` 转义形式，**沿用你所修改位置的既有写法**，不要批量转换。

### 0.3 定位方式

下面每个任务给的行号是**改动前的参考值**，会随着编辑漂移。**请以「定位锚点」（一段唯一的原始代码）为准搜索定位**，不要盲目按行号跳转。

---

## 1. 任务总览

| 组 | 任务 | 目标 |
| --- | --- | --- |
| **A** | A1–A8 | 修复重命名链路：把源站目录路径透传到重命名函数 |
| **B** | B1–B6 | 修复上传模块 5 个既有缺陷 |
| **C** | C1–C5 | 接线自动化流水线 |
| **D** | D1 | 断言脚本 + 验证 |

**A 组是本次的核心**，A 组不做，后面全是空转。

---

# A 组：修复重命名链路

## A0. 先理解问题（不要跳过）

**期望效果**：粘贴目录链接 `http://47.131.139.25:5244/quark_DL/真相捕捉/第二季%201080P`，其中的文件 `01.mkv` 下载后应自动重命名为 `真相捕捉-s02e01.mkv`。

**为什么现在不生效**：

`server/index.mjs` 的 `runAria2Task()` 里已经在调用重命名并传了来源提示：

```js
const suggestion = suggestMediaRename(filePath, outputDir, activeItem.url);
```

问题出在 `activeItem.url` 上。对于 OpenList/alist 目录，服务端 `resolveOpenListDir()` 会向源站要每个文件的 `raw_url`——那是一条**夸克 CDN 签名直链**，形如 `https://xxx.quark.cn/xxxxx?sign=...`，里面既没有「真相捕捉」也没有「第二季」。

而**逻辑路径本来是算出来了的**：`expandOpenListPath()` 里有 `childPath = /quark_DL/真相捕捉/第二季 1080P/01.mkv`，但 `resolveOpenListDir()` 往外返回时只保留了 `{ url, name, size }`，**把 `path` 丢掉了**。

**修复思路**：新增一个独立字段 `sourcePath`，从目录解析一路透传到重命名函数。

> ⚠️ **不要复用已有的 `path` 字段**。队列项里的 `path` 已经被用作「本地输出文件名」，含义完全不同。必须新增 `sourcePath`。

---

## A1. `resolveOpenListDir` 保留逻辑路径

**文件**：`server/index.mjs`　**参考行号**：约 559–576

**定位锚点**：
```js
  // 逐文件获取 raw_url（并发限制 5）
  const results = [];
```

**改动**：该函数内有 **3 处** `results.push(...)`，全部补上 `sourcePath: item.path`。

改前：
```js
        const info = item.rawUrl ? null : await openListGet(base, item.path, token);
        const raw = item.rawUrl || getListItemUrl(info);
        if (raw) results.push({ url: raw, name: item.name, size: item.size });
        else results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size });
      } catch (e) {
        // fs/get 失败时退回 /d/ 路径
        results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size });
      }
```

改后：
```js
        const info = item.rawUrl ? null : await openListGet(base, item.path, token);
        const raw = item.rawUrl || getListItemUrl(info);
        // sourcePath 保留源站逻辑路径，供下载后重命名提取剧名/季号；raw_url 常常是无上下文的 CDN 签名直链。
        if (raw) results.push({ url: raw, name: item.name, size: item.size, sourcePath: item.path });
        else results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size, sourcePath: item.path });
      } catch (e) {
        // fs/get 失败时退回 /d/ 路径
        results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size, sourcePath: item.path });
      }
```

---

## A2. `expandAlistShare` 保留逻辑路径

**文件**：`server/index.mjs`　**参考行号**：约 588–592

**定位锚点**：
```js
      // download_url 是 /sd/{share_id}/... 带签名直链，绝对化后可直接下载
```

改前：
```js
      const dl = item.download_url ? new URL(item.download_url, parts.base).toString() : "";
      if (dl) {
        acc.push({ url: dl, name: item.name, size: Number(item.size) || 0 });
      }
```

改后：
```js
      const dl = item.download_url ? new URL(item.download_url, parts.base).toString() : "";
      if (dl) {
        const sourcePath = (parts.subPath === "/" ? "" : parts.subPath) + "/" + item.name;
        acc.push({ url: dl, name: item.name, size: Number(item.size) || 0, sourcePath });
      }
```

---

## A3. `normalizeDirectLinks` 透传 sourcePath（两个分支）

**文件**：`server/index.mjs`　**参考行号**：约 634–653

这个函数有两个 push 分支：目录展开分支、普通直链分支。**两个都要改**。

### 分支一（目录展开）

**定位锚点**：`links.push({ id: randomUUID(), url: al.url.toString(), name: finalName, path: finalName, size: al.size || 0 });`

改后：
```js
        links.push({ id: randomUUID(), url: al.url.toString(), name: finalName, path: finalName, size: al.size || 0, sourcePath: al.sourcePath || "" });
```

### 分支二（普通直链 / 前端回传的已展开项）

**定位锚点**：`links.push({ id: randomUUID(), url: url.toString(), name, path: name, size: 0 });`

改后：
```js
    // 优先沿用调用方带来的 sourcePath（前端把已展开的目录项回传给 /api/aria2/task/start 时会带上）；
    // 单文件直链没有 sourcePath，直接用 URL 路径本身作为上下文。
    let sourcePath = String(item.sourcePath || "");
    if (!sourcePath) {
      try { sourcePath = decodeURIComponent(url.pathname || ""); } catch { sourcePath = url.pathname || ""; }
    }
    links.push({ id: randomUUID(), url: url.toString(), name, path: name, size: Number(item.size) || 0, sourcePath });
```

> 说明：分支二同时修好了「单文件直链」的场景——`/quark_DL/真相捕捉/第二季 1080P/01.mkv` 这样的完整文件直链，其 URL 路径本身就带足上下文。
> 另外顺手把写死的 `size: 0` 改成 `Number(item.size) || 0`，让前端回传的体积不丢。

---

## A4. `appendAria2QueueItems` 入队时保存 sourcePath

**文件**：`server/index.mjs`　**参考行号**：约 775–787

**定位锚点**：
```js
    aria2Task.queue.push({
      id: item.id,
      url: item.url,
      name: item.name,
      path: item.path || item.name,
```

在 `path` 后面加一行：
```js
      sourcePath: item.sourcePath || "",
```

---

## A5. `persistAria2Queue` 持久化 sourcePath

**文件**：`server/index.mjs`　**参考行号**：约 683–694

**定位锚点**：
```js
      queue: (aria2Task.queue || []).map((item) => ({
        id: item.id,
        url: item.url,
        name: item.name,
        path: item.path || item.name,
```

在 `path` 后面加一行：
```js
        sourcePath: item.sourcePath || "",
```

> ⚠️ 漏掉这一步的后果：Node 服务重启后队列虽然恢复，但 sourcePath 丢失，剩余文件全部无法正确重命名。

---

## A6. `suggestMediaRename` 支持「裸路径」形式的来源提示

**文件**：`server/index.mjs`　**参考行号**：约 947–952

现在这段只认完整 URL（`new URL(sourceHint)`），传入 `/quark_DL/真相捕捉/...` 这种裸路径会抛异常并被 `catch {}` 静默吞掉。

**定位锚点**：
```js
  let sourceNames = [];
  try {
    const sourceUrl = new URL(sourceHint);
```

改前：
```js
  let sourceNames = [];
  try {
    const sourceUrl = new URL(sourceHint);
    const sourceParts = decodeURIComponent(sourceUrl.pathname || "").split("/").filter(Boolean);
    sourceNames = sourceParts.slice(0, -1).reverse();
  } catch {}
```

改后：
```js
  // sourceHint 可能是完整 URL，也可能是源站逻辑路径（/quark_DL/剧名/第二季 1080P/01.mkv）
  let sourceNames = [];
  const hint = String(sourceHint || "");
  if (hint) {
    let hintPath = hint;
    try {
      hintPath = decodeURIComponent(new URL(hint).pathname || "");
    } catch {
      try { hintPath = decodeURIComponent(hint); } catch { hintPath = hint; }
    }
    const sourceParts = hintPath.split("/").filter(Boolean);
    sourceNames = sourceParts.slice(0, -1).reverse();
  }
```

---

## A7. 命名格式改为 `剧名-s02e01`，并加配置开关

### A7.1 函数签名加 `style` 参数

**文件**：`server/index.mjs`　**定位锚点**：`function suggestMediaRename(fullPath, rootDir, sourceHint = "") {`

改为：
```js
function suggestMediaRename(fullPath, rootDir, sourceHint = "", style = "compact") {
```

### A7.2 改命名拼装

**参考行号**：约 984–986　**定位锚点**：`const canonical = title + " - S" + String(parsed.season || 1).padStart(2, "0")`

改前：
```js
  const canonical = title + " - S" + String(parsed.season || 1).padStart(2, "0") + "E" + String(parsed.episode).padStart(2, "0") + (techSuffix ? "." + techSuffix : "") + (releaseGroup ? "-" + releaseGroup : "") + extension;
  const suggestedName = safeDownloadName(canonical, oldName);
```

改后：
```js
  const seasonText = String(parsed.season || 1).padStart(2, "0");
  const episodeText = String(parsed.episode).padStart(2, "0");
  // compact：剧名-s02e01.mkv（默认）；full：剧名 - S02E01.1080p-GROUP.mkv（旧行为）
  const canonical = style === "full"
    ? title + " - S" + seasonText + "E" + episodeText + (techSuffix ? "." + techSuffix : "") + (releaseGroup ? "-" + releaseGroup : "") + extension
    : title + "-s" + seasonText + "e" + episodeText + extension;
  const suggestedName = safeDownloadName(canonical, oldName);
```

> **幂等性说明（不要改动这个不变量）**：函数里已有的 `currentHasStandard = /\bS\d{2}E\d{2,4}\b/i.test(stem)` 判断带 `/i` 标志，且 `真相捕捉-s02e01` 中 `s` 前面是 `-`（构成 `\b` 边界），所以能匹配上并提前 `return { changed: false }`。**这保证了重复扫描不会二次改名。** 如果你改动命名格式，必须保持 `sXXeYY` 连写形式，否则会造成无限重命名。

### A7.3 加配置项 `aria2RenameStyle`

**位置 1** — `loadConfig()` 的 defaults 对象，**定位锚点**：`aria2AutoRename: true,`

在其后加一行：
```js
    aria2RenameStyle: "compact",
```

**位置 2** — `getAria2ConfigPublic()`，**定位锚点**：`autoRename: cfg.aria2AutoRename !== false,`

在其后加一行：
```js
    renameStyle: cfg.aria2RenameStyle === "full" ? "full" : "compact",
```

**位置 3** — `app.post("/api/aria2/config", ...)` 的 `saveConfig({...})`，**定位锚点**：`aria2AutoRename: body.autoRename !== false,`

在其后加一行：
```js
    aria2RenameStyle: body.renameStyle === "full" ? "full" : "compact",
```

### A7.4 两个调用方传入 style

**调用方 1** — `scanDownloadVideos()`，**定位锚点**：`const suggestion = suggestMediaRename(fullPath, rootDir);`

改为：
```js
      const suggestion = suggestMediaRename(fullPath, rootDir, "", cfg.aria2RenameStyle);
```

**调用方 2** — `runAria2Task()`，见下一个任务 A8 一并改。

---

## A8. `runAria2Task` 改用 sourcePath

**文件**：`server/index.mjs`　**参考行号**：约 1312–1318

**定位锚点**：`const suggestion = suggestMediaRename(filePath, outputDir, activeItem.url);`

改为：
```js
            const suggestion = suggestMediaRename(filePath, outputDir, activeItem.sourcePath || activeItem.url, cfg.aria2RenameStyle);
```

### ✅ A 组验证

```bash
node --check server/index.mjs
```

然后执行 **D1** 的断言脚本，A 组必须全绿才能继续。

---

# B 组：修复上传模块既有缺陷

## B1. `getSelectedAria2Links` 丢字段

**文件**：`src/app.js`　**参考行号**：约 2177–2180

**定位锚点**：`function getSelectedAria2Links() {`

改前：
```js
  return quarkState.files.filter((file) => selected.has(String(file.id))).map((file) => ({ url: file.url, name: file.name }));
```

改后：
```js
  return quarkState.files.filter((file) => selected.has(String(file.id))).map((file) => ({ url: file.url, name: file.name, size: file.size || 0, sourcePath: file.sourcePath || "" }));
```

> 这是 A 组链路的前端一环：目录展开的结果先回到浏览器，用户勾选后再发给 `/api/aria2/task/start`。这里丢了 `sourcePath`，服务端就白改了。

---

## B2. `quarkState` 缺 `rawLinks` 初始值

**文件**：`src/app.js`　**参考行号**：约 235–239

**定位锚点**：
```js
let quarkState = {
  files: [],
```

在 `files: [],` 后加一行：
```js
  rawLinks: [],
```

---

## B3. `addManagedFilesToQueue` 构造的队列项缺字段

**文件**：`src/app.js`　**参考行号**：约 1863

**定位锚点**：`const item = { id: ++uploadItemSeq, key, file: fileLike, kind: "video", parsed: null, target: null,`

在该对象末尾（`originalName: entry.originalName || entry.name` 之后）补两个字段：
```js
, localDeleted: false, needsFile: false
```

> 原因：`serializeUploadItem()` 会读这两个字段做本地持久化，缺失会导致队列项形状不一致。

---

## B4. 前端 `isAlistUrl` 判定与服务端不一致

**文件**：`src/app.js`　**参考行号**：约 2131–2138

现状：前端只认 `/s/` 和 `/d/` 开头的路径，而服务端 `isAlistShareUrl()` 还认「≥2 段的多级目录路径」。结果是 `http://host:5244/quark_DL/真相捕捉/...` 这类链接服务端会展开、前端却在摘要栏错标成「HTTP/HTTPS 文件直链」。

**定位锚点**：`function isAlistUrl(u) {`

改前：
```js
function isAlistUrl(u) {
  try {
    const url = new URL(u);
    return /^\/(?:s|d)\//.test(url.pathname.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}
```

改后（与 `server/index.mjs` 的 `isAlistShareUrl()` 保持同一套规则）：
```js
function isAlistUrl(u) {
  try {
    const url = new URL(u);
    const path = url.pathname.replace(/\/+$/, "");
    if (/\.(mp4|mkv|mov|avi|webm|m4v|ts|m2ts|wmv|flv|zip|rar|7z|iso|bin|txt|pdf|srt|ass|mp3|flac|jpg|jpeg|png|gif)$/i.test(path)) return false;
    const segments = path.split("/").filter(Boolean);
    return /^\/s\/[^/]+/.test(path) || /^\/d(?:\/|$)/.test(path) || (segments.length >= 2 && !/^\/api\//.test(path));
  } catch {
    return false;
  }
}
```

---

## B5. 补 alist token 输入框（消除死代码）

`src/app.js` 有两处读 `$("quark-alist-token")?.value`，但 `src/index.html` 里**根本没有这个元素**，`?.` 让它静默返回空串——私有目录只能靠服务端的 guest 登录兜底。

**改法**：在 `src/index.html` 的 aria2 配置区补上输入框。

**定位锚点**（`src/index.html`）：
```html
            <label class="form-group quark-aria2-executable">
              <span class="form-label">aria2c 可执行文件</span>
              <input id="aria2-executable" class="form-input" placeholder="aria2c 或 aria2c.exe 完整路径">
            </label>
```

在其**后面**插入：
```html
            <label class="form-group quark-aria2-executable">
              <span class="form-label">AList / OpenList Token</span>
              <input id="quark-alist-token" class="form-input" type="password" placeholder="可选，私有目录才需要">
            </label>
```

> 该 token 只在本次会话内使用，**不做持久化**（避免写入 `server/config.json`）。保持 `src/app.js` 现有的两处读取代码不变即可。

---

## B6. 刷新恢复路径漏删本地文件

**问题**：`uploadManagedQueueItem()` 里「保存成功 → 删除本地文件」的逻辑是完整的，但 `resumeRestoredQueue()`（页面刷新后从服务端恢复上传任务的路径）**只调了 `saveUploadedFile`，没有调删除接口**。结果：刷新页面后完成的上传，本地视频永远残留。

### B6.1 抽出共享函数

**文件**：`src/app.js`　**定位锚点**：`async function uploadManagedQueueItem(item, { resume = false } = {}) {`

在这个函数**之前**插入新函数：

```js
// 本地视频上传完成后的收尾：先向 EMOS 保存文件绑定，再按开关删除下载目录里的源文件。
async function finalizeManagedUpload({ managedPath, itemType, itemId, fileId }) {
  if (fileId) {
    try {
      await saveUploadedFile({ kind: "video", itemType, itemId, fileId });
    } catch (saveError) {
      if (!/已存在|已上传|之前上传|重复/i.test(String(saveError?.message || ""))) throw saveError;
    }
  }
  if (!$("download-delete-after-upload").checked || !managedPath) return { deleted: false };
  const response = await fetch("/api/downloads/file/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relativePath: managedPath }),
  });
  const data = await readJsonResponse(response, "删除本地视频失败");
  return { deleted: data.deleted === true };
}
```

### B6.2 `uploadManagedQueueItem` 改用它

**定位锚点**：
```js
  const job = await waitForManagedUpload(data.job.id, item);
  try {
    await saveUploadedFile({ kind: "video", itemType: item.target.itemType, itemId: item.target.itemId, fileId: job.fileId });
```

把从 `try {` 开始、到函数结尾 `return { deleted };` 为止的整段替换为：

```js
  const job = await waitForManagedUpload(data.job.id, item);
  return await finalizeManagedUpload({
    managedPath: item.managedPath,
    itemType: item.target.itemType,
    itemId: item.target.itemId,
    fileId: job.fileId,
  });
}
```

### B6.3 `resumeRestoredQueue` 两处补删除

**文件**：`src/app.js`　该函数内有**两处**只调 `saveUploadedFile(...).catch(() => {})` 的地方。

**第一处定位锚点**：
```js
    if (job.status === "success") {
      item.status = "success";
      item.progress = 100;
      item.error = "";
      if (job.fileId && item.target) {
        saveUploadedFile({ kind: "video", itemType: item.target.itemType, itemId: item.target.itemId, fileId: job.fileId }).catch(() => {});
      }
```

把其中的 `saveUploadedFile(...).catch(() => {});` 一行替换为：
```js
        finalizeManagedUpload({ managedPath: item.managedPath, itemType: item.target.itemType, itemId: item.target.itemId, fileId: job.fileId })
          .then((result) => { item.localDeleted = Boolean(result.deleted); renderQueue(); })
          .catch(() => {});
```

**第二处定位锚点**（在 `waitForManagedUpload(job.id, item).then((completed) => {` 内部）：
```js
        if (completed.fileId && item.target) {
          saveUploadedFile({ kind: "video", itemType: item.target.itemType, itemId: item.target.itemId, fileId: completed.fileId }).catch(() => {});
        }
```

替换为：
```js
        if (completed.fileId && item.target) {
          finalizeManagedUpload({ managedPath: item.managedPath, itemType: item.target.itemType, itemId: item.target.itemId, fileId: completed.fileId })
            .then((result) => { item.localDeleted = Boolean(result.deleted); renderQueue(); })
            .catch(() => {});
        }
```

### ✅ B 组验证

```bash
node --check src/app.js
```

---

# C 组：自动化流水线接线

## C1. 状态与开关

### C1.1 新增状态变量

**文件**：`src/app.js`　**定位锚点**：`let downloadFileState = {`

在该声明**之前**插入：
```js
// 自动流水线：粘贴链接 → 下载 → 重命名 → 识别 → 上传 → 删除本地文件。
// pumping 同时充当「上传串行」的单例锁，保证任意时刻只有一个上传任务在跑。
const AUTO_PILOT_KEY = "emos_auto_pilot";
let autoPilot = { enabled: false, pumping: false };
```

### C1.2 UI 开关

**文件**：`src/index.html`　**定位锚点**：
```html
          <div class="quark-head__status">
            <span class="status-chip status-chip--muted" id="aria2-status">aria2 未连接</span>
          </div>
```

在 `</div>` 之后、`<div class="quark-config quark-aria2-config">` 之前插入：

```html
        <div class="auto-pilot-bar">
          <label class="form-check">
            <input id="auto-pilot" type="checkbox">
            <span>全自动：粘贴链接后自动下载 → 重命名 → 识别 → 上传 → 删除本地文件</span>
          </label>
          <p class="form-hint">需保持本页面打开。识别上传目标必须由浏览器发起，关闭页面后下载与已开始的上传仍会继续，但不会自动处理下一个文件。</p>
          <div class="auto-pilot-stats hidden" id="auto-pilot-stats"></div>
        </div>
```

### C1.3 样式

**文件**：`src/styles.css`　追加到文件末尾：

```css
/* ---------- 自动流水线 ---------- */
.auto-pilot-bar {
  margin-bottom: 16px;
  padding: 12px 14px;
  border: 1px solid #bfdbfe;
  border-radius: 10px;
  background: #eff6ff;
}
.auto-pilot-bar .form-check {
  margin-bottom: 4px;
  font-weight: 650;
  color: #1d4ed8;
}
.auto-pilot-bar .form-hint {
  margin: 0;
  color: #1e3a8a;
  font-size: 12px;
  line-height: 1.6;
}
.auto-pilot-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.auto-pilot-stats span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 3px 10px;
  border-radius: 999px;
  background: #fff;
  color: #52657f;
  font-size: 12px;
  font-weight: 650;
}
.auto-pilot-stats b { color: #0f172a; }
.auto-pilot-stats .is-blocked {
  background: #fff7ed;
  color: #c2410c;
  cursor: pointer;
}
```

### C1.4 开关读写 + 事件绑定

**文件**：`src/app.js`　在文件中**已有的事件绑定区域附近**（例如 `btn-quark-parse` 的绑定旁边）加入：

```js
function initAutoPilot() {
  const box = $("auto-pilot");
  if (!box) return;
  autoPilot.enabled = localStorage.getItem(AUTO_PILOT_KEY) === "1";
  box.checked = autoPilot.enabled;
  applyAutoPilotUi();
  box.addEventListener("change", () => {
    autoPilot.enabled = box.checked;
    localStorage.setItem(AUTO_PILOT_KEY, box.checked ? "1" : "0");
    applyAutoPilotUi();
    if (autoPilot.enabled) pumpAutoUpload();
  });
}

// 自动模式下强制单任务上传，避免和手动并发设置打架。
function applyAutoPilotUi() {
  const concurrency = $("bulk-concurrency");
  if (concurrency) {
    if (autoPilot.enabled) concurrency.value = "1";
    concurrency.disabled = autoPilot.enabled;
  }
  $("auto-pilot-stats")?.classList.toggle("hidden", !autoPilot.enabled);
  renderAutoPilotStats();
}
```

并在 `src/app.js` **末尾的 `init()` 自执行函数内**调用一次 `initAutoPilot();`（放在 `renderQueue();` 之后）。

---

## C2. 粘贴后一步到位

**文件**：`src/app.js`　**定位锚点**（在 `parseQuarkShare()` 内）：
```js
    updateQuarkStartState();
    toast("已生成 " + quarkState.files.length + " 项 aria2 顺序下载队列");
```

在 `toast(...)` 之后追加：
```js
    if (autoPilot.enabled && quarkState.files.length) await startQuarkTask();
```

> 单文件和文件夹走的是同一条路：目录在服务端已展开成 N 条直链，单文件即 N=1，下游无需分支判断。

---

## C3. 下载完成 → 自动加入识别队列

**文件**：`src/app.js`　**定位锚点**（在 `renderAria2Task()` 内）：
```js
  if (hasNewCompleted) scanDownloadDirectory({ silent: true, reason: "download-complete" });
```

改为：
```js
  if (hasNewCompleted) {
    scanDownloadDirectory({ silent: true, reason: "download-complete" }).then((data) => {
      if (!autoPilot.enabled || !data) return;
      const files = Array.isArray(data.files) ? data.files : [];
      // addManagedFilesToQueue 内部按 relativePath 去重，重复传入是安全的；
      // 它还会对每个新增项自动调用 identifyQueueItem()。
      if (files.length) addManagedFilesToQueue(files);
    });
  }
```

> 注意：`scanDownloadDirectory()` **已经**返回扫描结果了，不需要修改它。

---

## C4. 串行上传泵

### C4.1 新增泵函数

**文件**：`src/app.js`　在 `uploadReadyItems()` 函数**之后**插入：

```js
// 自动模式的串行上传泵：单例锁保证同一时刻只有一个上传任务。
// 识别失败的项（target 为空 / status === "needs"）不会被选中，会静静留给人工处理，
// 泵则继续处理下一个已就绪的文件。
async function pumpAutoUpload() {
  if (!autoPilot.enabled || autoPilot.pumping) return;
  autoPilot.pumping = true;
  renderAutoPilotStats();
  try {
    while (autoPilot.enabled) {
      const next = uploadItems.find((item) =>
        item.target && !item.needsFile && !["success", "uploading"].includes(item.status));
      if (!next) break;
      await uploadSingleItem(next);
    }
  } finally {
    autoPilot.pumping = false;
    renderAutoPilotStats();
  }
}
```

### C4.2 识别成功后触发泵

识别是异步的——文件加入队列时还没有 `target`，所以**必须在识别成功之后**触发，不能在入队时触发。

**定位锚点**：
```js
function setItemTarget(item, itemType, itemId, label, details = {}) {
  item.target = { itemType, itemId, label, ...details };
  item.status = "ready";
  item.error = "";
  renderQueue();
}
```

改为：
```js
function setItemTarget(item, itemType, itemId, label, details = {}) {
  item.target = { itemType, itemId, label, ...details };
  item.status = "ready";
  item.error = "";
  renderQueue();
  if (autoPilot.enabled) pumpAutoUpload();
}
```

---

## C5. 流水线状态摘要

**文件**：`src/app.js`　在 `renderAutoPilotStats` 被引用的位置之前定义：

```js
function renderAutoPilotStats() {
  const box = $("auto-pilot-stats");
  if (!box) return;
  if (!autoPilot.enabled) {
    box.classList.add("hidden");
    return;
  }
  const queue = Array.isArray(quarkState.lastQueue) ? quarkState.lastQueue : [];
  const downloading = queue.filter((entry) => ["queued", "downloading"].includes(entry.status)).length;
  const stats = getQueueStats();
  const blocked = uploadItems.filter((item) => !item.target && item.status !== "success").length;
  box.innerHTML = [
    '<span>待下载 <b>' + downloading + '</b></span>',
    '<span>待上传 <b>' + stats.ready + '</b></span>',
    '<span>' + (autoPilot.pumping ? "上传中" : "空闲") + '</span>',
    '<span>已完成 <b>' + stats.success + '</b></span>',
    blocked ? '<span class="is-blocked" data-auto-pilot-jump="1">需人工 <b>' + blocked + '</b></span>' : '',
  ].join("");
  box.classList.remove("hidden");
}
```

配套两处小改动：

1. 在 `renderAria2Task()` 开头附近记录队列快照，**定位锚点**：`$("quark-task").classList.remove("hidden");`，在其后加：
   ```js
   quarkState.lastQueue = Array.isArray(task.queue) ? task.queue : [];
   ```
   并在 `quarkState` 初始化对象里补 `lastQueue: [],`。

2. 「需人工」可点击跳转。在事件绑定区加：
   ```js
   $("auto-pilot-stats")?.addEventListener("click", (e) => {
     if (!e.target.closest("[data-auto-pilot-jump]")) return;
     const blocked = uploadItems.find((item) => !item.target && item.status !== "success");
     if (!blocked) return;
     document.querySelector('#upload-queue-body tr[data-id="' + blocked.id + '"]')
       ?.scrollIntoView({ block: "center", behavior: "smooth" });
   });
   ```

3. 在 `renderQueue()` 末尾追加一行 `renderAutoPilotStats();`，让统计随队列变化刷新。

### ✅ C 组验证

```bash
node --check src/app.js
```

---

# D 组：验证

## D1. 重命名断言脚本（最关键的验证）

**新建文件**：`scripts/check-rename.mjs`

前置改动：`server/index.mjs` 需要导出被测函数。在文件**末尾**追加一行：

```js
export { suggestMediaRename };
```

> ⚠️ `server/index.mjs` 会在 import 时启动 HTTP 服务并可能拉起 aria2。为避免副作用，脚本里用 `--experimental-vm-modules` 之类的手段过于复杂——**改用更简单的做法**：把 `suggestMediaRename` 及其依赖的纯函数（`sanitizeMediaStem`、`extractMediaResolution`、`extractMediaKeywords`、`extractReleaseGroup`、`parseChineseNumber`、`parseMediaEpisode`、`cleanMediaTitle`、`safeDownloadName`）整体剪切到新文件 `server/rename.mjs` 并导出，再由 `server/index.mjs` 用 `import { suggestMediaRename } from "./rename.mjs";` 引入。这样脚本可以零副作用地 import。
>
> 执行这一步时注意：这些函数在 `server/index.mjs` 内**没有其它隐藏依赖**，可以整段搬移。搬完后确认 `server/index.mjs` 里不再有重复定义。

脚本内容：

```js
import { suggestMediaRename } from "../server/rename.mjs";

const ROOT = "/downloads";
const cases = [
  {
    title: "OpenList 目录 + 纯数字文件名",
    file: "/downloads/01.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/01.mkv",
    expect: "真相捕捉-s02e01.mkv",
  },
  {
    title: "同目录第 12 集",
    file: "/downloads/12.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/12.mkv",
    expect: "真相捕捉-s02e12.mkv",
  },
  {
    title: "完整 URL 形式的来源提示",
    file: "/downloads/03.mkv",
    hint: "http://47.131.139.25:5244/quark_DL/真相捕捉/第二季%201080P/03.mkv",
    expect: "真相捕捉-s02e03.mkv",
  },
  {
    title: "英文 S/E 目录结构",
    file: "/downloads/E05.mp4",
    hint: "/dir/SomeShow/S01/E05.mp4",
    expect: "SomeShow-s01e05.mp4",
  },
  {
    title: "幂等：已规范化的文件不应再改名",
    file: "/downloads/真相捕捉-s02e01.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/01.mkv",
    expectUnchanged: true,
  },
];

let failed = 0;
for (const c of cases) {
  const r = suggestMediaRename(c.file, ROOT, c.hint, "compact");
  const ok = c.expectUnchanged ? r.changed === false : r.suggestedName === c.expect;
  if (!ok) failed++;
  console.log(
    (ok ? "PASS" : "FAIL") + "  " + c.title +
    "\n      得到: " + r.suggestedName + " (changed=" + r.changed + ")" +
    (c.expectUnchanged ? "\n      期望: 不变" : "\n      期望: " + c.expect)
  );
}
console.log(failed ? `\n${failed} 个用例失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
```

运行：
```bash
node scripts/check-rename.mjs
```

**全部用例必须通过。** 如果第 1 个用例失败，说明 A1–A8 没接对，回头检查 `sourcePath` 的透传链。

## D2. 语法检查

```bash
node --check src/app.js
node --check server/index.mjs
node --check server/rename.mjs
node --check scripts/check-rename.mjs
```

## D3. 端到端手工验证清单

启动服务后逐项确认（**不要使用浏览器自动化工具**，人工点击即可）：

1. **关闭**自动开关，粘贴目录链接点「生成队列」→ 文件列表正常出现。
2. **打开**自动开关，粘贴同一条链接点「生成队列」→ **无需再点任何按钮**，队列自动开始下载。
3. 下载目录里的文件名应直接是 `真相捕捉-s02e01.mkv`，**不是** `01.mkv`，也不是 `真相捕捉 - S02E01.1080p.mkv`。
4. 识别队列里文件自动出现、自动识别，且**任意时刻只有一个**「上传中」。
5. 放一个识别不出的文件（如 `unknown.mkv`）：应停在「需处理」状态，**且不阻塞**后面的文件继续上传；摘要栏「需人工」计数 +1 且可点击跳转。
6. 上传成功后，下载目录里对应文件已被删除。
7. 上传进行中刷新页面 → 恢复后仍能完成保存**并删除**本地文件（验证 B6）。
8. 重启 Node 服务 → 下载队列恢复，且剩余文件仍能正确重命名（验证 A5 的持久化）。

---

## 2. 交付要求

- 每组（A / B / C / D）改完后先跑该组的验证，通过再进入下一组。
- 报告时请如实说明：哪些用例通过、哪些失败、哪些步骤未完成。**不要在验证未通过时声称完成。**
- 如果发现本文件的某处描述与实际代码不符（例如定位锚点找不到），**停下来说明差异**，不要自行猜测改法。
