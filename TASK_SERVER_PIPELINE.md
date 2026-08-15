# 执行任务书：流水线下沉到服务端（关掉浏览器也能跑完）

> 本文件是给 AI 执行者的完整实施说明。**你不需要事先了解本项目**，所需上下文都写在下面。
> 请**严格按组顺序执行**（A → B → C → D → E → F → G），每组完成后运行该组验证，通过再继续。
>
> ⚠️ **A 组是闸门**。A 组验证不通过，**立即停止并报告**，后面全部不要做。

---

## 0. 项目背景（必读）

**技术栈**：Node.js + Express 托管的纯静态前端。无前端框架、无构建步骤、无 TypeScript。

**涉及文件**：

| 文件 | 当前行数 | 说明 |
| --- | --- | --- |
| `server/index.mjs` | 2348 | Express 服务：aria2 下载队列、目录解析、重命名、上传代理、Telegram Bot |
| `src/app.js` | 3628 | 前端全部逻辑，ES module |
| `src/index.html` | 609 | 单页面 |
| `src/styles.css` | 2699 | 样式 |
| `server/identify.mjs` | — | **本次新增** |
| `scripts/check-identify.mjs` | — | **本次新增** |

### 0.1 这次要改什么

项目已有一条自动流水线：**粘贴直链 → 下载 → 重命名 → 识别上传目标 → 上传 → 保存 → 删除本地文件**。

但它目前是**浏览器驱动**的：`src/app.js` 里的 `pumpAutoUpload()` 负责串行取下一个文件。**页面一关，流水线就停在下载完成那一步。**

之所以这样设计，是因为原先认为「识别上传目标必须走浏览器」—— `emos.best` 有 Cloudflare 挑战，Node 的 fetch 过不去。

**这个前提现在变了**：`api.emos.best` 没有 Cloudflare 挑战，服务端可以直接调。

**本次目标**：把整条流水线下沉到 Node 服务端。浏览器完全关闭时，多文件队列继续自动处理下一个；页面降级为「看状态 + 处理识别失败项」的控制台。

### 0.2 四项已确定的决策（不要改变）

1. **服务端唯一驱动** —— 删掉浏览器那套驱动逻辑，避免两边抢同一个本地文件。
2. **token 失效时暂停整条流水线** —— 不要逐个标失败（那样 token 过期会让整个队列几分钟内全跑成失败）。
3. **复用现有 Telegram Bot 推送通知** —— 项目里已有完整的 Bot 基础设施，不要引入新的通知方式。
4. **新增 `apiBaseUrl` 配置项** —— 服务端所有 EMOS 调用走它；`baseUrl`（`emos.best`）只留给浏览器直连和登录回调。

### 0.3 硬性约束

1. **不引入任何新依赖**。`package.json` 只有 `express`，保持不变。**不要 `npm install`**。
2. **不引入前端框架/构建工具**。
3. **不使用浏览器自动化工具验证**（会导致执行环境崩溃）。只用 `node --check`、`curl` 和文中给出的脚本。
4. **不要"改进"识别算法**。C 组是把前端的识别逻辑**原样移植**到服务端。逻辑一旦和前端不一致，重命名格式和识别就对不上了。
5. 保持 2 空格缩进、双引号、中文注释、`function` 声明风格。
6. 项目里部分中文字符串写成 `\uXXXX` 转义形式，**沿用你所修改位置的既有写法**。

### 0.4 定位方式

每个改动给的行号是**改动前的参考值**，会随编辑漂移。**以「定位锚点」（一段唯一的原始代码）为准搜索定位**。

### 0.5 顺手清理

`src/app.js.tmp` 和 `src/index.html.tmp` 是上一轮执行留下的残留文件，**删除**。

---

## 1. 组别总览

| 组 | 内容 | 性质 |
| --- | --- | --- |
| **A** | `apiBaseUrl` 配置 + 连通性自检端点 | **闸门，必须先做** |
| **B** | 串行上传（修复现有并发缺陷） | 独立，可单独验证 |
| **C** | 移植识别逻辑到 `server/identify.mjs` | 独立，纯函数可断言 |
| **D** | 流水线状态机 + 下载完成自动接入 | 依赖 B、C |
| **E** | token 失效暂停 + Telegram 通知 | 依赖 D |
| **F** | 前端从驱动方降级为控制台 | 依赖 D |
| **G** | 端到端验证 | — |

---

# A 组：前置验证（闸门）

## A1. 新增 `apiBaseUrl` 配置项

**文件**：`server/index.mjs`

### A1.1 defaults

**定位锚点**（在 `loadConfig()` 内）：
```js
    uploadApiBaseUrl: "https://api.emos.best",
```

在其后加一行：
```js
    apiBaseUrl: "https://api.emos.best",
```

### A1.2 改 `emosFetch` 的默认基地址

**定位锚点**：
```js
async function emosFetch(cfg, path, { method = "GET", body, headers = {}, baseUrl = cfg.baseUrl } = {}) {
```

改为：
```js
// 服务端一律走 apiBaseUrl（api.emos.best，无 Cloudflare 挑战）。
// cfg.baseUrl（emos.best）自此只服务于浏览器直连和登录回调。
async function emosFetch(cfg, path, { method = "GET", body, headers = {}, baseUrl = cfg.apiBaseUrl || cfg.uploadApiBaseUrl } = {}) {
```

> 已经显式传 `baseUrl: cfg.uploadApiBaseUrl` 的上传调用**保持原样**，不要动。

## A2. 新增自检端点

**文件**：`server/index.mjs`

在 `app.get("/api/config", ...)` 附近插入：

```js
// 启动时和按需自检：确认 apiBaseUrl 可用且没有 Cloudflare 挑战。
// 这是「服务端驱动流水线」的前提，前提不成立时流水线不能启用。
let lastSelfTest = null;

async function runEmosSelfTest() {
  const cfg = loadConfig();
  const host = cfg.apiBaseUrl || cfg.uploadApiBaseUrl || "";
  const result = { ok: false, host, status: 0, cloudflare: false, message: "", checkedAt: new Date().toISOString() };
  if (!getEffectiveToken(cfg)) {
    result.message = "尚未登录，无法自检";
    lastSelfTest = result;
    return result;
  }
  try {
    const response = await emosFetch(cfg, "/api/video/list?page=1&page_size=1");
    result.status = response.status;
    const contentType = response.headers.get("content-type") || "";
    const text = await response.text();
    if (isCloudflareChallenge(text, contentType)) {
      result.cloudflare = true;
      result.message = "命中 Cloudflare 挑战，服务端驱动流水线不可用";
    } else if (!response.ok) {
      result.message = "HTTP " + response.status;
    } else {
      result.ok = true;
      result.message = "连通正常";
    }
  } catch (e) {
    result.message = e.message;
  }
  lastSelfTest = result;
  return result;
}

app.get("/api/emos/selftest", async (req, res) => {
  res.json(await runEmosSelfTest());
});
```

并在服务启动处（`app.listen(...)` 的回调里）加一次调用：
```js
  runEmosSelfTest().then((r) => {
    console.log("EMOS 自检:", r.ok ? "通过 · " + r.host : "失败 · " + r.message);
  });
```

> `isCloudflareChallenge` 和 `getEffectiveToken` 在该文件中都已存在，无需新增。

### ✅ A 组验证（闸门）

```bash
node --check server/index.mjs
npm start &
sleep 3
curl -s http://127.0.0.1:3000/api/emos/selftest
```

**必须返回 `"ok": true` 且 `"cloudflare": false`。**

- 若返回 `"cloudflare": true` → **立即停止，报告结果**。说明 `api.emos.best` 前提不成立，本任务书剩余部分全部作废。
- 若返回「尚未登录」→ 先在页面上登录，再重跑一次自检。

---

# B 组：串行上传（修复现有缺陷）

## B0. 问题

`runManagedUploadJob()` 在两处被**直接调用**，没有任何并发控制：

1. `server/index.mjs:1968` —— `/api/downloads/upload` 入队即跑
2. `server/index.mjs:350` —— 重启恢复时**在 for 循环里逐个直接调**

也就是说重启时有 N 个 `queued` 任务，就会同时发起 N 路上传。这与「上传仅允许单个任务，多条排队等待」直接冲突。

## B1. 新增串行 runner

**文件**：`server/index.mjs`

在 `runManagedUploadJob()` 函数**之后**插入：

```js
// 上传严格串行：任意时刻只有一路上传在跑，其余排队。
// enqueueManagedUpload 返回的 Promise 在该任务跑完（成功或失败）后 resolve。
const managedUploadQueue = [];
let managedUploadRunning = false;

function enqueueManagedUpload(jobId) {
  return new Promise((resolve) => {
    managedUploadQueue.push({ jobId, resolve });
    startManagedUploadRunner();
  });
}

async function startManagedUploadRunner() {
  if (managedUploadRunning) return;
  managedUploadRunning = true;
  try {
    while (managedUploadQueue.length) {
      const entry = managedUploadQueue.shift();
      // runManagedUploadJob 内部已捕获所有异常并写入 job.status，不会抛出
      await runManagedUploadJob(entry.jobId);
      entry.resolve(managedUploadJobs.get(entry.jobId) || null);
    }
  } finally {
    managedUploadRunning = false;
  }
}
```

## B2. 两处调用点改为入队

**定位锚点 1**（在 `restoreManagedUploadJobs()` 内）：
```js
      if (["queued", "uploading"].includes(job.status)) {
        managedUploadByPath.set(job.relativePath.toLowerCase(), job.id);
        job.status = "queued";
        job.error = "";
        runManagedUploadJob(job.id);
      }
```

改为：
```js
      if (["queued", "uploading"].includes(job.status)) {
        managedUploadByPath.set(job.relativePath.toLowerCase(), job.id);
        job.status = "queued";
        job.error = "";
        enqueueManagedUpload(job.id);
      }
```

**定位锚点 2**（在 `app.post("/api/downloads/upload", ...)` 内）：
```js
    saveManagedUploadJobs();
    runManagedUploadJob(job.id);
    res.json({ ok: true, job: getManagedUploadPublic(job) });
```

改为：
```js
    saveManagedUploadJobs();
    enqueueManagedUpload(job.id);
    res.json({ ok: true, job: getManagedUploadPublic(job) });
```

## B3. 抽出 job 构造函数（供 D 组复用）

`/api/downloads/upload` 里构造 job 的那一大行需要被流水线复用。抽出来：

**定位锚点**：
```js
    const job = { id: randomUUID(), relativePath, name: basename(fullPath), itemType, itemId, storage: String(req.body?.storage || "auto"), uploadOnly: req.body?.uploadOnly === true, uploadToken,
```

在 `app.post("/api/downloads/upload", ...)` **之前**新增：

```js
// 构造并登记一个本地上传任务。endpoint 和服务端流水线共用。
function createManagedUploadJob(cfg, { relativePath, fullPath, itemType, itemId, storage, uploadOnly, deleteAfterSuccess, uploadToken = null }) {
  const job = {
    id: randomUUID(),
    relativePath,
    name: basename(fullPath),
    itemType,
    itemId,
    storage: String(storage || "auto"),
    uploadOnly: uploadOnly === true,
    uploadToken,
    deleteAfterSuccess: deleteAfterSuccess !== false && cfg.aria2DeleteAfterUpload !== false,
    status: "queued",
    progress: 0,
    error: "",
    deleted: false,
    fileId: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  managedUploadJobs.set(job.id, job);
  managedUploadByPath.set(relativePath.toLowerCase(), job.id);
  saveManagedUploadJobs();
  return job;
}
```

然后把 endpoint 里那一整行 `const job = {...}` + 随后的 `managedUploadJobs.set` / `managedUploadByPath.set` / `saveManagedUploadJobs()` 替换为一次 `createManagedUploadJob(...)` 调用，保持原有的参数取值（`req.body?.storage`、`req.body?.uploadOnly === true`、`req.body?.deleteAfterSuccess !== false`、`uploadToken`）。

### ✅ B 组验证

```bash
node --check server/index.mjs
```

启动服务，在下载目录放 3 个以上视频，从页面把它们都加入队列并开始上传，然后反复执行：

```bash
curl -s http://127.0.0.1:3000/api/downloads/uploads | \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    const n=JSON.parse(s).jobs.filter(x=>x.status==='uploading').length;
    console.log('并发上传数:',n, n<=1?'OK':'!!! 违反串行');})"
```

**`uploading` 数量必须恒为 0 或 1。**

---

# C 组：移植识别逻辑到服务端

## C0. 要移植什么

识别 = 从文件名解析出剧名/季/集 → 搜 EMOS 片库 → 定位到具体的 `ve-xxx`（剧集）或 `vl-xxx`（电影）。

这套逻辑现在**只存在于 `src/app.js`**：

| 函数 | 参考行号 | 性质 |
| --- | --- | --- |
| `parsePlainId` | 2526 | 纯函数 |
| `normalizeForCompare` | 2532 | 纯函数 |
| `parseUploadFileName` | 2536 | 纯函数 |
| `searchVideos` | 2644 | 需要网络 |
| `autoMatchQueueItem` | 2664 | 需要网络 |
| `fetchEpisodes` | 2693 | 需要网络 + 缓存 |
| `findEpisodeMatch` | 2704 | 纯函数 |

> ⚠️ **原样移植，不要改进算法**。`parseUploadFileName` 决定了重命名格式（`真相捕捉-s02e01.mkv`）能否被识别回去。前端已验证这套逻辑能解析出 `{season:2, episode:1, searchTitle:"真相捕捉"}`，服务端必须产出完全相同的结果。

## C1. 新建 `server/identify.mjs`

用工厂函数注入 `emosJson`，避免与 `server/index.mjs` 循环 import。纯函数独立导出，供断言脚本零副作用调用。

```js
// 上传目标识别。逻辑与 src/app.js 中的同名函数保持一致，改动时两边必须同步。
// 纯函数独立导出，供 scripts/check-identify.mjs 断言。

const EPISODE_CACHE_TTL_MS = 10 * 60 * 1000;

export function parsePlainId(value) {
  // ↓ 从 src/app.js 原样搬运
}

export function normalizeForCompare(text) {
  // ↓ 从 src/app.js 原样搬运
}

export function parseUploadFileName(fileName) {
  // ↓ 从 src/app.js 原样搬运
}

export function findEpisodeMatch(episodes, parsed) {
  // ↓ 从 src/app.js 原样搬运
}

export function createIdentifier(emosJson) {
  // 长跑进程必须有 TTL，否则会一直用到陈旧的剧集列表
  const episodeCache = new Map();

  async function searchVideos(cfg, query, type = "", pageSize = 8) {
    const params = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_media: "" });
    if (type) params.set("type", type);
    const data = await emosJson(cfg, "/api/video/list?" + params.toString());
    return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  }

  async function fetchEpisodes(cfg, videoId) {
    const id = parsePlainId(videoId);
    if (!id) return [];
    const cached = episodeCache.get(id);
    if (cached && Date.now() - cached.at < EPISODE_CACHE_TTL_MS) return cached.episodes;
    const data = await emosJson(cfg, `/api/video/${encodeURIComponent(id)}/episode?season_number`);
    const episodes = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    episodeCache.set(id, { at: Date.now(), episodes });
    return episodes;
  }

  // 返回 { itemType, itemId, label, confidence } 或 null（识别不出，交人工）
  async function identifyFile(cfg, fileName) {
    const parsed = parseUploadFileName(fileName);

    // 文件名里直接写了 ve-123 / vl-456
    if (parsed.directTarget) {
      return { ...parsed.directTarget, label: "文件名中的目标编号", confidence: "high", parsed };
    }
    if (!parsed.searchTitle) return null;

    const videos = await searchVideos(cfg, parsed.searchTitle, "", 8);
    if (!videos.length) return null;

    const normalizedQuery = normalizeForCompare(parsed.searchTitle);
    const exact = videos.find((v) => normalizeForCompare(v.video_title) === normalizedQuery);

    if (parsed.episode) {
      const tv = (exact?.video_type === "tv" ? exact : null) || videos.find((v) => v.video_type === "tv");
      if (!tv) return null;
      const episodes = await fetchEpisodes(cfg, tv.video_id);
      const match = findEpisodeMatch(episodes, parsed);
      if (!match) return null;
      const itemId = parsePlainId(match.item_id) || parsePlainId(match.episode_id);
      if (!itemId) return null;
      return { itemType: "ve", itemId, label: tv.video_title || "电视剧", confidence: "high", parsed };
    }

    const candidate = exact || (videos.length === 1 ? videos[0] : null);
    if (candidate?.video_type === "movie") {
      const itemId = parsePlainId(candidate.item_id) || parsePlainId(candidate.video_id);
      if (!itemId) return null;
      return { itemType: "vl", itemId, label: candidate.video_title || "电影", confidence: exact ? "high" : "medium", parsed };
    }
    return null;
  }

  return { identifyFile, searchVideos, fetchEpisodes };
}
```

> **注意 `searchVideos` 的差异**：前端版本在 `/api/video/list` 无结果时还有后备检索分支（见 `src/app.js:2644` 之后）。如果那里确实有后备逻辑，一并移植；如果只是直接返回，就按上面写。**照着实际代码搬，不要臆测。**

## C2. 在 `server/index.mjs` 里接入

在 import 区加：
```js
import { createIdentifier } from "./identify.mjs";
```

在 `emosJson` 定义**之后**加：
```js
const identifier = createIdentifier(emosJson);
```

### ✅ C 组验证

新建 `scripts/check-identify.mjs`：

```js
import { parseUploadFileName } from "../server/identify.mjs";

const cases = [
  { file: "真相捕捉-s02e01.mkv", expect: { season: 2, episode: 1, searchTitle: "真相捕捉" } },
  { file: "真相捕捉-s02e12.mkv", expect: { season: 2, episode: 12, searchTitle: "真相捕捉" } },
  { file: "The.Capture.S02E03.1080p.WEB-DL.mkv", expect: { season: 2, episode: 3 } },
  { file: "ve-12345.mkv", expectDirect: { itemType: "ve", itemId: 12345 } },
];

let failed = 0;
for (const c of cases) {
  const r = parseUploadFileName(c.file);
  let ok = true;
  if (c.expectDirect) {
    ok = r.directTarget?.itemType === c.expectDirect.itemType && r.directTarget?.itemId === c.expectDirect.itemId;
  } else {
    for (const [k, v] of Object.entries(c.expect)) if (r[k] !== v) ok = false;
  }
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + c.file + "\n      " + JSON.stringify({ season: r.season, episode: r.episode, searchTitle: r.searchTitle, directTarget: r.directTarget }));
}
console.log(failed ? `\n${failed} 个失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
```

```bash
node --check server/identify.mjs
node scripts/check-identify.mjs
```

**必须全部通过。** 第 1 个用例失败说明移植时改动了逻辑，回头逐字比对 `src/app.js` 的原版。

---

# D 组：流水线状态机

## D1. 状态定义与持久化

**文件**：`server/index.mjs`

在 aria2 相关状态声明附近插入：

```js
// ---------- 服务端流水线 ----------
// 下载完成 → 识别 → 串行上传 → 保存 → 删除本地文件，全程不依赖浏览器。
const PIPELINE_FILE = join(ROOT, "data", "pipeline.json");
const PIPELINE_ITEMS_MAX = 1000;
let pipeline = { status: "idle", items: [] };
let pipelineRunning = false;

function savePipeline() {
  try {
    mkdirSync(dirname(PIPELINE_FILE), { recursive: true });
    if (pipeline.items.length > PIPELINE_ITEMS_MAX) {
      // 只裁掉已完成的历史项，未完成的一律保留
      const done = pipeline.items.filter((i) => i.stage === "done");
      const rest = pipeline.items.filter((i) => i.stage !== "done");
      pipeline.items = [...done.slice(-(PIPELINE_ITEMS_MAX - rest.length)), ...rest];
    }
    const tmp = PIPELINE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(pipeline, null, 2), "utf8");
    renameSync(tmp, PIPELINE_FILE);
  } catch (e) {
    console.error("保存流水线失败:", e.message);
  }
}

function restorePipeline() {
  try {
    if (!existsSync(PIPELINE_FILE)) return;
    const raw = JSON.parse(readFileSync(PIPELINE_FILE, "utf8").replace(/^﻿/, ""));
    if (!raw || !Array.isArray(raw.items)) return;
    // 进程已死，uploading 的任务没跑完，退回上一阶段重排队
    for (const item of raw.items) {
      if (item.stage === "uploading") item.stage = "identified";
    }
    pipeline = { status: raw.status === "auth_required" ? "auth_required" : "idle", items: raw.items };
    savePipeline();
    if (pipeline.status !== "auth_required") runPipeline();
  } catch (e) {
    console.error("恢复流水线失败:", e.message);
  }
}

function addPipelineItem(relativePath, name) {
  const key = String(relativePath || "").toLowerCase();
  if (!key) return null;
  const existing = pipeline.items.find((i) => i.relativePath.toLowerCase() === key && i.stage !== "done");
  if (existing) return existing;
  const item = {
    id: randomUUID(),
    relativePath,
    name: name || basename(relativePath),
    stage: "pending_identify",
    target: null,
    error: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  pipeline.items.push(item);
  savePipeline();
  return item;
}

function setPipelineItemStage(item, stage, patch = {}) {
  Object.assign(item, patch, { stage, updatedAt: new Date().toISOString() });
  savePipeline();
}

function getPipelinePublic() {
  const counts = { pending_identify: 0, identified: 0, uploading: 0, done: 0, needs_manual: 0, failed: 0 };
  for (const item of pipeline.items) if (counts[item.stage] !== undefined) counts[item.stage]++;
  return {
    status: pipeline.status,
    counts,
    items: pipeline.items.map(({ id, relativePath, name, stage, target, error, updatedAt }) =>
      ({ id, relativePath, name, stage, target, error, updatedAt })),
  };
}
```

并在服务启动处调用 `restorePipeline();`（放在 `restoreAria2Queue()` 旁边）。

## D2. 驱动器

```js
// 单例驱动：每轮先做完所有识别，再串行上传。识别失败的项旁路，不阻塞后续。
async function runPipeline() {
  if (pipelineRunning) return;
  const cfg = loadConfig();
  if (cfg.pipelineEnabled === false) return;
  if (pipeline.status === "auth_required") return;
  pipelineRunning = true;
  pipeline.status = "running";
  const batch = { success: 0, manual: 0, failed: 0 };
  try {
    while (true) {
      if (pipeline.status === "auth_required") break;

      const toIdentify = pipeline.items.find((i) => i.stage === "pending_identify");
      if (toIdentify) {
        try {
          const target = await identifier.identifyFile(cfg, toIdentify.name);
          if (target) {
            setPipelineItemStage(toIdentify, "identified", { target, error: "" });
          } else {
            setPipelineItemStage(toIdentify, "needs_manual", { error: "未能自动识别上传目标" });
            batch.manual++;
          }
        } catch (e) {
          if (e?.authFailed) { haltPipelineForAuth(cfg, e.message); break; }
          setPipelineItemStage(toIdentify, "needs_manual", { error: e.message });
          batch.manual++;
        }
        continue;
      }

      const toUpload = pipeline.items.find((i) => i.stage === "identified");
      if (!toUpload) break;

      setPipelineItemStage(toUpload, "uploading", { error: "" });
      try {
        const { fullPath } = resolveManagedDownloadFile(cfg, toUpload.relativePath);
        // uploadOnly: false → 让服务端自己完成 save + 删除本地文件
        const job = createManagedUploadJob(cfg, {
          relativePath: toUpload.relativePath,
          fullPath,
          itemType: toUpload.target.itemType,
          itemId: toUpload.target.itemId,
          storage: cfg.pipelineStorage || FIXED_UPLOAD_STORAGE,
          uploadOnly: false,
          deleteAfterSuccess: cfg.aria2DeleteAfterUpload !== false,
        });
        const finished = await enqueueManagedUpload(job.id);
        if (finished?.status === "success") {
          setPipelineItemStage(toUpload, "done", { error: "" });
          batch.success++;
        } else {
          const message = finished?.error || "上传失败";
          if (/401|403|登录|token/i.test(message)) { haltPipelineForAuth(cfg, message); break; }
          setPipelineItemStage(toUpload, "failed", { error: message });
          batch.failed++;
        }
      } catch (e) {
        if (e?.authFailed) { haltPipelineForAuth(cfg, e.message); break; }
        setPipelineItemStage(toUpload, "failed", { error: e.message });
        batch.failed++;
      }
    }
  } finally {
    pipelineRunning = false;
    if (pipeline.status === "running") pipeline.status = "idle";
    savePipeline();
    // 批次汇总只在真的处理过东西时推送，识别失败合并成一条，避免刷屏
    if (batch.success || batch.manual || batch.failed) {
      notifyTelegram(cfg, `流水线批次结束：成功 ${batch.success} · 需人工 ${batch.manual} · 失败 ${batch.failed}`);
    }
  }
}
```

## D3. 下载完成直接进流水线

**文件**：`server/index.mjs`　**定位锚点**（在 `runAria2Task()` 内）：
```js
          Object.assign(activeItem, { status: "success", progress: 100, localPath: finalPath, name: basename(finalPath), path: basename(finalPath) });
          await triggerDownloadDirectoryScan("download-complete").catch(() => null);
```

改为：
```js
          Object.assign(activeItem, { status: "success", progress: 100, localPath: finalPath, name: basename(finalPath), path: basename(finalPath) });
          await triggerDownloadDirectoryScan("download-complete").catch(() => null);
          if (cfg.pipelineEnabled !== false) {
            const rel = relative(outputDir, finalPath).replace(/\\/g, "/");
            addPipelineItem(rel, basename(finalPath));
            runPipeline();
          }
```

> 不要 `await runPipeline()` —— 下载循环不能被上传阻塞，两者要并行推进。

## D4. 配置项与接口

### D4.1 `pipelineEnabled`

- `loadConfig()` defaults 加 `pipelineEnabled: true,`
- `getAria2ConfigPublic()` 加 `pipelineEnabled: cfg.pipelineEnabled !== false,`
- `/api/aria2/config` 的 `saveConfig({...})` 加 `pipelineEnabled: body.pipelineEnabled !== false,`

### D4.2 三个端点

```js
app.get("/api/pipeline/status", (req, res) => {
  res.json(getPipelinePublic());
});

// 人工为识别失败项指定目标，指定后自动接回队列
app.post("/api/pipeline/:id/target", (req, res) => {
  const item = pipeline.items.find((i) => i.id === req.params.id);
  if (!item) return res.status(404).json({ error: "流水线项不存在" });
  const itemType = String(req.body?.itemType || "").toLowerCase();
  const itemId = Number(req.body?.itemId);
  if (!/^(?:vl|ve|vp)$/.test(itemType) || !Number.isFinite(itemId) || itemId <= 0) {
    return res.status(400).json({ error: "上传目标无效" });
  }
  setPipelineItemStage(item, "identified", { target: { itemType, itemId, label: String(req.body?.label || "手动指定"), confidence: "manual" }, error: "" });
  runPipeline();
  res.json({ ok: true, item });
});

app.post("/api/pipeline/resume", async (req, res) => {
  const check = await runEmosSelfTest();
  if (!check.ok) return res.status(503).json({ error: "EMOS 连通性自检未通过：" + check.message, selftest: check });
  pipeline.status = "idle";
  savePipeline();
  runPipeline();
  res.json({ ok: true, status: pipeline.status });
});
```

### ✅ D 组验证

```bash
node --check server/index.mjs
curl -s http://127.0.0.1:3000/api/pipeline/status
```

---

# E 组：token 失效暂停 + Telegram 通知

## E1. 给 `emosJson` 打认证失败标记

**文件**：`server/index.mjs`　**定位锚点**：
```js
  if (isCloudflareChallenge(text, contentType)) {
    throw new Error(CLOUDFLARE_CHALLENGE_MESSAGE);
  }
```

改为：
```js
  if (isCloudflareChallenge(text, contentType)) {
    const error = new Error(CLOUDFLARE_CHALLENGE_MESSAGE);
    error.authFailed = true;
    throw error;
  }
```

**定位锚点 2**（同函数内的非 ok 分支）：
```js
  if (!r.ok) {
    const message = data?.message || data?.error || text || `HTTP ${r.status}`;
    throw new Error(String(message).slice(0, 500));
  }
```

改为：
```js
  if (!r.ok) {
    const message = data?.message || data?.error || text || `HTTP ${r.status}`;
    const error = new Error(String(message).slice(0, 500));
    if (r.status === 401 || r.status === 403) error.authFailed = true;
    throw error;
  }
```

## E2. 暂停函数

```js
// token 失效时停住整条流水线：保留所有队列项、不删任何本地文件，等人重新登录。
function haltPipelineForAuth(cfg, message) {
  pipeline.status = "auth_required";
  savePipeline();
  notifyTelegram(cfg, "⚠️ EMOS 登录已失效，流水线已暂停。\n原因：" + String(message || "").slice(0, 200) + "\n请重新登录后恢复。");
}
```

## E3. 登录后自动恢复

**定位锚点**：`app.post("/api/login/token", ...)` 内保存 token 成功之后。

加：
```js
  if (pipeline.status === "auth_required") {
    runEmosSelfTest().then((check) => {
      if (!check.ok) return;
      pipeline.status = "idle";
      savePipeline();
      runPipeline();
    });
  }
```

## E4. Telegram 通知 helper

项目已有完整的 Bot 基础设施：`telegramApi(cfg, method, body)`、`normalizeTelegramUserIds(value)`。Telegram 私聊的 `chat_id` 等于 user id，所以白名单里的 ID 可以直接当收件人。

在 `telegramApi` 定义**之后**插入：

```js
// 主动推送给白名单用户。未配置 Bot 或发送失败一律静默——通知不能影响流水线。
async function notifyTelegram(cfg, text) {
  if (!cfg.telegramBotToken) return;
  const recipients = normalizeTelegramUserIds(cfg.telegramAllowedUserIds);
  if (!recipients.length) return;
  for (const chatId of recipients) {
    try {
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: clipText(text) });
    } catch { /* 静默 */ }
  }
}
```

> `clipText` 在该文件中已存在（用于截断超长消息），直接复用。

### ✅ E 组验证

```bash
node --check server/index.mjs
```

把 `data/auth-token.json` 里的 token 改成无效值，触发一次流水线：
```bash
curl -s http://127.0.0.1:3000/api/pipeline/status
```
`status` 应变为 `auth_required`，且下载目录里**一个文件都没被删**。配置了 Telegram Bot 的话应收到告警。

---

# F 组：前端降级为控制台

## F0. 核心原则

**服务端流水线开启时，前端不能再自动识别/上传** —— 否则两边会抢同一个本地文件，导致重复上传或删除竞态。

前端保留的能力：看状态、为识别失败项指定目标、手工选本地文件上传（旁路）。

## F1. 删除浏览器驱动逻辑

**文件**：`src/app.js`　删除或改造以下几处：

| 定位锚点 | 处理 |
| --- | --- |
| `async function pumpAutoUpload() {` 整个函数 | **删除** |
| `let autoPilot = { enabled: false, pumping: false };` | **删除**（连同 `AUTO_PILOT_KEY`） |
| `function initAutoPilot() {` / `function applyAutoPilotUi() {` | **删除** |
| `if (autoPilot.enabled) pumpAutoUpload();`（在 `setItemTarget` 内） | **删除该行** |
| `renderAria2Task` 内 `.then((data) => { if (!autoPilot.enabled ...` 那段自动入队 | **删除回调体**，保留 `scanDownloadDirectory({ silent: true, reason: "download-complete" });` |
| `function renderAutoPilotStats() {` | 改造为 F3 的流水线面板渲染 |
| `if (autoPilot.enabled && quarkState.files.length) await startQuarkTask();`（在 `parseQuarkShare` 内） | **保留**，但条件改为读服务端的 `pipelineEnabled`（见 F2） |

## F2. 开关改为读写服务端配置

`#auto-pilot` 复选框不再用 localStorage，改为：

- 读：`loadAria2Config()` 拿到的 `data.pipelineEnabled` → `$("auto-pilot").checked = data.pipelineEnabled !== false`
- 写：`getAria2FormConfig()` 里加 `pipelineEnabled: $("auto-pilot").checked`

同时新增一个模块级变量缓存它，供 `parseQuarkShare` 判断是否自动开始下载：
```js
let pipelineEnabled = true;
```
在 `renderAria2Config(data)` 里同步：`pipelineEnabled = data.pipelineEnabled !== false;`

**文案要改**：`src/index.html` 里 `#auto-pilot` 旁边那段说明现在是错的（写着「需保持本页面打开」）。改为：

```html
          <p class="form-hint">粘贴链接后由服务端接管全流程，<strong>关闭浏览器也会继续处理下一个文件</strong>。识别失败的文件会保留在本地等待人工指定目标。</p>
```

## F3. 流水线面板

在上传页 aria2 面板顶部（原 `#auto-pilot-stats` 位置）渲染服务端状态，轮询 `GET /api/pipeline/status`：

```js
async function loadPipelineStatus() {
  try {
    const r = await fetch("/api/pipeline/status");
    const data = await readJsonResponse(r, "读取流水线状态失败");
    renderPipeline(data);
  } catch { /* 忽略，下一轮再试 */ }
}

function renderPipeline(data) {
  const box = $("auto-pilot-stats");
  if (!box) return;
  const c = data.counts || {};
  const authRequired = data.status === "auth_required";
  box.innerHTML = [
    authRequired ? '<span class="is-blocked" data-pipeline-resume="1">⚠️ 登录失效，点此恢复</span>' : '',
    '<span>待识别 <b>' + (c.pending_identify || 0) + '</b></span>',
    '<span>待上传 <b>' + (c.identified || 0) + '</b></span>',
    '<span>' + (c.uploading ? "上传中" : "空闲") + '</span>',
    '<span>已完成 <b>' + (c.done || 0) + '</b></span>',
    c.needs_manual ? '<span class="is-blocked" data-pipeline-manual="1">需人工 <b>' + c.needs_manual + '</b></span>' : '',
    c.failed ? '<span class="is-blocked">失败 <b>' + c.failed + '</b></span>' : '',
  ].filter(Boolean).join("");
  box.classList.remove("hidden");
  pipelineState.items = Array.isArray(data.items) ? data.items : [];
}
```

配套：
- 新增 `let pipelineState = { items: [] };`
- 进上传页时启动轮询（复用 `beginAria2TaskPolling` 的降频思路：`document.hidden` 时 5s，否则 2s），离开页面时清掉。
- 点「⚠️ 登录失效」→ `POST /api/pipeline/resume`。
- 点「需人工」→ 列出 `stage === "needs_manual"` 的项，选一个后复用现有的 `#target-modal` 选目标 → `POST /api/pipeline/:id/target`。

> **复用提示**：`openTargetModal(itemId)` 目前是针对前端 `uploadItems` 的。给它加一个「流水线模式」分支，或新写一个薄封装，选中目标后调 `/api/pipeline/:id/target` 而不是 `setItemTarget()`。**不要复制整个弹窗逻辑。**

### ✅ F 组验证

```bash
node --check src/app.js
grep -n "pumpAutoUpload\|autoPilot" src/app.js && echo "!!! 未清理干净" || echo "浏览器驱动逻辑已删除"
```

---

# G 组：端到端验证

## G1. 语法与静态检查

```bash
node --check src/app.js
node --check server/index.mjs
node --check server/identify.mjs
node scripts/check-identify.mjs
node scripts/check-rename.mjs
```

## G2. 关浏览器端到端（本任务的核心验收）

1. 打开页面，确认流水线开关为开。
2. 粘贴一个含 **≥3 个视频**的目录链接，确认下载开始。
3. **完全关闭浏览器进程**（不是切后台标签页，是退出浏览器）。
4. 等待若干分钟，用命令行观察：
   ```bash
   curl -s http://127.0.0.1:3000/api/pipeline/status
   ls -la data/aria2-downloads/
   ```
5. **预期**：`done` 计数持续增长；成功上传的文件已从下载目录消失；任意时刻 `uploading` ≤ 1。
6. 重新打开页面 → 流水线面板显示的状态与命令行一致。

## G3. 中断恢复

- 上传进行中重启服务（Ctrl+C 后 `npm start`）→ 恢复后原 `uploading` 项应回到 `identified` 重新排队，**不出现并发**。
- 把 `data/auth-token.json` 改成无效值 → 流水线停在 `auth_required`、**本地文件一个都没删**、Telegram 收到告警；重新登录后自动恢复。

## G4. 识别失败旁路

放一个识别不出的文件（如 `unknown.mkv`）到下载目录并加入流水线 → 应停在 `needs_manual`、本地文件保留、**不阻塞**后续文件继续上传；批次结束时 Telegram 收到一条**合并**通知（不是每个文件一条）。

在页面上为它手动指定目标 → 应自动接回队列并在轮到它时上传。

---

## 交付要求

- 每组改完先跑该组验证，通过再进入下一组。
- **A 组不通过就停止**，不要继续做 B–G。
- 报告时如实说明：哪些验证通过、哪些失败、哪些步骤未完成。**不要在验证未通过时声称完成。**
- 如果发现本文件的描述与实际代码不符（定位锚点找不到、行号严重偏离），**停下来说明差异**，不要自行猜测改法。
- C 组移植识别逻辑时若发现 `src/app.js` 的实际实现与本文档的描述有出入，**以实际代码为准**并说明差异，不要按文档臆测。
