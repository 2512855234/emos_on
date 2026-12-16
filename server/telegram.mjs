import { randomBytes } from "node:crypto";
import { checkAlistInboxHealth } from "./alist.mjs";
import { createLoginSession } from "./callback.mjs";
import {
  getAlistInboxUrl,
  getEffectiveToken,
  getPublicCallbackBaseUrl,
  getQuarkCookie,
  getQuarkSaveFolderId,
  isTelegramAllowed,
  loadConfig,
  normalizeTelegramUserIds,
  saveAuthToken,
} from "./config.mjs";
import {
  clearInactiveDownloads,
  enqueueDownloadLinks,
  getAria2Status,
  getDownloadStatusSummary,
  getQbittorrentStatus,
  pauseDownloadQueue,
  resetAlistInboxSeen,
  resumeDownloadQueue,
  syncAlistInbox,
} from "./downloader.mjs";
import {
  addVideoToWatch,
  checkSignStatus,
  deleteWatch,
  getWatchById,
  listWatches,
  listWatchVideos,
  removeVideoFromWatch,
  runEmosSelfTest,
  saveWatch,
  searchLibraryVideos,
  searchWatchAvailableVideos,
  toggleWatchSubscribe,
} from "./emos.mjs";
import { parsePlainId } from "./identify.mjs";
import {
  clearDoneUploadItems,
  deleteUploadQueueItem,
  getManualUploadItems,
  getUploadQueueItemById,
  getUploadQueuePublic,
  identifier,
  renameUploadQueueItem,
  resumeUploadQueueAfterAuth,
  retryAllFailedUploadItems,
  retryUploadQueueItem,
  setManualUploadTarget,
} from "./upload-queue.mjs";

const TG_API_TIMEOUT_MS = 15000;
const TG_POLL_TIMEOUT_SEC = 25;
const TG_POLL_FETCH_TIMEOUT_MS = 40000;
const CB_TTL_MS = 60 * 60 * 1000;
const CB_MAX_SIZE = 2000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const WATCH_PAGE_SIZE = 8;
const VIDEO_PAGE_SIZE = 8;

const telegramPoller = {
  running: false,
  stopping: false,
  offset: 0,
  lastError: "",
  abortController: null,
};

// callback_data 短键存储，避免超过 Telegram 64 字节限制
const cbStore = new Map();
// 每用户的多步文本输入上下文
const pendingInputs = new Map();

function putCb(payload) {
  const now = Date.now();
  if (cbStore.size >= CB_MAX_SIZE) {
    for (const [k, v] of cbStore) {
      if (now - v.at > CB_TTL_MS || cbStore.size >= CB_MAX_SIZE) cbStore.delete(k);
      if (cbStore.size < CB_MAX_SIZE * 0.8) break;
    }
  }
  const key = randomBytes(5).toString("base64url");
  cbStore.set(key, { ...payload, at: now });
  return `k:${key}`;
}

function getCb(data) {
  if (!String(data || "").startsWith("k:")) return null;
  const key = data.slice(2);
  const entry = cbStore.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CB_TTL_MS) {
    cbStore.delete(key);
    return null;
  }
  return entry;
}

function setPendingInput(userId, context) {
  pendingInputs.set(String(userId), { ...context, at: Date.now() });
}

function getPendingInput(userId) {
  const key = String(userId);
  const entry = pendingInputs.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > PENDING_TTL_MS) {
    pendingInputs.delete(key);
    return null;
  }
  return entry;
}

function clearPendingInput(userId) {
  pendingInputs.delete(String(userId));
}

function clipText(text, max = 3900) {
  const value = String(text || "");
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, idx)).toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

function getTelegramApiBase(cfg) {
  if (!cfg.telegramBotToken) throw new Error("未配置 Telegram Bot Token");
  return `https://api.telegram.org/bot${cfg.telegramBotToken}`;
}

export async function telegramApi(cfg, method, body = {}) {
  const r = await fetch(`${getTelegramApiBase(cfg)}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TG_API_TIMEOUT_MS),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) {
    throw new Error(data.description || `Telegram ${method} HTTP ${r.status}`);
  }
  return data.result;
}

async function safeEditMessage(cfg, chatId, messageId, text, replyMarkup = undefined) {
  const payload = { chat_id: chatId, message_id: messageId, text: clipText(text) };
  if (replyMarkup !== undefined) payload.reply_markup = replyMarkup;
  try {
    await telegramApi(cfg, "editMessageText", payload);
  } catch (e) {
    if (/message is not modified/i.test(String(e?.message || ""))) return;
    throw e;
  }
}

export async function notifyTelegram(cfg, text, replyMarkup = undefined) {
  const current = cfg || loadConfig();
  if (!current.telegramBotToken) return;
  const recipients = normalizeTelegramUserIds(current.telegramAllowedUserIds);
  if (!recipients.length) return;
  for (const chatId of recipients) {
    try {
      const payload = { chat_id: chatId, text: clipText(text) };
      if (replyMarkup) payload.reply_markup = replyMarkup;
      await telegramApi(current, "sendMessage", payload);
    } catch {
      /* 通知失败静默，不阻断队列 */
    }
  }
}

export async function notifyUploadQueueEvent(event) {
  const cfg = loadConfig();
  if (event?.type === "auth_required") {
    await notifyTelegram(
      cfg,
      `⚠️ EMOS 登录已失效，自动上传队列已暂停。\n原因：${event.message}\n\n请发送 /login 获取快捷登录链接，或直接发送 /token <新Token> 恢复。`
    );
    return;
  }
  if (event?.type === "batch_done" && event.batch) {
    const { success, manual, failed } = event.batch;
    const text = `📦 自动上传完成：成功 ${success} · 需人工 ${manual} · 失败 ${failed}`;
    const markup =
      manual || failed
        ? { inline_keyboard: [[{ text: "🛠 处理异常/未识别项", callback_data: "mn:list" }]] }
        : undefined;
    await notifyTelegram(cfg, text, markup);
  }
}

export async function notifyInboxSynced({ added, items = [] }) {
  const cfg = loadConfig();
  const names = items.slice(0, 8).map((item) => `• ${item.name}`).join("\n");
  const text = `📥 AList 收件箱发现 ${added} 个新视频，已自动加入队列：\n${names}${items.length > 8 ? `\n…等共 ${items.length} 项` : ""}`;
  await notifyTelegram(cfg, text);
}

export async function syncTelegramCommands(cfg) {
  if (!cfg.telegramBotToken) return;
  try {
    await telegramApi(cfg, "setMyCommands", {
      commands: [
        { command: "dl", description: "投递夸克分享 / 直链 / AList / PT 自动下载上传" },
        { command: "sync", description: "扫描 AList 固定收件箱并自动入队下载上传" },
        { command: "status", description: "查看下载与自动上传队列状态" },
        { command: "manual", description: "处理未识别或上传失败的文件" },
        { command: "watch", description: "片单管理（浏览/订阅/新建/编辑/增删片）" },
        { command: "add", description: "搜索影视并快速加入片单" },
        { command: "login", description: "生成 EMOS 快捷登录回调链接" },
        { command: "token", description: "直接更新 EMOS Token 并恢复队列" },
        { command: "check", description: "自检 EMOS、aria2、qBittorrent 连通性" },
        { command: "config", description: "查看当前运行配置（脱敏）" },
        { command: "id", description: "查看你的 Telegram user id" },
        { command: "help", description: "查看全部命令说明" },
      ],
    });
  } catch {
    /* 静默 */
  }
}

async function telegramGetUpdates(cfg) {
  const params = new URLSearchParams({
    timeout: String(TG_POLL_TIMEOUT_SEC),
    allowed_updates: JSON.stringify(["message", "callback_query"]),
  });
  if (telegramPoller.offset) params.set("offset", String(telegramPoller.offset));
  const ac = new AbortController();
  telegramPoller.abortController = ac;
  const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(TG_POLL_FETCH_TIMEOUT_MS)]);
  try {
    const r = await fetch(`${getTelegramApiBase(cfg)}/getUpdates?${params.toString()}`, { signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) {
      throw new Error(data.description || `Telegram getUpdates HTTP ${r.status}`);
    }
    return Array.isArray(data.result) ? data.result : [];
  } finally {
    if (telegramPoller.abortController === ac) telegramPoller.abortController = null;
  }
}

export function startTelegramPolling() {
  const cfg = loadConfig();
  if (!cfg.telegramPollingEnabled || !cfg.telegramBotToken) {
    telegramPoller.running = false;
    telegramPoller.stopping = false;
    return false;
  }
  if (telegramPoller.running) return true;
  telegramPoller.running = true;
  telegramPoller.stopping = false;
  telegramPoller.lastError = "";
  syncTelegramCommands(cfg);
  runTelegramPollingLoop();
  return true;
}

export function stopTelegramPolling() {
  telegramPoller.stopping = true;
  telegramPoller.running = false;
  try {
    telegramPoller.abortController?.abort();
  } catch {
    /* ignore */
  }
}

async function runTelegramPollingLoop() {
  while (telegramPoller.running && !telegramPoller.stopping) {
    const cfg = loadConfig();
    if (!cfg.telegramPollingEnabled || !cfg.telegramBotToken) break;
    try {
      const updates = await telegramGetUpdates(cfg);
      telegramPoller.lastError = "";
      for (const update of updates) {
        telegramPoller.offset = Math.max(telegramPoller.offset, Number(update.update_id || 0) + 1);
        await handleTelegramUpdate(cfg, update);
      }
    } catch (e) {
      if (telegramPoller.stopping) break;
      telegramPoller.lastError = e.message;
      console.log(`Telegram polling 错误: ${e.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  telegramPoller.running = false;
  telegramPoller.stopping = false;
}

// ---------- 文本格式化 ----------

function formatVideoLine(video, index) {
  const type = video.video_type === "movie" ? "电影" : video.video_type === "tv" ? "电视剧" : video.video_type || "-";
  const year = String(video.video_date_air || video.date_air || "").slice(0, 4) || "-";
  return `${index + 1}. ${video.video_title || "未命名"} (${type}, ${year})`;
}

function formatWatchLine(watch, index) {
  const count = watch.video_count ?? 0;
  const sub = watch.is_subscribe ? " · 已订阅" : "";
  const pub = watch.is_public === false ? " · 私有" : "";
  return `${index + 1}. ${watch.name || "未命名片单"} (${count}片${sub}${pub})`;
}

function getWatchId(watch) {
  return String(watch?.id ?? watch?.watch_id ?? watch?.subscribe_id ?? "");
}

function getVideoId(video) {
  return String(video?.video_id ?? parsePlainId(video?.item_id) ?? "");
}

function normalizeTags(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  return String(raw || "")
    .split(/[,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- 状态面板 ----------

function buildStatusView() {
  const dl = getDownloadStatusSummary();
  const up = getUploadQueuePublic();
  const lines = ["📊 EMOS 自动队列状态", ""];

  // 下载阶段
  const dlStateLabel = dl.paused ? "已暂停" : dl.counts.downloading ? "下载中" : dl.counts.queued ? "排队中" : "空闲";
  lines.push(`【下载队列】${dlStateLabel}`);
  lines.push(
    `  等待 ${dl.counts.queued} · 下载中 ${dl.counts.downloading} · 完成 ${dl.counts.success} · 失败 ${dl.counts.failed}`
  );
  if (dl.currentDownload) {
    const cur = dl.currentDownload;
    const sizeText = cur.totalLength
      ? `${formatBytes(cur.completedLength)} / ${formatBytes(cur.totalLength)}`
      : formatBytes(cur.completedLength || 0);
    lines.push(
      `  当前：${cur.file || "-"} (${cur.downloader === "qbittorrent" ? "qB" : "aria2"}) · ${sizeText} · ${formatBytes(cur.downloadSpeed || 0)}/s`
    );
  }
  if (dl.failedItems.length) {
    lines.push(`  失败示例：${dl.failedItems[0].name} (${clipText(dl.failedItems[0].error, 80)})`);
  }

  // 自动识别与上传阶段
  const upState =
    up.status === "auth_required"
      ? "⚠️ 需重新登录"
      : up.status === "running"
        ? "运行中"
        : "空闲";
  lines.push("");
  lines.push(`【自动上传队列】${upState}`);
  lines.push(
    `  待识别 ${up.counts.pending_identify} · 待上传 ${up.counts.identified} · 上传中 ${up.counts.uploading} · 已完成 ${up.counts.done}`
  );
  if (up.counts.needs_manual || up.counts.failed) {
    lines.push(`  ⚠️ 需人工 ${up.counts.needs_manual} · 上传失败 ${up.counts.failed}`);
  }
  if (up.currentUpload) {
    lines.push(`  正在上传：${up.currentUpload.name} (${up.currentUpload.progress}%)`);
  }

  const keyboard = [
    [
      { text: dl.paused ? "▶️ 恢复下载" : "⏸ 暂停下载", callback_data: dl.paused ? "st:resume" : "st:pause" },
      { text: "🔁 重试失败", callback_data: "st:retry" },
      { text: "🔄 刷新", callback_data: "st:refresh" },
    ],
    [
      { text: "🧹 清空已完成", callback_data: "st:clear" },
      { text: `🛠 异常项 (${up.counts.needs_manual + up.counts.failed})`, callback_data: "mn:list" },
    ],
  ];
  if (getAlistInboxUrl(loadConfig())) {
    keyboard.push([{ text: "📥 同步 AList 收件箱", callback_data: "st:sync" }]);
  }
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
}

// ---------- 异常 / 人工选目标交互 ----------

function buildManualListView() {
  const items = getManualUploadItems();
  if (!items.length) {
    return {
      text: "✅ 当前没有需要人工处理或上传失败的文件。",
      reply_markup: { inline_keyboard: [[{ text: "📊 查看状态", callback_data: "st:refresh" }]] },
    };
  }
  const shown = items.slice(0, 12);
  const lines = [
    `🛠 待人工处理 / 失败文件（共 ${items.length} 项${items.length > shown.length ? `，显示前 ${shown.length} 项` : ""}）：`,
    "",
    ...shown.map((it, i) => {
      const tag = it.stage === "needs_manual" ? "未识别" : "失败";
      return `${i + 1}. [${tag}] ${it.name}${it.error ? `\n   原因：${clipText(it.error, 80)}` : ""}`;
    }),
  ];
  const keyboard = shown.map((it, i) => [
    { text: clipText(`${i + 1}. ${it.name}`, 58), callback_data: putCb({ a: "mn_open", id: it.id }) },
  ]);
  keyboard.push([
    { text: "🔁 全部重试失败项", callback_data: "mn:retryall" },
    { text: "🔄 刷新", callback_data: "mn:list" },
  ]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
}

function buildManualItemView(item) {
  const targetStr = item.target ? `${item.target.itemType}-${item.target.itemId} (${item.target.label || "-"})` : "未绑定";
  const text = [
    `📄 文件：${item.name}`,
    `路径：${item.relativePath}`,
    item.sourcePath ? `来源：${item.sourcePath}` : "",
    `阶段：${item.stage === "needs_manual" ? "需人工指定目标" : item.stage}`,
    `当前目标：${targetStr}`,
    item.error ? `错误：${item.error}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🎯 绑定/搜索目标", callback_data: putCb({ a: "mn_bind", id: item.id }) },
          { text: "✏️ 重命名重识别", callback_data: putCb({ a: "mn_rename", id: item.id }) },
        ],
        [
          { text: "🔁 重试上传/识别", callback_data: putCb({ a: "mn_retry", id: item.id }) },
          { text: "🗑 移出并删文件", callback_data: putCb({ a: "mn_del_ask", id: item.id }) },
        ],
        [{ text: "⬅️ 返回列表", callback_data: "mn:list" }],
      ],
    },
  };
}

// ---------- 片单管理视图 ----------

async function buildWatchListView(cfg, { filter = "all", query = "", page = 1 } = {}) {
  const filterLabels = { all: "全部", mine: "我的", subscribed: "已订阅" };
  const res = await listWatches(cfg, { filter, query, page, pageSize: WATCH_PAGE_SIZE });
  const totalPages = Math.max(1, Math.ceil((res.total || 0) / WATCH_PAGE_SIZE));
  const curPage = Math.max(1, Math.min(page, totalPages));

  const header = `📚 片单管理 · ${filterLabels[filter] || "全部"}${query ? ` · 搜索「${query}」` : ""}（第 ${curPage}/${totalPages} 页，共 ${res.total} 个）`;
  const body = res.items.length ? res.items.map(formatWatchLine).join("\n") : "暂无符合条件的片单";

  const keyboard = [];
  keyboard.push([
    { text: filter === "all" ? "• 全部 •" : "全部", callback_data: putCb({ a: "wl", f: "all", q: query, p: 1 }) },
    { text: filter === "mine" ? "• 我的 •" : "我的", callback_data: putCb({ a: "wl", f: "mine", q: query, p: 1 }) },
    { text: filter === "subscribed" ? "• 已订阅 •" : "已订阅", callback_data: putCb({ a: "wl", f: "subscribed", q: query, p: 1 }) },
  ]);

  for (let i = 0; i < res.items.length; i++) {
    const w = res.items[i];
    keyboard.push([
      {
        text: clipText(`${i + 1}. ${w.name || "未命名"} (${w.video_count ?? 0})`, 60),
        callback_data: putCb({ a: "wd", wid: getWatchId(w), f: filter, q: query, p: curPage }),
      },
    ]);
  }

  const pager = [];
  if (curPage > 1) {
    pager.push({ text: "⬅️ 上一页", callback_data: putCb({ a: "wl", f: filter, q: query, p: curPage - 1 }) });
  }
  if (curPage < totalPages) {
    pager.push({ text: "下一页 ➡️", callback_data: putCb({ a: "wl", f: filter, q: query, p: curPage + 1 }) });
  }
  if (pager.length) keyboard.push(pager);
  keyboard.push([
    { text: "➕ 新建片单", callback_data: "wl:new" },
    { text: "🔍 搜索片单", callback_data: putCb({ a: "wl_search", f: filter }) },
  ]);

  return { text: `${header}\n\n${body}`, reply_markup: { inline_keyboard: keyboard } };
}

async function buildWatchDetailView(cfg, watchId, backCtx = { f: "all", q: "", p: 1 }) {
  const watch = await getWatchById(cfg, watchId);
  if (!watch) throw new Error("未找到该片单或已被删除");
  const canEdit = Boolean(watch.is_edit_video || watch.is_self);
  const tags = normalizeTags(watch.tags);
  const lines = [
    `🎬 片单：${watch.name || "未命名"}`,
    `ID：${watchId}`,
    `统计：${watch.video_count ?? 0} 视频 · ${watch.subscribe_count ?? 0} 订阅`,
    `属性：${watch.is_public === false ? "私有" : "公开"} · ${canEdit ? "可编辑" : "只读"} · ${watch.is_subscribe ? "已订阅" : "未订阅"}`,
    tags.length ? `标签：${tags.join("、")}` : "",
    watch.description ? `简介：${clipText(watch.description, 400)}` : "简介：暂无",
  ].filter(Boolean);

  const keyboard = [
    [
      { text: "📋 查看片单视频", callback_data: putCb({ a: "wv", wid: watchId, p: 1, back: backCtx }) },
      { text: watch.is_subscribe ? "💔 取消订阅" : "⭐️ 订阅片单", callback_data: putCb({ a: "wsub", wid: watchId, back: backCtx }) },
    ],
  ];
  if (canEdit) {
    keyboard.push([
      { text: "➕ 添加视频", callback_data: putCb({ a: "wv_add", wid: watchId, wname: watch.name || "", back: backCtx }) },
      { text: "✏️ 编辑片单", callback_data: putCb({ a: "we_menu", wid: watchId, back: backCtx }) },
    ]);
  }
  if (watch.is_self) {
    keyboard.push([{ text: "🗑 删除片单", callback_data: putCb({ a: "wdel_ask", wid: watchId, wname: watch.name || "", back: backCtx }) }]);
  }
  keyboard.push([{ text: "⬅️ 返回片单列表", callback_data: putCb({ a: "wl", f: backCtx.f || "all", q: backCtx.q || "", p: backCtx.p || 1 }) }]);

  return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
}

async function buildWatchVideosView(cfg, watchId, page = 1, backCtx = { f: "all", q: "", p: 1 }) {
  const [watch, videos] = await Promise.all([getWatchById(cfg, watchId), listWatchVideos(cfg, watchId)]);
  const canEdit = Boolean(watch?.is_edit_video || watch?.is_self);
  const totalPages = Math.max(1, Math.ceil(videos.length / VIDEO_PAGE_SIZE));
  const curPage = Math.max(1, Math.min(page, totalPages));
  const slice = videos.slice((curPage - 1) * VIDEO_PAGE_SIZE, curPage * VIDEO_PAGE_SIZE);

  const header = `📋 「${watch?.name || watchId}」视频列表（第 ${curPage}/${totalPages} 页，共 ${videos.length} 部）`;
  const body = slice.length
    ? slice.map((v, i) => formatVideoLine(v, (curPage - 1) * VIDEO_PAGE_SIZE + i)).join("\n")
    : "这个片单暂时没有视频";

  const keyboard = [];
  if (canEdit && slice.length) {
    for (let i = 0; i < slice.length; i++) {
      const v = slice[i];
      keyboard.push([
        {
          text: clipText(`✖ 移出：${v.video_title || "未命名"}`, 58),
          callback_data: putCb({ a: "wv_rm", wid: watchId, vid: getVideoId(v), p: curPage, back: backCtx }),
        },
      ]);
    }
  }
  const pager = [];
  if (curPage > 1) pager.push({ text: "⬅️ 上一页", callback_data: putCb({ a: "wv", wid: watchId, p: curPage - 1, back: backCtx }) });
  if (curPage < totalPages) pager.push({ text: "下一页 ➡️", callback_data: putCb({ a: "wv", wid: watchId, p: curPage + 1, back: backCtx }) });
  if (pager.length) keyboard.push(pager);
  if (canEdit) {
    keyboard.push([{ text: "➕ 添加视频到此片单", callback_data: putCb({ a: "wv_add", wid: watchId, wname: watch?.name || "", back: backCtx }) }]);
  }
  keyboard.push([{ text: "⬅️ 返回片单详情", callback_data: putCb({ a: "wd", wid: watchId, f: backCtx.f, q: backCtx.q, p: backCtx.p }) }]);

  return { text: `${header}\n\n${body}`, reply_markup: { inline_keyboard: keyboard } };
}

// ---------- 消息处理 ----------

async function handleTelegramUpdate(cfg, update) {
  if (update.callback_query) {
    await handleTelegramCallback(cfg, update.callback_query);
    return;
  }
  if (update.message) {
    await handleTelegramMessage(cfg, update.message);
  }
}

async function handleTelegramMessage(cfg, message) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;
  const text = String(message.text || "").trim();
  if (!chatId || !userId || !text) return;

  if (text === "/id" || text.startsWith("/id@")) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `你的 Telegram user id：${userId}` });
    return;
  }

  if (!isTelegramAllowed(cfg, userId)) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: "你不在白名单中。发送 /id 获取 user id 后写入 server/config.json 的 telegramAllowedUserIds。",
    });
    return;
  }

  if (text === "/cancel" || text.startsWith("/cancel@")) {
    clearPendingInput(userId);
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "已取消当前操作。" });
    return;
  }

  // 非命令文本：先检查是否处于多步输入态
  if (!text.startsWith("/")) {
    const pending = getPendingInput(userId);
    if (pending) {
      await handlePendingInput(cfg, chatId, userId, text, pending);
      return;
    }
    // 直接粘贴链接或夸克分享文案也支持自动识别为 /dl
    if (/^(?:https?:\/\/|magnet:\?)/i.test(text) || /pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(text)) {
      await handleDownloadCommand(cfg, chatId, text);
      return;
    }
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "未识别输入。发送 /help 查看可用命令，或直接粘贴下载链接。" });
    return;
  }

  // 收到任意新命令时清除上一次的待输入态
  clearPendingInput(userId);

  const cmdMatch = text.match(/^\/([a-zA-Z0-9_]+)(?:@\w+)?(?:\s+([\s\S]+))?$/);
  const cmd = (cmdMatch?.[1] || "").toLowerCase();
  const arg = (cmdMatch?.[2] || "").trim();

  try {
    switch (cmd) {
      case "start":
      case "help":
        await sendHelp(cfg, chatId);
        return;
      case "dl":
        await handleDownloadCommand(cfg, chatId, arg);
        return;
      case "status": {
        const view = buildStatusView();
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, ...view });
        return;
      }
      case "pause": {
        await pauseDownloadQueue();
        const view = buildStatusView();
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "⏸ 下载队列已暂停。\n\n" + view.text, reply_markup: view.reply_markup });
        return;
      }
      case "resume": {
        const res = await resumeDownloadQueue({ retryFailed: true });
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `▶️ ${res.message}` });
        return;
      }
      case "clear": {
        const dlRemoved = clearInactiveDownloads();
        const upRemoved = clearDoneUploadItems();
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `🧹 已清空：下载队列 ${dlRemoved} 项 · 上传队列已完成 ${upRemoved} 项。`,
        });
        return;
      }
      case "manual": {
        const view = buildManualListView();
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, ...view });
        return;
      }
      case "sync":
        await handleSyncCommand(cfg, chatId, arg);
        return;
      case "login":
        await handleLoginCommand(cfg, chatId);
        return;
      case "token":
        await handleTokenCommand(cfg, chatId, message.message_id, arg);
        return;
      case "check":
        await handleCheckCommand(cfg, chatId);
        return;
      case "config":
        await handleConfigCommand(cfg, chatId);
        return;
      case "add":
        await handleQuickAddCommand(cfg, chatId, arg);
        return;
      case "watch":
      case "wl":
        await handleWatchCommand(cfg, chatId, arg);
        return;
      case "watchnew":
        await handleWatchCreate(cfg, chatId, arg);
        return;
      default:
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "未识别命令。发送 /help 查看可用命令。" });
    }
  } catch (e) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `操作失败：${e.message}` });
  }
}

async function sendHelp(cfg, chatId) {
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: [
      "EMOS 服务端助手（自动下载上传队列 + 片单管理）",
      "",
      "【自动下载与上传】",
      "/dl <链接> - 投递夸克分享 / 直链 / AList 目录 / PT 磁力或种子，自动排队下载并重命名上传（也支持直接粘贴链接或夸克分享文案）",
      "/sync [reset] - 扫描 AList 固定收件箱自动入队（加 reset 清空已同步去重记录）",
      "/status - 查看下载与自动上传队列状态（附暂停/恢复/重试按钮）",
      "/manual - 处理未识别或上传失败的文件（绑定目标/重命名/重试/删除）",
      "/pause /resume /clear - 暂停、恢复/重试失败项、清空已完成项",
      "",
      "【片单管理】",
      "/watch [all|mine|sub] [关键词] - 浏览、订阅、新建、编辑、删片单及增删视频",
      "/watchnew <片单名> - 快速新建片单",
      "/add <片名> - 搜索影视并快速加入片单",
      "",
      "【认证与状态】",
      "/login - 生成 EMOS 快捷登录链接（经 /callback 自动保存）",
      "/token <token或回调URL> - 直接更新 EMOS Token 并恢复队列",
      "/check - 检查 EMOS、aria2、qBittorrent 与 TMDb 状态",
      "/config - 查看当前脱敏配置",
      "/id - 查看 Telegram user id",
    ].join("\n"),
  });
}

async function handleDownloadCommand(cfg, chatId, rawLink) {
  if (!rawLink) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: "用法：/dl 链接（支持夸克分享链接/分享文案、直链、AList/OpenList 目录、magnet 或 .torrent，提交后自动排队下载并上传）",
    });
    return;
  }
  if (/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(rawLink)) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: "⏳ 检测到夸克分享链接，正在自动转存到网盘并解析视频列表…",
    }).catch(() => {});
  }
  const { links, added, skipped } = await enqueueDownloadLinks(rawLink);
  if (!added && skipped) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "这些链接已在队列中，未重复添加。" });
    return;
  }
  const ptCount = links.filter((i) => i.downloader === "qbittorrent").length;
  const names = links.slice(0, 10).map((item) => `• ${item.name}`).join("\n");
  const lines = [
    `已加入自动队列 ${added} 项${skipped ? `（跳过 ${skipped} 项重复）` : ""}${ptCount ? `，含 ${ptCount} 项 PT(qB)` : ""}，将按顺序下载并自动重命名上传。`,
    names,
    links.length > 10 ? `…等共 ${links.length} 项` : "",
  ].filter(Boolean);
  await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: clipText(lines.join("\n")) });
}

async function handleSyncCommand(cfg, chatId, arg) {
  if (arg.toLowerCase() === "reset") {
    resetAlistInboxSeen();
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "已清空 AList 收件箱去重记录，下次 /sync 将重新扫描全部视频。" });
    return;
  }
  const res = await syncAlistInbox({ fromPoller: false });
  if (res.busy) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "收件箱正在同步中，请稍候。" });
    return;
  }
  if (!res.total) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "📥 AList 收件箱中没有发现视频文件。" });
    return;
  }
  if (!res.added) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: `📥 收件箱共 ${res.total} 个视频，均已处理过（如需重扫请发送 /sync reset）。`,
    });
    return;
  }
  const names = res.items.slice(0, 10).map((item) => `• ${item.name}`).join("\n");
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: clipText(
      `📥 收件箱新增 ${res.added} 个视频加入自动队列${res.skipped ? `（跳过 ${res.skipped} 个已处理）` : ""}：\n${names}${res.items.length > 10 ? `\n…等共 ${res.items.length} 项` : ""}`
    ),
  });
}

async function handleLoginCommand(cfg, chatId) {
  const { loginUrl, callbackUrl } = createLoginSession(cfg);
  const warnLocal = /127\.0\.0\.1|localhost/.test(callbackUrl)
    ? "\n\n⚠️ 当前回调地址为本机地址，若从手机/外网浏览器打开，请先在 server/config.json 配置 publicBaseUrl（如 https://你的域名）。"
    : "";
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: `🔐 请在 10 分钟内点击下方链接完成 EMOS 快捷登录：\n\n${loginUrl}\n\n回调地址：${callbackUrl}${warnLocal}`,
    reply_markup: { inline_keyboard: [[{ text: "🌐 打开 EMOS 快捷登录", url: loginUrl }]] },
  });
}

async function handleTokenCommand(cfg, chatId, messageId, rawArg) {
  // 尽量删除用户发送的含 token 消息，避免留在聊天记录中
  telegramApi(cfg, "deleteMessage", { chat_id: chatId, message_id: messageId }).catch(() => {});
  if (!rawArg) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: "用法：/token <token 或包含 ?token=xxx 的回调链接>",
    });
    return;
  }
  const match = rawArg.match(/[?&#]token=([^&\s]+)/i);
  const token = (match ? match[1] : rawArg).trim();
  if (!token) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "未能识别有效 Token。" });
    return;
  }
  saveAuthToken(token);
  const res = await resumeUploadQueueAfterAuth();
  if (res.ok) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: `✅ Token 已保存，EMOS 连通自检通过（${res.check.host}），自动队列已就绪。`,
    });
  } else {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: `⚠️ Token 已保存，但自检未通过：${res.check.message}`,
    });
  }
}

async function handleCheckCommand(cfg, chatId) {
  const [selfTest, sign, aria2, qb, alist] = await Promise.all([
    runEmosSelfTest(cfg),
    checkSignStatus(cfg).catch((e) => ({ is_sign: false, error: e.message })),
    getAria2Status(cfg),
    getQbittorrentStatus(cfg),
    checkAlistInboxHealth(getAlistInboxUrl(cfg), cfg),
  ]);
  const lines = [
    "🩺 服务连通性自检",
    "",
    `• EMOS API (${selfTest.host})：${selfTest.ok ? "✅ 正常" : `❌ ${selfTest.message}`}`,
    `• 登录态：${sign.is_sign ? `✅ 已登录 (${sign.user_id || "-"})` : `❌ 未登录${sign.error ? ` (${sign.error})` : ""}`}`,
    `• aria2：${aria2.connected ? `✅ ${aria2.version || "已连接"} (活动 ${aria2.active} / 等待 ${aria2.waiting})` : `❌ ${aria2.error || "未连接"}`}`,
    `• qBittorrent：${qb.connected ? `✅ ${qb.version || "已连接"}` : `❌ ${qb.error || "未连接"}`}`,
    `• OpenList 收件箱：${alist.configured ? (alist.ok ? `✅ 正常 (${alist.count} 项)` : `❌ ${alist.error}`) : "未配置"}`,
    `• 夸克分享直通：${getQuarkCookie(cfg) ? `✅ Cookie 已配置 (目录 ${getQuarkSaveFolderId(cfg) || "0"})` : "未配置"}`,
    `• TMDb 补全：${cfg.aria2RenameEnrich ? (cfg.tmdbApiKey ? `✅ 已开启 (${cfg.aria2RenameLanguage || "zh-CN"})` : "⚠️ 已开启但未填 tmdbApiKey") : "已关闭"}`,
  ];
  await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: lines.join("\n") });
}

async function handleConfigCommand(cfg, chatId) {
  const lines = [
    "⚙️ 当前配置（敏感字段已脱敏）",
    "",
    `• EMOS API：${cfg.apiBaseUrl || cfg.uploadApiBaseUrl}`,
    `• 登录回调根地址：${getPublicCallbackBaseUrl(cfg)}`,
    `• EMOS Token：${getEffectiveToken(cfg) ? "已配置" : "未配置"}`,
    `• 下载目录：${cfg.aria2DownloadDir}`,
    `• aria2 RPC：${cfg.aria2RpcUrl}（自动启动：${cfg.aria2AutoStart !== false ? "是" : "否"}）`,
    `• qBittorrent：${cfg.qbittorrentUrl}（用户：${cfg.qbittorrentUsername || "admin"}）`,
    `• AList 收件箱：${getAlistInboxUrl(cfg) || "未配置"}（轮询：${Number(cfg.alistPollIntervalSec) >= 30 ? `${cfg.alistPollIntervalSec}s` : "手动 /sync"} · 下载后删源：${cfg.alistDeleteAfterDownload ? "开" : "关"}）`,
    `• 夸克分享直通：Cookie ${getQuarkCookie(cfg) ? "已配置" : "未配置"} · 转存目录 ${getQuarkSaveFolderId(cfg) || "根目录(0)"} · 并发 ${cfg.aria2QuarkSplit || 8}`,
    `• 自动重命名：${cfg.aria2AutoRename !== false ? "开" : "关"}（风格：${cfg.aria2RenameStyle}，模板：${cfg.aria2RenameFormat || "默认"}）`,
    `• Title Case：${cfg.aria2RenameTitleCase ? "开" : "关"} · 伴随字幕：${cfg.aria2RenameSubtitle !== false ? "开" : "关"}`,
    `• TMDb 补全：${cfg.aria2RenameEnrich ? "开" : "关"}（语言：${cfg.aria2RenameLanguage || "zh-CN"}，Key：${cfg.tmdbApiKey ? "已配置" : "未配置"}）`,
    `• 上传后删本地：${cfg.aria2DeleteAfterUpload !== false ? "开" : "关"}`,
    `• 上传存储：${cfg.uploadStorage || cfg.pipelineStorage || "zn_r2_upload"}`,
    "",
    "提示：永久修改配置请编辑 server/config.json（无需重启即可生效）。",
  ];
  await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: lines.join("\n") });
}

async function handleQuickAddCommand(cfg, chatId, query) {
  if (!query) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "用法：/add 片名（搜索影视并加入片单）" });
    return;
  }
  const videos = await searchLibraryVideos(cfg, query, { pageSize: 8 });
  if (!videos.length) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `没有找到资源：${query}` });
    return;
  }
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: ["请选择要加入片单的资源：", "", ...videos.map(formatVideoLine)].join("\n"),
    reply_markup: {
      inline_keyboard: videos.map((v, i) => [
        { text: clipText(`${i + 1}. ${v.video_title || "未命名"}`, 60), callback_data: putCb({ a: "addv", vid: getVideoId(v), vtitle: v.video_title || "" }) },
      ]),
    },
  });
}

async function handleWatchCommand(cfg, chatId, arg) {
  let filter = "all";
  let query = arg;
  const parts = arg.split(/\s+/).filter(Boolean);
  if (parts.length) {
    const first = parts[0].toLowerCase();
    if (["all", "全部"].includes(first)) {
      filter = "all";
      query = parts.slice(1).join(" ");
    } else if (["mine", "my", "我的"].includes(first)) {
      filter = "mine";
      query = parts.slice(1).join(" ");
    } else if (["sub", "subscribed", "已订阅", "订阅"].includes(first)) {
      filter = "subscribed";
      query = parts.slice(1).join(" ");
    } else if (first === "new") {
      await handleWatchCreate(cfg, chatId, parts.slice(1).join(" "));
      return;
    }
  }
  const view = await buildWatchListView(cfg, { filter, query, page: 1 });
  await telegramApi(cfg, "sendMessage", { chat_id: chatId, ...view });
}

async function handleWatchCreate(cfg, chatId, name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "用法：/watchnew 片单名称" });
    return;
  }
  const created = await saveWatch(cfg, { name: trimmed, is_public: true, is_show_empty: true });
  const newId = getWatchId(created?.data || created);
  if (newId) {
    const view = await buildWatchDetailView(cfg, newId, { f: "mine", q: "", p: 1 });
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `✅ 片单「${trimmed}」已创建。\n\n${view.text}`, reply_markup: view.reply_markup });
  } else {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `✅ 片单「${trimmed}」已创建。发送 /watch mine 查看。` });
  }
}

// ---------- 多步文本输入处理 ----------

async function handlePendingInput(cfg, chatId, userId, text, pending) {
  try {
    if (pending.mode === "manual_bind") {
      const item = getUploadQueueItemById(pending.itemId);
      if (!item) {
        clearPendingInput(userId);
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "该队列项已不存在。" });
        return;
      }
      const direct = text.match(/^(vl|ve|vp)[-_ ]?(\d+)$/i);
      if (direct) {
        clearPendingInput(userId);
        setManualUploadTarget(item.id, { itemType: direct[1].toLowerCase(), itemId: Number(direct[2]), label: "TG手动绑定" });
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `✅ 已将「${item.name}」绑定至 ${direct[1].toLowerCase()}-${direct[2]}，已加入自动上传队列。`,
        });
        return;
      }
      const tmdbDirect = text.match(/^tmdb(?:id)?[-_:= ]?(\d+)$/i);
      const videos = tmdbDirect
        ? await identifier.searchVideosByTmdbId(cfg, Number(tmdbDirect[1]), "")
        : await identifier.searchVideos(cfg, text, "", 8);
      if (!videos.length) {
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `未搜索到「${text}」，请换个关键词重试，或直接发送 ve-xxx / vl-xxx / tmdb-xxx（/cancel 取消）。` });
        return;
      }
      await telegramApi(cfg, "sendMessage", {
        chat_id: chatId,
        text: [`为「${item.name}」选择目标影片：`, "", ...videos.map(formatVideoLine)].join("\n"),
        reply_markup: {
          inline_keyboard: videos.map((v, i) => [
            {
              text: clipText(`${i + 1}. ${v.video_title || "未命名"} (${v.video_type || "-"})`, 60),
              callback_data: putCb({
                a: "mn_pick_v",
                id: item.id,
                vid: getVideoId(v),
                vtype: v.video_type || "",
                vtitle: v.video_title || "",
                itemId: parsePlainId(v.item_id) || parsePlainId(v.video_id),
              }),
            },
          ]),
        },
      });
      return;
    }

    if (pending.mode === "manual_rename") {
      clearPendingInput(userId);
      const updated = renameUploadQueueItem(pending.itemId, text);
      await telegramApi(cfg, "sendMessage", {
        chat_id: chatId,
        text: `✅ 已重命名为「${updated.name}」，正在重新自动识别并上传。`,
      });
      return;
    }

    if (pending.mode === "watch_search") {
      clearPendingInput(userId);
      const view = await buildWatchListView(cfg, { filter: pending.filter || "all", query: text, page: 1 });
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, ...view });
      return;
    }

    if (pending.mode === "watch_create") {
      clearPendingInput(userId);
      await handleWatchCreate(cfg, chatId, text);
      return;
    }

    if (pending.mode === "watch_add_search") {
      const videos = await searchWatchAvailableVideos(cfg, pending.watchId, { title: text });
      if (!videos.length) {
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `未找到可加入「${pending.watchName || pending.watchId}」的视频：${text}\n可继续输入其他片名，或发送 /cancel 取消。`,
        });
        return;
      }
      clearPendingInput(userId);
      const shown = videos.slice(0, 8);
      await telegramApi(cfg, "sendMessage", {
        chat_id: chatId,
        text: [`请选择要加入片单「${pending.watchName || pending.watchId}」的视频：`, "", ...shown.map(formatVideoLine)].join("\n"),
        reply_markup: {
          inline_keyboard: [
            ...shown.map((v, i) => [
              {
                text: clipText(`➕ ${i + 1}. ${v.video_title || "未命名"}`, 60),
                callback_data: putCb({ a: "wv_do_add", wid: pending.watchId, vid: getVideoId(v), vtitle: v.video_title || "", back: pending.back }),
              },
            ]),
            [{ text: "⬅️ 返回片单详情", callback_data: putCb({ a: "wd", wid: pending.watchId, ...(pending.back || {}) }) }],
          ],
        },
      });
      return;
    }

    if (pending.mode === "watch_edit_field") {
      clearPendingInput(userId);
      const watch = await getWatchById(cfg, pending.watchId);
      if (!watch) throw new Error("片单不存在");
      const next = {
        id: Number(pending.watchId) || pending.watchId,
        name: watch.name || "",
        description: watch.description || "",
        is_public: watch.is_public !== false,
        point: Number(watch.point ?? watch.carrot ?? 0) || 0,
        tags: normalizeTags(watch.tags),
        is_show_empty: watch.is_show_empty !== false,
        image_poster_url: watch.image_poster_url || "",
      };
      if (pending.field === "name") next.name = text.slice(0, 100);
      else if (pending.field === "description") next.description = text === "-" ? "" : text;
      else if (pending.field === "tags") next.tags = text === "-" ? [] : normalizeTags(text);
      await saveWatch(cfg, next);
      const view = await buildWatchDetailView(cfg, pending.watchId, pending.back);
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `✅ 片单已更新。\n\n${view.text}`, reply_markup: view.reply_markup });
    }
  } catch (e) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `操作失败：${e.message}` });
  }
}

// ---------- Inline Keyboard 回调处理 ----------

async function handleTelegramCallback(cfg, callbackQuery) {
  const callbackId = callbackQuery.id;
  const chatId = callbackQuery.message?.chat?.id;
  const messageId = callbackQuery.message?.message_id;
  const userId = callbackQuery.from?.id;
  const data = String(callbackQuery.data || "");
  if (!chatId || !messageId || !userId) return;

  if (!isTelegramAllowed(cfg, userId)) {
    await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: callbackId, text: "你不在白名单中", show_alert: true });
    return;
  }

  const answer = (text = "", showAlert = false) =>
    telegramApi(cfg, "answerCallbackQuery", { callback_query_id: callbackId, text: clipText(text, 180), show_alert: showAlert }).catch(() => {});

  try {
    // 静态快捷回调
    if (data === "st:refresh") {
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer("已刷新");
    }
    if (data === "st:pause") {
      await pauseDownloadQueue();
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer("下载已暂停");
    }
    if (data === "st:resume") {
      const res = await resumeDownloadQueue({ retryFailed: true });
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer(res.message);
    }
    if (data === "st:retry") {
      const dlRes = await resumeDownloadQueue({ retryFailed: true }).catch(() => ({ retried: 0 }));
      const upRetried = retryAllFailedUploadItems();
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer(`已重试下载 ${dlRes.retried || 0} 项 · 上传 ${upRetried} 项`);
    }
    if (data === "st:clear") {
      const dlRemoved = clearInactiveDownloads();
      const upRemoved = clearDoneUploadItems();
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer(`已清空下载 ${dlRemoved} · 上传 ${upRemoved}`);
    }
    if (data === "st:sync") {
      const res = await syncAlistInbox({ fromPoller: false });
      const view = buildStatusView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer(res.added ? `收件箱新增 ${res.added} 项已入队` : "收件箱暂无新视频");
    }
    if (data === "mn:list") {
      const view = buildManualListView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer();
    }
    if (data === "mn:retryall") {
      const count = retryAllFailedUploadItems();
      const view = buildManualListView();
      await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
      return answer(count ? `已重新排队 ${count} 项` : "没有可重试的失败项");
    }
    if (data === "wl:new") {
      setPendingInput(userId, { mode: "watch_create", chatId });
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "请直接回复新片单名称（发送 /cancel 取消）：" });
      return answer("请输入片单名");
    }

    // 短键载荷回调
    const cb = getCb(data);
    if (!cb) return answer("操作已过期，请重新发送命令", true);

    switch (cb.a) {
      // ---- 上传队列人工处理 ----
      case "mn_open": {
        const item = getUploadQueueItemById(cb.id);
        if (!item) {
          const view = buildManualListView();
          await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
          return answer("该项已不存在");
        }
        const view = buildManualItemView(item);
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer();
      }
      case "mn_bind": {
        const item = getUploadQueueItemById(cb.id);
        if (!item) return answer("该项已不存在", true);
        setPendingInput(userId, { mode: "manual_bind", itemId: item.id, chatId });
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `🎯 为「${item.name}」绑定目标：\n请直接发送目标编号（如 ve-123 / vl-456），或输入片名搜索（/cancel 取消）。`,
        });
        return answer("请输入编号或片名");
      }
      case "mn_rename": {
        const item = getUploadQueueItemById(cb.id);
        if (!item) return answer("该项已不存在", true);
        setPendingInput(userId, { mode: "manual_rename", itemId: item.id, chatId });
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `✏️ 当前文件名：${item.name}\n请直接发送新文件名（如 剧名-s02e01.mkv，/cancel 取消）：`,
        });
        return answer("请输入新文件名");
      }
      case "mn_retry": {
        retryUploadQueueItem(cb.id);
        const view = buildManualListView();
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer("已重新加入队列");
      }
      case "mn_del_ask": {
        const item = getUploadQueueItemById(cb.id);
        if (!item) return answer("该项已不存在");
        await safeEditMessage(cfg, chatId, messageId, `⚠️ 确认移出「${item.name}」？`, {
          inline_keyboard: [
            [
              { text: "仅移出记录", callback_data: putCb({ a: "mn_del", id: cb.id, del: false }) },
              { text: "移出并删本地文件", callback_data: putCb({ a: "mn_del", id: cb.id, del: true }) },
            ],
            [{ text: "取消", callback_data: putCb({ a: "mn_open", id: cb.id }) }],
          ],
        });
        return answer();
      }
      case "mn_del": {
        const { fileDeleted } = deleteUploadQueueItem(cb.id, { deleteFile: Boolean(cb.del) });
        const view = buildManualListView();
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer(fileDeleted ? "已移出并删除本地文件" : "已从队列移出");
      }
      case "mn_pick_v": {
        clearPendingInput(userId);
        if (cb.vtype === "movie") {
          setManualUploadTarget(cb.id, { itemType: "vl", itemId: cb.itemId, label: cb.vtitle || "电影" });
          await safeEditMessage(cfg, chatId, messageId, `✅ 已绑定电影「${cb.vtitle}」(vl-${cb.itemId})，已进入自动上传队列。`);
          return answer("已绑定电影");
        }
        const episodes = await identifier.fetchEpisodes(cfg, cb.vid);
        if (!episodes.length) return answer("该剧集暂无集数数据", true);
        const seasons = [...new Set(episodes.map((e) => Number(e.season_number) || 0))].sort((a, b) => a - b);
        if (seasons.length === 1) {
          return showManualEpisodeChoices(cfg, chatId, messageId, cb, episodes, seasons[0], 1, answer);
        }
        await safeEditMessage(cfg, chatId, messageId, `📺 「${cb.vtitle}」请选择季数：`, {
          inline_keyboard: [
            ...seasons.map((s) => [
              { text: `第 ${s} 季`, callback_data: putCb({ a: "mn_pick_s", id: cb.id, vid: cb.vid, vtitle: cb.vtitle, s, p: 1 }) },
            ]),
            [{ text: "⬅️ 返回异常列表", callback_data: "mn:list" }],
          ],
        });
        return answer("请选择季数");
      }
      case "mn_pick_s": {
        const episodes = await identifier.fetchEpisodes(cfg, cb.vid);
        return showManualEpisodeChoices(cfg, chatId, messageId, cb, episodes, cb.s, cb.p || 1, answer);
      }
      case "mn_pick_e": {
        setManualUploadTarget(cb.id, { itemType: "ve", itemId: cb.eid, label: cb.label });
        await safeEditMessage(cfg, chatId, messageId, `✅ 已绑定至 ${cb.label} (ve-${cb.eid})，正在自动上传。`);
        return answer("绑定成功");
      }

      // ---- /add 快捷加片单 ----
      case "addv": {
        const res = await listWatches(cfg, { filter: "all", page: 1, pageSize: 50 });
        const editable = res.items.filter((w) => w.is_edit_video || w.is_self);
        if (!editable.length) {
          await safeEditMessage(cfg, chatId, messageId, "没有可编辑的片单，请先使用 /watchnew 创建片单。");
          return answer("无可用片单");
        }
        const shown = editable.slice(0, 15);
        await safeEditMessage(
          cfg,
          chatId,
          messageId,
          [`请选择「${cb.vtitle || cb.vid}」的目标片单：`, "", ...shown.map(formatWatchLine)].join("\n"),
          {
            inline_keyboard: shown.map((w, i) => [
              {
                text: clipText(`${i + 1}. ${w.name || "未命名"}`, 60),
                callback_data: putCb({ a: "addw", vid: cb.vid, vtitle: cb.vtitle, wid: getWatchId(w), wname: w.name || "" }),
              },
            ]),
          }
        );
        return answer("选择目标片单");
      }
      case "addw": {
        await addVideoToWatch(cfg, cb.wid, cb.vid);
        await safeEditMessage(cfg, chatId, messageId, `✅ 已将「${cb.vtitle || cb.vid}」加入片单「${cb.wname || cb.wid}」。`);
        return answer("已加入片单");
      }

      // ---- 片单完整管理 ----
      case "wl": {
        const view = await buildWatchListView(cfg, { filter: cb.f || "all", query: cb.q || "", page: cb.p || 1 });
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer();
      }
      case "wl_search": {
        setPendingInput(userId, { mode: "watch_search", filter: cb.f || "all", chatId });
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "🔍 请直接回复要搜索的片单关键词（/cancel 取消）：" });
        return answer("请输入关键词");
      }
      case "wd": {
        const view = await buildWatchDetailView(cfg, cb.wid, { f: cb.f || "all", q: cb.q || "", p: cb.p || 1 });
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer();
      }
      case "wsub": {
        const res = await toggleWatchSubscribe(cfg, cb.wid);
        const view = await buildWatchDetailView(cfg, cb.wid, cb.back);
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer(res?.is_subscribe ? "已订阅片单" : "已切换订阅状态");
      }
      case "wv": {
        const view = await buildWatchVideosView(cfg, cb.wid, cb.p || 1, cb.back);
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer();
      }
      case "wv_rm": {
        await removeVideoFromWatch(cfg, cb.wid, cb.vid);
        const view = await buildWatchVideosView(cfg, cb.wid, cb.p || 1, cb.back);
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer("已移出片单");
      }
      case "wv_add": {
        setPendingInput(userId, { mode: "watch_add_search", watchId: cb.wid, watchName: cb.wname, back: cb.back, chatId });
        await telegramApi(cfg, "sendMessage", {
          chat_id: chatId,
          text: `➕ 向片单「${cb.wname || cb.wid}」添加视频：\n请直接回复片名搜索（/cancel 取消）。`,
        });
        return answer("请输入片名");
      }
      case "wv_do_add": {
        await addVideoToWatch(cfg, cb.wid, cb.vid);
        const view = await buildWatchDetailView(cfg, cb.wid, cb.back);
        await safeEditMessage(cfg, chatId, messageId, `✅ 已将「${cb.vtitle || cb.vid}」加入片单。\n\n${view.text}`, view.reply_markup);
        return answer("已添加");
      }
      case "we_menu": {
        const watch = await getWatchById(cfg, cb.wid);
        if (!watch) return answer("片单不存在", true);
        await safeEditMessage(cfg, chatId, messageId, `✏️ 编辑片单「${watch.name || cb.wid}」：请选择要修改的字段`, {
          inline_keyboard: [
            [
              { text: "修改名称", callback_data: putCb({ a: "we_ask", wid: cb.wid, field: "name", back: cb.back }) },
              { text: "修改简介", callback_data: putCb({ a: "we_ask", wid: cb.wid, field: "description", back: cb.back }) },
            ],
            [
              { text: "修改标签", callback_data: putCb({ a: "we_ask", wid: cb.wid, field: "tags", back: cb.back }) },
              {
                text: watch.is_public === false ? "切换为公开" : "切换为私有",
                callback_data: putCb({ a: "we_pub", wid: cb.wid, back: cb.back }),
              },
            ],
            [{ text: "⬅️ 返回片单详情", callback_data: putCb({ a: "wd", wid: cb.wid, ...(cb.back || {}) }) }],
          ],
        });
        return answer();
      }
      case "we_ask": {
        setPendingInput(userId, { mode: "watch_edit_field", watchId: cb.wid, field: cb.field, back: cb.back, chatId });
        const hints = {
          name: "请回复新的片单名称（100 字内，/cancel 取消）：",
          description: "请回复新的片单简介（发送 - 清空，/cancel 取消）：",
          tags: "请回复新的标签，多个用逗号分隔（发送 - 清空，/cancel 取消）：",
        };
        await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: hints[cb.field] || "请回复新内容（/cancel 取消）：" });
        return answer("请输入新内容");
      }
      case "we_pub": {
        const watch = await getWatchById(cfg, cb.wid);
        if (!watch) return answer("片单不存在", true);
        await saveWatch(cfg, {
          id: Number(cb.wid) || cb.wid,
          name: watch.name || "",
          description: watch.description || "",
          is_public: watch.is_public === false,
          point: Number(watch.point ?? watch.carrot ?? 0) || 0,
          tags: normalizeTags(watch.tags),
          is_show_empty: watch.is_show_empty !== false,
          image_poster_url: watch.image_poster_url || "",
        });
        const view = await buildWatchDetailView(cfg, cb.wid, cb.back);
        await safeEditMessage(cfg, chatId, messageId, view.text, view.reply_markup);
        return answer("已切换公开状态");
      }
      case "wdel_ask": {
        await safeEditMessage(cfg, chatId, messageId, `⚠️ 确认永久删除片单「${cb.wname || cb.wid}」？此操作不可撤销。`, {
          inline_keyboard: [
            [
              { text: "🗑 确认删除", callback_data: putCb({ a: "wdel", wid: cb.wid, back: cb.back }) },
              { text: "取消", callback_data: putCb({ a: "wd", wid: cb.wid, ...(cb.back || {}) }) },
            ],
          ],
        });
        return answer();
      }
      case "wdel": {
        await deleteWatch(cfg, cb.wid);
        const view = await buildWatchListView(cfg, { filter: cb.back?.f || "mine", query: cb.back?.q || "", page: 1 });
        await safeEditMessage(cfg, chatId, messageId, `🗑 片单已删除。\n\n${view.text}`, view.reply_markup);
        return answer("已删除");
      }
      default:
        return answer("未知操作");
    }
  } catch (e) {
    return answer(e.message || "操作失败", true);
  }
}

async function showManualEpisodeChoices(cfg, chatId, messageId, cb, episodes, season, page, answer) {
  const list = episodes
    .filter((e) => (Number(e.season_number) || 0) === Number(season))
    .sort((a, b) => Number(a.episode_number || 0) - Number(b.episode_number || 0));
  const pageSize = 12;
  const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
  const curPage = Math.max(1, Math.min(page, totalPages));
  const slice = list.slice((curPage - 1) * pageSize, curPage * pageSize);

  const keyboard = [];
  for (let i = 0; i < slice.length; i += 2) {
    const row = slice.slice(i, i + 2).map((ep) => {
      const eid = parsePlainId(ep.item_id) || parsePlainId(ep.episode_id);
      const code = `S${String(season).padStart(2, "0")}E${String(ep.episode_number ?? 0).padStart(2, "0")}`;
      return {
        text: clipText(`${code} ${ep.episode_title || ""}`.trim(), 28),
        callback_data: putCb({ a: "mn_pick_e", id: cb.id, eid, label: `${cb.vtitle || "剧集"} ${code}` }),
      };
    });
    keyboard.push(row);
  }
  const pager = [];
  if (curPage > 1) {
    pager.push({ text: "⬅️ 上一页", callback_data: putCb({ a: "mn_pick_s", id: cb.id, vid: cb.vid, vtitle: cb.vtitle, s: season, p: curPage - 1 }) });
  }
  if (curPage < totalPages) {
    pager.push({ text: "下一页 ➡️", callback_data: putCb({ a: "mn_pick_s", id: cb.id, vid: cb.vid, vtitle: cb.vtitle, s: season, p: curPage + 1 }) });
  }
  if (pager.length) keyboard.push(pager);
  keyboard.push([{ text: "⬅️ 返回异常列表", callback_data: "mn:list" }]);

  await safeEditMessage(cfg, chatId, messageId, `📺 「${cb.vtitle}」第 ${season} 季（第 ${curPage}/${totalPages} 页）请选择集数：`, {
    inline_keyboard: keyboard,
  });
  return answer("请选择集数");
}
