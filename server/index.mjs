import express from "express";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { open as openFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { suggestMediaRename, safeDownloadName, subtitleCompanionMoves, cleanMediaTitle, DEFAULT_REPLACEMENTS } from "./rename.mjs";
import { createIdentifier } from "./identify.mjs";
import { enrichMediaMetadata } from "./enrich.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const CONFIG_PATH = join(__dirname, "config.json");
const AUTH_TOKEN_PATH = join(__dirname, "..", "data", "auth-token.json");
const FIXED_UPLOAD_STORAGE = "zn_r2_upload";
const AUTO_UPLOAD_STORAGES = [FIXED_UPLOAD_STORAGE, "default", "global", "internal"];

// ---------- 配置读写 ----------
function loadConfig() {
  const defaults = {
    baseUrl: "",
    uploadApiBaseUrl: "https://api.emos.best",
    apiBaseUrl: "https://api.emos.best",
    port: 3000,
    loginName: "EMOS工具",
    telegramBotToken: "",
    telegramAllowedUserIds: [],
    telegramPollingEnabled: false,
    aria2DownloadDir: "data/aria2-downloads",
    aria2RpcUrl: "http://127.0.0.1:6800/jsonrpc",
    aria2RpcSecret: "",
    aria2AutoStart: true,
    aria2Executable: "aria2c",
    aria2AutoRename: true,
    aria2RenameStyle: "compact",
    aria2RenameFormat: "",
    aria2RenameTitleCase: false,
    aria2RenameEnrich: false,
    aria2RenameLanguage: "zh-CN",
    aria2RenameSubtitle: true,
    tmdbApiKey: "",
    aria2DeleteAfterUpload: true,
    pipelineEnabled: true,
  };
  if (!existsSync(CONFIG_PATH)) return defaults;
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
  const merged = { ...defaults, ...cfg };
  // 即使旧文件残留 token 字段，也不参与运行逻辑。
  delete merged.token;
  return merged;
}
function saveConfig(patch) {
  const cfg = { ...loadConfig(), ...patch };
  // token 一律走独立文件，防止再被写回 config.json。
  delete cfg.token;
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
  return cfg;
}

function loadAuthToken() {
  try {
    if (!existsSync(AUTH_TOKEN_PATH)) return "";
    const raw = JSON.parse(readFileSync(AUTH_TOKEN_PATH, "utf8").replace(/^\uFEFF/, ""));
    return String(raw.token || "").trim();
  } catch {
    return "";
  }
}

function saveAuthToken(token) {
  mkdirSync(dirname(AUTH_TOKEN_PATH), { recursive: true });
  writeFileSync(AUTH_TOKEN_PATH, JSON.stringify({ token: String(token || "").trim() }, null, 2), "utf8");
}

function getEffectiveToken(cfg = {}) {
  return String(cfg.token || loadAuthToken()).trim();
}

function migrateLegacyToken() {
  if (!existsSync(CONFIG_PATH)) return;
  let raw;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const legacyToken = String(raw.token || "").trim();
  if (legacyToken && !loadAuthToken()) saveAuthToken(legacyToken);
  if (Object.prototype.hasOwnProperty.call(raw, "token")) {
    delete raw.token;
    writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2), "utf8");
  }
}

migrateLegacyToken();

// Server requests use only the minimum headers.
// Cloudflare browser challenges cannot be executed by Node fetch; challenge pages are converted to readable errors.
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const CLOUDFLARE_CHALLENGE_MESSAGE = "EMOS \u63a5\u53e3\u89e6\u53d1\u4e86 Cloudflare \u6d4f\u89c8\u5668\u9a8c\u8bc1\uff0c\u670d\u52a1\u5668\u65e0\u6cd5\u76f4\u63a5\u5b8c\u6210\u6311\u6218\u3002\u8bf7\u5148\u5728\u6d4f\u89c8\u5668\u6253\u5f00 EMOS \u9875\u9762\u5b8c\u6210\u9a8c\u8bc1\u540e\u518d\u91cd\u8bd5\uff1b\u5982\u679c\u4ecd\u5931\u8d25\uff0c\u8bf7\u6539\u7528\u6d4f\u89c8\u5668\u76f4\u4f20\u672c\u5730\u6587\u4ef6\u3002";
function isCloudflareChallenge(text, contentType = "") {
  return /text\/html/i.test(contentType) || /Just a moment|cf-chl|challenge-platform|Enable JavaScript and cookies to continue/i.test(String(text || ""));
}
// 服务端一律走 apiBaseUrl（api.emos.best，无 Cloudflare 挑战）。
// cfg.baseUrl（emos.best）自此只服务于浏览器直连和登录回调。
async function emosFetch(cfg, path, { method = "GET", body, headers = {}, baseUrl = cfg.apiBaseUrl || cfg.uploadApiBaseUrl } = {}) {
  const h = { "User-Agent": UA, Accept: "*/*", ...headers };
  const token = getEffectiveToken(cfg);
  if (token) h["Authorization"] = "Bearer " + token;
  if (body && typeof body === "object") {
    h["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  return fetch(new URL(path, baseUrl), { method, headers: h, body });
}

async function emosJson(cfg, path, options = {}) {
  const r = await emosFetch(cfg, path, options);
  const contentType = r.headers.get("content-type") || "";
  const text = await r.text();
  if (isCloudflareChallenge(text, contentType)) {
    const error = new Error(CLOUDFLARE_CHALLENGE_MESSAGE);
    error.authFailed = true;
    throw error;
  }
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) {
    const message = data?.message || data?.error || text || `HTTP ${r.status}`;
    const error = new Error(String(message).slice(0, 500));
    if (r.status === 401 || r.status === 403) error.authFailed = true;
    throw error;
  }
  return data;
}

const identifier = createIdentifier(emosJson);

function getTelegramConfigPublic(cfg) {
  return {
    allowedUserIds: Array.isArray(cfg.telegramAllowedUserIds) ? cfg.telegramAllowedUserIds : [],
    hasBotToken: Boolean(cfg.telegramBotToken),
    pollingEnabled: Boolean(cfg.telegramPollingEnabled),
    pollingRunning: Boolean(telegramPoller.running),
    lastUpdateId: telegramPoller.offset ? telegramPoller.offset - 1 : null,
    lastError: telegramPoller.lastError,
  };
}

function getAria2ConfigPublic(cfg, aria2 = null) {
  return {
    downloadDir: cfg.aria2DownloadDir || "data/aria2-downloads",
    aria2RpcUrl: cfg.aria2RpcUrl || "http://127.0.0.1:6800/jsonrpc",
    hasAria2Secret: Boolean(getAria2Secret(cfg)),
    aria2AutoStart: cfg.aria2AutoStart !== false,
    aria2Executable: cfg.aria2Executable || "aria2c",
    autoRename: cfg.aria2AutoRename !== false,
    renameStyle: cfg.aria2RenameStyle === "full" ? "full" : "compact",
    renameFormat: cfg.aria2RenameFormat || "",
    renameTitleCase: cfg.aria2RenameTitleCase === true,
    renameEnrich: cfg.aria2RenameEnrich === true,
    renameLanguage: cfg.aria2RenameLanguage || "zh-CN",
    renameSubtitle: cfg.aria2RenameSubtitle !== false,
    hasTmdbKey: Boolean(cfg.tmdbApiKey),
    deleteAfterUpload: cfg.aria2DeleteAfterUpload !== false,
    pipelineEnabled: cfg.pipelineEnabled !== false,
    aria2,
    activeTask: getAria2TaskPublic(),
  };
}

function normalizeTelegramUserIds(value) {
  if (Array.isArray(value)) return value.map(String).map((id) => id.trim()).filter(Boolean);
  return String(value || "")
    .split(/[\s,，]+/)
    .map((id) => id.trim())
    .filter(Boolean);
}

function isTelegramAllowed(cfg, userId) {
  const allowed = normalizeTelegramUserIds(cfg.telegramAllowedUserIds);
  return allowed.includes(String(userId));
}

function getTelegramApiBase(cfg) {
  if (!cfg.telegramBotToken) throw new Error("未配置 Telegram Bot Token");
  return `https://api.telegram.org/bot${cfg.telegramBotToken}`;
}

async function telegramApi(cfg, method, body = {}) {
  const r = await fetch(`${getTelegramApiBase(cfg)}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) {
    throw new Error(data.description || `Telegram ${method} HTTP ${r.status}`);
  }
  return data.result;
}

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

// 同步 Telegram 客户端的命令菜单（输入 / 时弹出的列表），失败静默。
async function syncTelegramCommands(cfg) {
  if (!cfg.telegramBotToken) return;
  try {
    await telegramApi(cfg, "setMyCommands", {
      commands: [
        { command: "add", description: "搜索资源并加入片单" },
        { command: "dl", description: "把直链或 alist 链接加入下载队列" },
        { command: "pipeline", description: "开关自动流水线（on/off）" },
        { command: "lines", description: "查询可用线路" },
        { command: "id", description: "查看你的 Telegram user id" },
      ],
    });
  } catch { /* 静默 */ }
}

const telegramPoller = {
  running: false,
  stopping: false,
  offset: 0,
  lastError: "",
};

async function telegramGetUpdates(cfg) {
  const params = new URLSearchParams({
    timeout: "25",
    allowed_updates: JSON.stringify(["message", "callback_query"]),
  });
  if (telegramPoller.offset) params.set("offset", String(telegramPoller.offset));
  const r = await fetch(`${getTelegramApiBase(cfg)}/getUpdates?${params.toString()}`);
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) {
    throw new Error(data.description || `Telegram getUpdates HTTP ${r.status}`);
  }
  return Array.isArray(data.result) ? data.result : [];
}

function startTelegramPolling() {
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

function stopTelegramPolling() {
  telegramPoller.stopping = true;
  telegramPoller.running = false;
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
      telegramPoller.lastError = e.message;
      console.log(`Telegram polling 错误: ${e.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  telegramPoller.running = false;
  telegramPoller.stopping = false;
}

function clipText(text, max = 3900) {
  const value = String(text || "");
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function formatTelegramVideo(video, index) {
  const type = video.video_type === "movie" ? "电影" : video.video_type === "tv" ? "电视剧" : (video.video_type || "-");
  const year = String(video.video_date_air || video.date_air || "").slice(0, 4) || "-";
  return `${index + 1}. ${video.video_title || "未命名"} (${type}, ${year})`;
}

function formatTelegramWatch(watch, index) {
  const count = watch.video_count ?? 0;
  return `${index + 1}. ${watch.name || "未命名片单"} (${count} 视频)`;
}

function formatTelegramLine(line, index) {
  const self = line.is_self ? "自己添加" : "公共";
  const tagline = line.tagline ? `\n   ${line.tagline}` : "";
  return `${index + 1}. ${line.name || "-"} · ${self}${tagline}\n   ${line.url || "-"}`;
}

function inlineKeyboardFromItems(items, buildText, buildData) {
  return {
    inline_keyboard: items.map((item, index) => ([{
      text: clipText(buildText(item, index), 64),
      callback_data: buildData(item, index),
    }])),
  };
}

const DIRECT_LINK_LIMIT = 2000;
const ARIA2_QUEUE_FILE = join(ROOT, "data", "aria2-queue.json");
// 持久化下载队列：aria2Task 现在是持久的，重启后恢复。
let aria2Task = null;
let aria2Process = null;
let aria2LaunchError = "";
let aria2TaskRunnerActive = false;
let aria2QueuePaused = false;
let lastDownloadScan = null;
const managedUploadJobs = new Map();
const managedUploadByPath = new Map();
const MANAGED_UPLOAD_JOBS_FILE = join(ROOT, "data", "managed-upload-jobs.json");
const MANAGED_UPLOAD_JOBS_MAX = 500;
const ARIA2_CACHE_EXT = ".aria2";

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
    const raw = JSON.parse(readFileSync(PIPELINE_FILE, "utf8").replace(/^\uFEFF/, ""));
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

// token 失效时停住整条流水线：保留所有队列项、不删任何本地文件，等人重新登录。
function haltPipelineForAuth(cfg, message) {
  pipeline.status = "auth_required";
  savePipeline();
  notifyTelegram(cfg, "⚠️ EMOS 登录已失效，流水线已暂停。\n原因：" + String(message || "").slice(0, 200) + "\n请重新登录后恢复。");
}


function saveManagedUploadJobs() {
  try {
    mkdirSync(dirname(MANAGED_UPLOAD_JOBS_FILE), { recursive: true });
    const jobs = Array.from(managedUploadJobs.values())
      .sort((a, b) => (String(a.createdAt || "") < String(b.createdAt || "") ? 1 : -1))
      .slice(0, MANAGED_UPLOAD_JOBS_MAX)
      .map((job) => ({
        id: job.id,
        relativePath: job.relativePath,
        name: job.name,
        itemType: job.itemType,
        itemId: job.itemId,
        storage: job.storage,
        uploadOnly: Boolean(job.uploadOnly),
        deleteAfterSuccess: Boolean(job.deleteAfterSuccess),
        status: job.status,
        progress: Number(job.progress || 0),
        error: job.error || "",
        deleted: Boolean(job.deleted),
        fileId: job.fileId || "",
        cancelled: Boolean(job.cancelled),
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      }));
    const tmp = MANAGED_UPLOAD_JOBS_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(jobs, null, 2), "utf8");
    renameSync(tmp, MANAGED_UPLOAD_JOBS_FILE);
  } catch (e) {
    console.error("保存本地上传任务失败:", e.message);
  }
}

function restoreManagedUploadJobs() {
  try {
    if (!existsSync(MANAGED_UPLOAD_JOBS_FILE)) return;
    const raw = JSON.parse(readFileSync(MANAGED_UPLOAD_JOBS_FILE, "utf8").replace(/^\uFEFF/, ""));
    const jobs = Array.isArray(raw) ? raw : [];
    for (const saved of jobs) {
      if (!saved?.id || !saved?.relativePath) continue;
      const job = {
        id: String(saved.id),
        relativePath: String(saved.relativePath),
        name: String(saved.name || ""),
        itemType: String(saved.itemType || ""),
        itemId: Number(saved.itemId) || 0,
        storage: String(saved.storage || "auto"),
        uploadOnly: Boolean(saved.uploadOnly),
        deleteAfterSuccess: Boolean(saved.deleteAfterSuccess),
        status: String(saved.status || "failed"),
        progress: Number(saved.progress || 0),
        error: String(saved.error || ""),
        deleted: Boolean(saved.deleted),
        fileId: String(saved.fileId || ""),
        cancelled: Boolean(saved.cancelled),
        createdAt: saved.createdAt || new Date().toISOString(),
        updatedAt: saved.updatedAt || new Date().toISOString(),
        uploadToken: null,
      };
      managedUploadJobs.set(job.id, job);
      if (job.cancelled && ["queued", "uploading"].includes(job.status)) {
        job.status = "cancelled";
        job.error = "上传已取消";
      }
      if (["queued", "uploading"].includes(job.status)) {
        managedUploadByPath.set(job.relativePath.toLowerCase(), job.id);
        job.status = "queued";
        job.error = "";
        enqueueManagedUpload(job.id);
      }
    }
  } catch (e) {
    console.error("恢复本地上传任务失败:", e.message);
  }
}

function guessDirectFileName(rawUrl, index) {
  try {
    const url = new URL(rawUrl);
    const pathName = decodeURIComponent(url.pathname || "");
    return safeDownloadName(basename(pathName), `download-${index + 1}.bin`);
  } catch {
    return `download-${index + 1}.bin`;
  }
}

// ---------- alist / OpenList 目录链接解析 ----------
const ALIST_LIST_LIMIT = 2000; // 单个 alist 目录展开的最大文件数

// 识别 alist/OpenList 链接：/s/{share_id} 分享 或 多级目录路径（如 /quark_DL/xxx/yyy）
function isAlistShareUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.replace(/\/+$/, "");
    // 排除纯文件直链（带扩展名）和 API 路径
    if (/\.(mp4|mkv|mov|avi|webm|m4v|ts|m2ts|wmv|flv|zip|rar|7z|iso|bin|txt|pdf|srt|ass|mp3|flac|jpg|jpeg|png|gif)$/i.test(path)) return false;
    // /s/ 分享 或 多级目录路径（≥2 段）；单段无扩展名（如 /download）按直链处理
    const segments = path.split("/").filter(Boolean);
    return /^\/s\/[^/]+/.test(path) || /^\/d(?:\/|$)/.test(path) || (segments.length >= 2 && !/^\/api\//.test(path));
  } catch {
    return false;
  }
}

function alistShareParts(rawUrl) {
  const url = new URL(rawUrl);
  const base = `${url.protocol}//${url.host}`;
  const path = decodeURIComponent(url.pathname.replace(/\/+$/, ""));
  const match = path.match(/^\/s\/([^/]+)(.*)$/);
  if (!match) return null;
  const shareId = match[1];
  const subPath = match[2] || "/";
  return { base, shareId, subPath: subPath.startsWith("/") ? subPath : "/" + subPath };
}

// 调用新版 alist 公开分享列表 API
async function alistPublicList(base, shareId, path, password, token = "") {
  const r = await fetch(`${base}/api/public/share/list`, {
    method: "POST",
    headers: getOpenListHeaders(token),
    body: JSON.stringify({ share_id: shareId, path: path || "/", password: password || "", token: token || "", page: 1, per_page: 200 }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`alist API ${r.status}: ${r.statusText}`);
  const data = await r.json();
  if (data?.code !== 200) throw new Error(`alist API 错误 ${data?.code}: ${data?.message || "未知错误"}`);
  return data?.data?.content || [];
}

// OpenList / alist 目录路径解析。
// 公开目录的网页可以正常展示，但 /api/fs/list 在部分版本/配置下会要求
// Authorization，因此先用公开页面的 /d/{path} 作为兜底入口；如果 API 可匿名访问，
// 仍优先使用 API 获取 raw_url。
function buildPublicFileUrl(base, path) {
  const normalized = String(path || "/").replace(/^\/+/, "");
  return `${base}/d/${normalized.split("/").map((part) => encodeURIComponent(part)).join("/")}`;
}

function getOpenListHeaders(token = "") {
  const headers = { "Content-Type": "application/json", "User-Agent": UA, Accept: "application/json" };
  const auth = String(token || "").trim();
  // AList/OpenList 的 Authorization 是原始 JWT，不加 Bearer 前缀。
  if (auth) headers.Authorization = auth;
  return headers;
}

// 缓存 guest 登录 token，避免每个文件都重新登录。
const alistGuestTokenCache = new Map();

async function getAlistGuestToken(base) {
  if (alistGuestTokenCache.has(base)) return alistGuestTokenCache.get(base);
  try {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: getOpenListHeaders(""),
      body: JSON.stringify({ username: "guest", password: "" }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await r.json();
    if (data?.code === 200 && data?.data?.token) {
      alistGuestTokenCache.set(base, data.data.token);
      return data.data.token;
    }
  } catch { /* guest 登录失败，忽略，后续走无 token 流程 */ }
  return "";
}

function getListContent(data) {
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.content)) return data.data.content;
  if (Array.isArray(data?.content)) return data.content;
  return [];
}

function isListDirectory(item) {
  return item?.is_dir === true || item?.type === 1 || item?.type === "folder" || item?.message === "folder";
}

function getListItemUrl(item) {
  return item?.raw_url || item?.download_url || item?.url || "";
}

async function openListList(base, path, token = "") {
  const payload = { path: path || "/", password: "", page: 1, per_page: 200, refresh: false };
  // 先确定可用 token：手动传入 > guest 登录 > 空。
  let authToken = String(token || "").trim();
  if (!authToken) authToken = await getAlistGuestToken(base);
  const endpoints = ["/api/fs/list", "/api/public/path"];
  const errors = [];
  for (const endpoint of endpoints) {
    let r, raw = "";
    try {
      r = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: getOpenListHeaders(authToken),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      raw = await r.text();
    } catch (e) {
      errors.push(`${endpoint} 请求失败: ${e.message}`);
      continue;
    }
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 非 JSON 响应 */ }
    if (!r.ok) {
      errors.push(`${endpoint} ${r.status}: ${r.statusText}${raw ? ` · ${raw.slice(0, 200)}` : ""}`);
      continue;
    }
    if (data?.code !== 200) {
      errors.push(`${endpoint} 错误 ${data?.code ?? "undefined"}: ${data?.message || raw.slice(0, 200) || "未知错误"}`);
      continue;
    }
    const content = data?.data?.content || (Array.isArray(data?.data) ? data.data : data?.content) || [];
    if (Array.isArray(content)) return content;
    errors.push(`${endpoint} 返回非列表格式`);
  }
  throw new Error(`列表 API 全部失败：${errors.join(" | ")}`);
}

async function openListGet(base, path, token = "") {
  const payload = { path: path || "/", password: "" };
  let authToken = String(token || "").trim();
  if (!authToken) authToken = await getAlistGuestToken(base);
  const endpoints = ["/api/fs/get", "/api/public/path"];
  const errors = [];
  for (const endpoint of endpoints) {
    let r, raw = "";
    try {
      r = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: getOpenListHeaders(authToken),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      raw = await r.text();
    } catch (e) {
      errors.push(`${endpoint} 请求失败: ${e.message}`);
      continue;
    }
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 非 JSON */ }
    if (!r.ok) { errors.push(`${endpoint} ${r.status}: ${r.statusText}${raw ? ` · ${raw.slice(0, 200)}` : ""}`); continue; }
    if (data?.code !== 200) { errors.push(`${endpoint} 错误 ${data?.code ?? "undefined"}: ${data?.message || raw.slice(0, 200) || "未知错误"}`); continue; }
    const d = data?.data;
    if (Array.isArray(d)) return d[0] || null;
    if (d && typeof d === "object") return d;
    errors.push(`${endpoint} 返回非对象格式`);
  }
  throw new Error(`文件 API 全部失败：${errors.join(" | ")}`);
}

async function expandOpenListPath(base, path, token = "", depth = 0, acc = []) {
  if (depth > 6) return acc;
  const content = await openListList(base, path, token);
  for (const item of content) {
    if (acc.length >= ALIST_LIST_LIMIT) break;
    const childPath = path === "/" ? "/" + item.name : path + "/" + item.name;
    if (isListDirectory(item)) {
      await expandOpenListPath(base, childPath, token, depth + 1, acc);
    } else if (item?.name) {
      // 优先用 raw_url（夸克 CDN 直链），否则记录路径稍后 fs/get
      acc.push({ name: item.name, size: Number(item.size) || 0, path: childPath, rawUrl: getListItemUrl(item) });
    }
  }
  return acc;
}

async function resolveOpenListDir(rawUrl, token = "") {
  const url = new URL(rawUrl);
  const base = `${url.protocol}//${url.host}`;
  const pathname = decodeURIComponent(url.pathname.replace(/\/+$/, ""));
  // /d/{path} 是公开目录页面，API 需要实际挂载路径，不包含 /d 前缀。
  const path = pathname.replace(/^\/d(?=\/|$)/, "") || "/";
  const items = await expandOpenListPath(base, path, token, 0, []);
  // 逐文件获取 raw_url（并发限制 5）
  const results = [];
  const queue = items.slice();
  const workers = Array.from({ length: Math.min(5, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try {
        const info = item.rawUrl ? null : await openListGet(base, item.path, token);
        const raw = item.rawUrl || getListItemUrl(info);
        // sourcePath 保留源站逻辑路径，供下载后重命名提取剧名/季号；raw_url 常常是无上下文的 CDN 签名直链。
        if (raw) results.push({ url: raw, name: item.name, size: item.size, sourcePath: item.path });
        else results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size, sourcePath: item.path });
      } catch (e) {
        // fs/get 失败时退回 /d/ 路径
        results.push({ url: buildPublicFileUrl(base, item.path), name: item.name, size: item.size, sourcePath: item.path });
      }
    }
  });
  await Promise.all(workers);
  return results;
}

async function expandAlistShare(parts, password, token, depth = 0, acc = []) {
  if (depth > 6) return acc;
  const content = await alistPublicList(parts.base, parts.shareId, parts.subPath, password, token);
  for (const item of content) {
    if (acc.length >= ALIST_LIST_LIMIT) break;
    if (isListDirectory(item)) {
      const childSub = parts.subPath === "/" ? "/" + item.name : parts.subPath + "/" + item.name;
      await expandAlistShare({ ...parts, subPath: childSub }, password, token, depth + 1, acc);
    } else if (item?.name) {
      // download_url 是 /sd/{share_id}/... 带签名直链，绝对化后可直接下载
      const dl = item.download_url ? new URL(item.download_url, parts.base).toString() : "";
      if (dl) {
        const sourcePath = (parts.subPath === "/" ? "" : parts.subPath) + "/" + item.name;
        acc.push({ url: dl, name: item.name, size: Number(item.size) || 0, sourcePath });
      }
    }
  }
  return acc;
}

async function resolveAlistLinks(rawUrl, token = "") {
  const parts = alistShareParts(rawUrl);
  if (parts) {
    // /s/ 分享链接：走公开分享 API
    return expandAlistShare(parts, "", token, 0, []);
  }
  // 普通目录路径（OpenList / alist 匿名目录）：走 fs/list + fs/get
  return resolveOpenListDir(rawUrl, token);
}

async function normalizeDirectLinks(value, { alistToken = "", expandAlist = true } = {}) {
  let input = value;
  if (typeof input === "string") input = input.split(/\r?\n/);
  if (!Array.isArray(input)) input = [];
  const links = [];
  const usedNames = new Map();
  for (const rawItem of input) {
    const item = typeof rawItem === "string" ? { url: rawItem } : (rawItem || {});
    const rawUrl = String(item.url || "").trim();
    if (!rawUrl) continue;
    let url;
    try {
      url = new URL(rawUrl);
      if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
    } catch {
      throw new Error(`无效的 HTTP/HTTPS 直链：${rawUrl.slice(0, 120)}`);
    }
    // alist 目录链接：展开为目录内文件直链
    if (expandAlist && isAlistShareUrl(rawUrl)) {
      let alistItems;
      try {
        alistItems = await resolveAlistLinks(rawUrl, alistToken);
      } catch (e) {
        throw new Error(`解析 alist 目录失败：${e.message}`);
      }
      if (!alistItems.length) throw new Error(`alist 目录无文件：${rawUrl.slice(0, 120)}`);
      for (const al of alistItems) {
        if (links.length >= DIRECT_LINK_LIMIT) break;
        const name = safeDownloadName(al.name, `alist-${links.length + 1}.bin`);
        const count = usedNames.get(name.toLowerCase()) || 0;
        usedNames.set(name.toLowerCase(), count + 1);
        const extension = extname(name);
        const stem = extension ? name.slice(0, -extension.length) : name;
        const finalName = count ? `${stem} (${count + 1})${extension}` : name;
        links.push({ id: randomUUID(), url: al.url.toString(), name: finalName, path: finalName, size: al.size || 0, sourcePath: al.sourcePath || "" });
      }
      continue;
    }
    const baseName = safeDownloadName(item.name || guessDirectFileName(url.toString(), links.length), `download-${links.length + 1}.bin`);
    const count = usedNames.get(baseName.toLowerCase()) || 0;
    usedNames.set(baseName.toLowerCase(), count + 1);
    const extension = extname(baseName);
    const stem = extension ? baseName.slice(0, -extension.length) : baseName;
    const name = count ? `${stem} (${count + 1})${extension}` : baseName;
    // 优先沿用调用方带来的 sourcePath（前端把已展开的目录项回传给 /api/aria2/task/start 时会带上）；
    // 单文件直链没有 sourcePath，直接用 URL 路径本身作为上下文。
    let sourcePath = String(item.sourcePath || "");
    if (!sourcePath) {
      try { sourcePath = decodeURIComponent(url.pathname || ""); } catch { sourcePath = url.pathname || ""; }
    }
    links.push({ id: randomUUID(), url: url.toString(), name, path: name, size: Number(item.size) || 0, sourcePath });
    if (links.length >= DIRECT_LINK_LIMIT) break;
  }
  if (!links.length) throw new Error("请至少提供一个 HTTP/HTTPS 下载直链");
  return links;
}

function getAria2TaskPublic() {
  if (!aria2Task) return null;
  const { id, status, stage, progress, total, done, message, error, results, createdAt, updatedAt, currentDownload, queue, outputDir, failures, cacheFiles } = aria2Task;
  const currentCacheFiles = scanAria2CacheFiles(resolveAria2DownloadDir(loadConfig()));
  aria2Task.cacheFiles = currentCacheFiles;
  return {
    id, status, stage, progress, total, done, message, error,
    results, createdAt, updatedAt, currentDownload, queue, outputDir, failures, cacheFiles: currentCacheFiles,
    paused: aria2QueuePaused,
  };
}

// ---------- 持久化下载队列 ----------
// 将队列持久化到文件
function persistAria2Queue() {
  if (!aria2Task) return;
  try {
    mkdirSync(dirname(ARIA2_QUEUE_FILE), { recursive: true });
    const data = {
      id: aria2Task.id,
      status: aria2Task.status,
      stage: aria2Task.stage,
      createdAt: aria2Task.createdAt,
      updatedAt: aria2Task.updatedAt || new Date().toISOString(),
      outputDir: aria2Task.outputDir || "",
      paused: aria2QueuePaused,
      queue: (aria2Task.queue || []).map((item) => ({
        id: item.id,
        url: item.url,
        name: item.name,
        path: item.path || item.name,
        sourcePath: item.sourcePath || "",
        status: item.status,
        progress: item.progress || 0,
        gid: item.gid || "",
        error: item.error || "",
        localPath: item.localPath || "",
        createdAt: item.createdAt || "",
      })),
    };
    const tmp = ARIA2_QUEUE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmp, ARIA2_QUEUE_FILE);
  } catch (e) {
    console.error("保存下载队列失败:", e.message);
  }
}

function scanAria2CacheFiles(rootDir) {
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= DIRECT_LINK_LIMIT) return;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "_diagnostics") walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(ARIA2_CACHE_EXT)) continue;
      const targetPath = fullPath.slice(0, -ARIA2_CACHE_EXT.length);
      let cacheSize = 0;
      let fileSize = 0;
      try { cacheSize = statSync(fullPath).size; } catch { /* 文件可能正在被 aria2 删除 */ }
      try { fileSize = existsSync(targetPath) ? statSync(targetPath).size : 0; } catch { /* ignore */ }
      files.push({
        name: basename(targetPath),
        relativePath: relative(rootDir, targetPath).replace(/\\/g, "/"),
        localPath: targetPath,
        fileSize,
        cacheSize,
        status: "cache",
      });
    }
  };
  walk(rootDir);
  return files;
}

function getAria2CacheFiles() {
  return scanAria2CacheFiles(resolveAria2DownloadDir(loadConfig()));
}

// 从文件恢复队列
function restoreAria2Queue() {
  try {
    const outputDir = resolveAria2DownloadDir(loadConfig());
    const cacheFiles = scanAria2CacheFiles(outputDir);
    if (!existsSync(ARIA2_QUEUE_FILE)) {
      if (cacheFiles.length) {
        aria2Task = {
          id: randomUUID(), status: "cache", stage: "download", progress: 0, total: 0, done: 0,
          message: "发现 aria2 缓存文件，请点击恢复下载", error: "", results: [], failures: [], items: [], queue: [],
          cacheFiles, currentDownload: null, outputDir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
      }
      return;
    }
    const raw = JSON.parse(readFileSync(ARIA2_QUEUE_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object") return;
    const queue = Array.isArray(raw.queue) ? raw.queue : [];
    if (!queue.length) {
      if (cacheFiles.length) {
        aria2Task = { id: raw.id || randomUUID(), status: "cache", stage: "download", progress: 0, total: 0, done: 0,
          message: "发现 aria2 缓存文件，请点击恢复下载", error: "", results: [], failures: [], items: [], queue: [],
          cacheFiles, currentDownload: null, outputDir, createdAt: raw.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
      }
      return;
    }
    // 重启后，将 downloading 状态重置为 queued（因为 aria2 进程已停止）
    for (const item of queue) {
      if (item.status === "downloading") {
        item.status = "queued";
        item.progress = 0;
        item.gid = "";
      }
    }
    aria2QueuePaused = Boolean(raw.paused);
    for (const item of queue) {
      if (!item.localPath) {
        const match = cacheFiles.find((cache) => cache.name.toLowerCase() === String(item.name || "").toLowerCase());
        if (match) item.localPath = match.localPath;
      }
    }
    aria2Task = {
      id: raw.id || randomUUID(),
      status: aria2QueuePaused ? "paused" : (queue.some((q) => q.status === "queued") ? "running" : "complete"),
      stage: aria2QueuePaused ? "paused" : "download",
      progress: 0,
      total: 0,
      done: 0,
      message: aria2QueuePaused ? "下载已暂停" : "队列已恢复",
      error: "",
      results: [],
      failures: [],
      items: [],
      queue,
      cacheFiles,
      currentDownload: null,
      outputDir: raw.outputDir || resolveAria2DownloadDir(loadConfig()),
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    refreshAria2TaskSummary(aria2QueuePaused ? "下载已暂停" : "队列已恢复");
    persistAria2Queue();
     if (!aria2QueuePaused) runAria2Task(aria2Task.id);
  } catch (e) {
    console.error("恢复下载队列失败:", e.message);
  }
}

// 向队列追加项，自动去重（按 URL）
function appendAria2QueueItems(items) {
  if (!aria2Task) {
    aria2Task = {
      id: randomUUID(),
      status: "running",
      stage: "download",
      progress: 0,
      total: 0,
      done: 0,
      message: "队列已创建",
      error: "",
      results: [],
      failures: [],
      items: [],
      queue: [],
      currentDownload: null,
      outputDir: resolveAria2DownloadDir(loadConfig()),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
  const existingUrls = new Set(aria2Task.queue.map((item) => item.url));
  const cacheFiles = getAria2CacheFiles();
  let added = 0;
  let skipped = 0;
  for (const item of items) {
    if (existingUrls.has(item.url)) { skipped++; continue; }
    existingUrls.add(item.url);
    const cacheMatch = cacheFiles.find((cache) => cache.name.toLowerCase() === String(item.name || "").toLowerCase());
    aria2Task.queue.push({
      id: item.id,
      url: item.url,
      name: item.name,
      path: item.path || item.name,
      sourcePath: item.sourcePath || "",
      order: aria2Task.queue.length + 1,
      status: "queued",
      progress: 0,
      gid: "",
      error: "",
      // 重新添加原始 URL 时绑定同名 .aria2 缓存，避免生成新文件名并从断点继续。
      localPath: cacheMatch?.localPath || "",
      createdAt: new Date().toISOString(),
    });
    added++;
  }
  refreshAria2TaskSummary(added ? "已添加 " + added + " 个文件到队列" + (skipped ? "，跳过 " + skipped + " 个重复" : "") : (skipped ? "全部 " + skipped + " 个文件已存在" : ""));
  persistAria2Queue();
  if (!aria2QueuePaused && added > 0) runAria2Task(aria2Task.id);
  return { added, skipped };
}

function setAria2TaskPatch(patch) {
  if (!aria2Task) return;
  Object.assign(aria2Task, patch, { updatedAt: new Date().toISOString() });
}

function resolveAria2DownloadDir(cfg) {
  const raw = cfg.aria2DownloadDir || "data/aria2-downloads";
  const dir = isAbsolute(raw) ? raw : join(ROOT, raw);
  const resolved = resolve(dir);
  mkdirSync(resolved, { recursive: true });
  return resolved;
}


const DOWNLOAD_VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts", ".m2ts", ".wmv", ".flv"]);
const DOWNLOAD_SCAN_LIMIT = 5000;

function isInsideDirectory(rootDir, candidate) {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function uniqueLocalPath(candidate) {
  if (!existsSync(candidate)) return candidate;
  const extension = extname(candidate);
  const stem = extension ? candidate.slice(0, -extension.length) : candidate;
  let index = 2;
  while (existsSync(stem + " (" + index + ")" + extension)) index++;
  return stem + " (" + index + ")" + extension;
}

function scanDownloadVideos(cfg, { applyRename = cfg.aria2AutoRename !== false } = {}) {
  const rootDir = resolveAria2DownloadDir(cfg);
  const files = [];
  // 从当前 aria2 队列按文件名取源站逻辑路径，作为重命名 hint（提取剧名/季集上下文）。
  const sourceHintByFile = new Map();
  if (aria2Task && Array.isArray(aria2Task.queue)) {
    for (const item of aria2Task.queue) {
      if (item?.name && item?.sourcePath) sourceHintByFile.set(String(item.name).toLowerCase(), item.sourcePath);
    }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= DOWNLOAD_SCAN_LIMIT) return;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "_diagnostics") walk(fullPath);
        continue;
      }
if (!entry.isFile() || !DOWNLOAD_VIDEO_EXTS.has(extname(entry.name).toLowerCase()) || entry.name.endsWith(".aria2")) continue;
      // 存在对应 .aria2 控制文件 → 文件仍在下载中，保留在列表里并标记 incomplete，供前端显示「下载中」。
      const incomplete = existsSync(fullPath + ".aria2");
      // 未完成文件只在 aria2 下载任务窗口显示，下载目录文件列表仅展示已完成视频。
      if (incomplete) continue;
      let currentPath = fullPath;
      const sourceHint = sourceHintByFile.get(entry.name.toLowerCase()) || "";
      const suggestion = suggestMediaRename(fullPath, rootDir, sourceHint, cfg.aria2RenameStyle, {
        format: cfg.aria2RenameFormat,
        titleCase: cfg.aria2RenameTitleCase === true,
      });
      let renamed = false;
      let renameError = "";
      if (applyRename && suggestion.changed && !incomplete) {
        try {
          const nextPath = uniqueLocalPath(join(dirname(fullPath), suggestion.suggestedName));
          renameSync(fullPath, nextPath);
          currentPath = nextPath;
          renamed = true;
        } catch (e) {
          renameError = e.message;
        }
      }
const stat = statSync(currentPath);
      files.push({
        id: Buffer.from(relative(rootDir, currentPath).toLowerCase()).toString("base64url"),
        name: basename(currentPath),
        relativePath: relative(rootDir, currentPath).replace(/\\/g, "/"),
        size: stat.size,
        lastModified: stat.mtimeMs,
        renamed,
        renameError,
        incomplete,
        originalName: basename(fullPath),
        suggestedName: suggestion.suggestedName,
      });
    }
  };
  walk(rootDir);
  return { rootDir, files, total: files.length, limited: files.length >= DOWNLOAD_SCAN_LIMIT };
}

function resolveManagedDownloadFile(cfg, relativePath) {
  const rootDir = resolveAria2DownloadDir(cfg);
  const fullPath = resolve(rootDir, String(relativePath || ""));
  if (!isInsideDirectory(rootDir, fullPath) || !DOWNLOAD_VIDEO_EXTS.has(extname(fullPath).toLowerCase())) throw new Error("下载目录文件路径无效");
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) throw new Error("下载目录中的视频文件不存在");
  return { rootDir, fullPath };
}


function getDownloadFilePublic(rootDir, fullPath, extra = {}) {
  const stat = statSync(fullPath);
  return {
    id: Buffer.from(relative(rootDir, fullPath).toLowerCase()).toString("base64url"),
    name: basename(fullPath),
    relativePath: relative(rootDir, fullPath).replace(/\\/g, "/"),
    size: stat.size,
    lastModified: stat.mtimeMs,
    originalName: basename(fullPath),
    suggestedName: basename(fullPath),
    renamed: false,
    renameError: "",
    ...extra,
  };
}

function getAria2Secret(cfg) {
  return String(process.env.ARIA2_RPC_SECRET || cfg.aria2RpcSecret || "").trim();
}

function getAria2RpcUrl(cfg) {
  const raw = String(process.env.ARIA2_RPC_URL || cfg.aria2RpcUrl || "http://127.0.0.1:6800/jsonrpc").trim();
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
    return url.toString();
  } catch {
    throw new Error("aria2 RPC 地址无效");
  }
}

async function aria2Call(cfg, method, params = [], timeoutMs = 10000) {
  const secret = getAria2Secret(cfg);
  const rpcParams = secret ? ["token:" + secret, ...params] : params;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(getAria2RpcUrl(cfg), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "aria2." + method, params: rpcParams }),
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("aria2 RPC HTTP " + r.status);
    if (data?.error) throw new Error(data.error.message || "aria2 RPC 错误 " + data.error.code);
    return data?.result;
  } catch (e) {
    if (e?.name === "AbortError") throw new Error("连接 aria2 RPC 超时");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function getAria2Status(cfg) {
  try {
    const version = await aria2Call(cfg, "getVersion", [], 2500);
    const global = await aria2Call(cfg, "getGlobalStat", [], 2500).catch(() => ({}));
    return {
      connected: true,
      version: version?.version || "",
      enabledFeatures: Array.isArray(version?.enabledFeatures) ? version.enabledFeatures : [],
      active: Number(global?.numActive || 0),
      waiting: Number(global?.numWaiting || 0),
      stopped: Number(global?.numStopped || 0),
      managedProcess: Boolean(aria2Process && !aria2Process.killed),
    };
  } catch (e) {
    return { connected: false, error: e.message, managedProcess: Boolean(aria2Process && !aria2Process.killed) };
  }
}

function getAria2LaunchArgs(cfg) {
  const rpc = new URL(getAria2RpcUrl(cfg));
  const args = [
    "--enable-rpc=true",
    "--rpc-listen-port=" + (rpc.port || "6800"),
    "--rpc-listen-all=false",
    "--max-concurrent-downloads=1",
    "--continue=true",
    "--file-allocation=none",
    "--summary-interval=0",
    "--console-log-level=warn",
  ];
  const secret = getAria2Secret(cfg);
  if (secret) args.push("--rpc-secret=" + secret);
  return args;
}

function resolveAria2Executable(cfg) {
  const configured = String(process.env.ARIA2_EXECUTABLE || cfg.aria2Executable || "aria2c").trim() || "aria2c";
  if (isAbsolute(configured) || configured.includes("/") || configured.includes("\\")) return configured;
  const candidates = [
    join(ROOT, "tools", "aria2", "aria2c.exe"),
    process.env.USERPROFILE && join(process.env.USERPROFILE, "scoop", "shims", "aria2c.exe"),
    process.env.ChocolateyInstall && join(process.env.ChocolateyInstall, "bin", "aria2c.exe"),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || configured;
}

function formatAria2SpawnError(error, executable) {
  if (error?.code === "ENOENT") {
    return `找不到 aria2c：${executable}。请先安装 aria2（Windows 可执行 scoop install aria2），或填写 aria2c.exe 的完整路径`;
  }
  return error?.message || String(error);
}

async function ensureAria2(cfg) {
  const current = await getAria2Status(cfg);
  if (current.connected) return current;
  if (cfg.aria2AutoStart === false) throw new Error("无法连接 aria2 RPC：" + (current.error || "任务已开始"));
  const rpc = new URL(getAria2RpcUrl(cfg));
  if (!["127.0.0.1", "localhost", "::1"].includes(rpc.hostname)) {
    throw new Error("远程 aria2 RPC 无法自动启动，请先在 RPC 主机上启动 aria2");
  }
  if (aria2Process && !aria2Process.killed) throw new Error("aria2 已启动但 RPC 仍不可用：" + (current.error || "未知错误"));
  const executable = resolveAria2Executable(cfg);
  aria2LaunchError = "";
  aria2Process = spawn(executable, getAria2LaunchArgs(cfg), {
    cwd: ROOT,
    detached: false,
    windowsHide: true,
    stdio: "ignore",
  });
  aria2Process.once("error", (e) => {
    aria2LaunchError = formatAria2SpawnError(e, executable);
    aria2Process = null;
  });
  aria2Process.once("exit", (code) => {
    if (code && !aria2LaunchError) aria2LaunchError = "aria2 进程退出，代码 " + code;
    aria2Process = null;
  });
  aria2Process.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((done) => setTimeout(done, 250));
    if (aria2LaunchError) break;
    const status = await getAria2Status(cfg);
    if (status.connected) return status;
  }
  const launchError = aria2LaunchError || "RPC 未就绪，请检查端口和密钥";
  aria2LaunchError = "";
  throw new Error("启动 aria2 失败：" + launchError);
}

function aria2DownloadOptions(filePath) {
  return {
    dir: dirname(filePath),
    out: basename(filePath),
    header: ["User-Agent: " + UA],
    continue: "true",
    "allow-overwrite": "true",
    "auto-file-renaming": "false",
    "max-connection-per-server": "16",
    split: "16",
    "min-split-size": "10M",
  };
}

async function downloadDirectLink(cfg, item, filePath, onProgress, onState) {
  const gid = await aria2Call(cfg, "addUri", [[item.url], aria2DownloadOptions(filePath)]);
  if (!gid) throw new Error("aria2 未返回下载 GID");
  onState?.({ gid, status: "waiting", completedLength: 0, totalLength: 0, downloadSpeed: 0 });
  try {
    while (true) {
      const status = await aria2Call(cfg, "tellStatus", [gid, ["gid", "status", "totalLength", "completedLength", "downloadSpeed", "errorCode", "errorMessage"]]);
      const total = Number(status?.totalLength || 0);
      const loaded = Number(status?.completedLength || 0);
      onProgress?.(loaded, total);
      onState?.({ gid, status: status?.status || "waiting", completedLength: loaded, totalLength: total, downloadSpeed: Number(status?.downloadSpeed || 0) });
      if (status?.status === "complete") break;
      if (["error", "removed"].includes(status?.status)) throw new Error(status?.errorMessage || "aria2 下载失败，错误码 " + (status?.errorCode || "未知"));
      await new Promise((done) => setTimeout(done, 1000));
    }
  } catch (e) {
    await aria2Call(cfg, "remove", [gid]).catch(() => null);
    throw e;
  }
  if (!existsSync(filePath)) throw new Error("aria2 报告完成但文件不存在：" + filePath);
  return gid;
}

function buildAria2Queue(items) {
  return items.map((item, index) => ({
    id: item.id,
    url: item.url,
    name: item.name,
    path: item.name,
    order: index + 1,
    status: "queued",
    progress: 0,
    gid: "",
    error: "",
  }));
}

function refreshAria2TaskSummary(message = "") {
  if (!aria2Task) return;
  aria2Task.queue.forEach((item, index) => { item.order = index + 1; });
  const visible = aria2Task.queue.filter((item) => item.status !== "deleted");
  const completed = visible.filter((item) => item.status === "success").length;
  const failed = visible.filter((item) => item.status === "failed").length;
  const pending = visible.filter((item) => item.status === "queued").length;
  const processed = completed + failed;
  Object.assign(aria2Task, {
    total: visible.length,
    done: processed,
    progress: visible.length ? Math.round((processed / visible.length) * 100) : 0,
    failures: visible.filter((item) => item.status === "failed").map((item) => ({ name: item.name, url: item.url, error: item.error })),
    results: visible.filter((item) => ["success", "failed"].includes(item.status)).map((item) => ({ name: item.name, url: item.url, localPath: item.localPath, downloaded: item.status === "success", error: item.error || "" })),
    message: message || (aria2QueuePaused ? "下载已暂停" : pending ? "等待继续下载" : failed ? "队列完成：成功 " + completed + "，失败 " + failed : "aria2 顺序下载队列完成"),
    updatedAt: new Date().toISOString(),
  });
  persistAria2Queue();
}

function patchAria2QueueItemById(itemId, patch) {
  const item = aria2Task?.queue?.find((entry) => entry.id === itemId);
  if (!item) return null;
  Object.assign(item, patch);
  aria2Task.updatedAt = new Date().toISOString();
  persistAria2Queue();
  return item;
}

async function triggerDownloadDirectoryScan(reason = "manual") {
  const cfg = loadConfig();
  const scan = scanDownloadVideos(cfg, { applyRename: cfg.aria2AutoRename !== false });
  lastDownloadScan = { ...scan, reason, scannedAt: new Date().toISOString() };
  return lastDownloadScan;
}

async function runAria2Task(taskId) {
  if (aria2TaskRunnerActive) return;
  const task = aria2Task;
  if (!task || task.id !== taskId) return;
  if (aria2QueuePaused) return;
  aria2TaskRunnerActive = true;
  const cfg = loadConfig();
  const outputDir = resolveAria2DownloadDir(cfg);
  setAria2TaskPatch({ status: "running", stage: "download", outputDir, error: "", message: "aria2 顺序下载已开始" });
  try {
    while (true) {
      if (aria2QueuePaused) break;
      const item = task.queue.find((entry) => entry.status === "queued");
      if (!item) break;
      const itemId = item.id;
      const queueIndex = task.queue.findIndex((entry) => entry.id === itemId);
      const defaultFilePath = join(outputDir, safeDownloadName(item.name, "download-" + (queueIndex + 1) + ".bin"));
      // 暂停/失败后沿用原临时文件，交给 aria2 的 continue=true 做断点续传。
      // 没有可复用的路径时才生成不冲突的新路径。
      const savedPath = item.localPath ? resolve(String(item.localPath)) : "";
      const canResume = Boolean(savedPath && isInsideDirectory(outputDir, savedPath) && existsSync(savedPath) && statSync(savedPath).isFile());
      const filePath = canResume ? savedPath : uniqueLocalPath(defaultFilePath);
      patchAria2QueueItemById(itemId, { status: "downloading", progress: 0, error: "", gid: "", localPath: filePath });
      refreshAria2TaskSummary("下载 " + (queueIndex + 1) + "/" + task.queue.length + "：" + item.name);
      try {
        await downloadDirectLink(cfg, item, filePath, (loaded, total) => {
          patchAria2QueueItemById(itemId, { progress: total > 0 ? Math.round((loaded / total) * 100) : 0 });
        }, (currentDownload) => {
          const activeItem = patchAria2QueueItemById(itemId, { gid: currentDownload.gid, status: "downloading" });
          if (activeItem) setAria2TaskPatch({ currentDownload: { ...currentDownload, file: activeItem.name, itemId } });
        });
        const activeItem = task.queue.find((entry) => entry.id === itemId);
        if (activeItem) {
          let finalPath = filePath;
          if (cfg.aria2AutoRename !== false) {
            const renameOptions = {
              format: cfg.aria2RenameFormat,
              titleCase: cfg.aria2RenameTitleCase === true,
            };
            let suggestion = suggestMediaRename(filePath, outputDir, activeItem.sourcePath || activeItem.url, cfg.aria2RenameStyle, renameOptions);
            if (cfg.aria2RenameEnrich === true && cfg.tmdbApiKey && suggestion.suggestedName !== filePath) {
              try {
                // 联网补全：从文件名 + 源站路径上下文提取剧名/季集，再覆盖剧名/集标题/年份重算一次
                const hint = String(activeItem.sourcePath || activeItem.url || "");
                let hintPath = hint;
                try { hintPath = decodeURIComponent(new URL(hint).pathname || ""); } catch {
                  try { hintPath = decodeURIComponent(hint); } catch { hintPath = hint; }
                }
                const contextParts = hintPath.split("/").filter(Boolean).map(cleanMediaTitle).filter(Boolean);
                const fileNameBase = cleanMediaTitle(basename(filePath));
                const searchTitle = [fileNameBase, ...contextParts].find((t) => t && !/^\d+$/.test(t)) || fileNameBase;
                const baseParsed = { searchTitle };
                const epMatch = String(basename(filePath)).match(/\bS0*(\d{1,2})\s*E0*(\d{1,4})\b/i)
                  || hintPath.match(/\bS0*(\d{1,2})\s*E0*(\d{1,4})\b/i);
                if (epMatch) {
                  baseParsed.season = Number(epMatch[1]);
                  baseParsed.episode = Number(epMatch[2]);
                }
                const enriched = await enrichMediaMetadata(cfg, baseParsed);
                if (enriched) {
                  suggestion = suggestMediaRename(filePath, outputDir, activeItem.sourcePath || activeItem.url, cfg.aria2RenameStyle, {
                    ...renameOptions,
                    overrides: enriched,
                  });
                }
              } catch (e) {
                console.error("联网补全失败（降级为本地重命名）:", e.message);
              }
            }
            if (suggestion.changed) {
              const renamedPath = uniqueLocalPath(join(dirname(filePath), suggestion.suggestedName));
              renameSync(filePath, renamedPath);
              finalPath = renamedPath;
              // 字幕伴随重命名：同名 .srt/.ass 等跟随主视频改名
              if (cfg.aria2RenameSubtitle !== false) {
                try {
                  const siblings = readdirSync(dirname(filePath));
                  for (const move of subtitleCompanionMoves(basename(filePath), basename(renamedPath), siblings)) {
                    const src = join(dirname(filePath), move.name);
                    const dst = join(dirname(filePath), move.next);
                    if (existsSync(dst)) continue;
                    renameSync(src, dst);
                  }
                } catch { /* 字幕伴随改名失败不阻塞主流程 */ }
              }
            }
          }
          Object.assign(activeItem, { status: "success", progress: 100, localPath: finalPath, name: basename(finalPath), path: basename(finalPath) });
          await triggerDownloadDirectoryScan("download-complete").catch(() => null);
          if (cfg.pipelineEnabled !== false) {
            const rel = relative(outputDir, finalPath).replace(/\\/g, "/");
            addPipelineItem(rel, basename(finalPath));
            runPipeline();
          }
        }
      } catch (e) {
        patchAria2QueueItemById(itemId, { status: "failed", error: e.message });
      }
      if (task.currentDownload?.itemId === itemId) setAria2TaskPatch({ currentDownload: null });
      refreshAria2TaskSummary();
    }
    const failed = task.queue.filter((item) => item.status === "failed").length;
    const queued = task.queue.filter((item) => item.status === "queued").length;
    setAria2TaskPatch({
      status: queued ? "running" : failed ? "partial" : "success",
      stage: queued ? "download" : "complete",
      currentDownload: null,
      error: failed ? failed + " 个文件下载失败" : "",
    });
    refreshAria2TaskSummary();
  } catch (e) {
    setAria2TaskPatch({ status: "failed", stage: "failed", error: e.message, currentDownload: null, message: "下载任务失败" });
  } finally {
    aria2TaskRunnerActive = false;
    if (aria2Task?.id === taskId && !aria2QueuePaused && aria2Task.queue.some((item) => item.status === "queued")) {
      queueMicrotask(() => runAria2Task(taskId));
    }
  }
}

const app = express();
app.set("trust proxy", 1);

app.patch('/api/upload/tus', async (req, res) => {
  const uploadUrl = req.headers['x-upload-url'];
  const fileId = req.headers['x-file-id'];
  const offset = req.headers['x-upload-offset'];
  if (!uploadUrl || !fileId || offset == null) {
    return res.status(400).json({ error: 'Missing x-upload-url / x-file-id / x-upload-offset' });
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const target = uploadUrl.replace(/\/+$/, '') + '/' + fileId;
  try {
    const r = await fetch(target, {
      method: 'PATCH',
      headers: {
        'Upload-Offset': offset,
        'Content-Type': 'application/offset+octet-stream',
        'Tus-Resumable': '1.0.0',
      },
      body,
    });
    if (r.ok) {
      res.json({ ok: true, newOffset: parseInt(offset) + body.length });
    } else {
      const t = await r.text().catch(() => '');
      res.status(r.status).json({ ok: false, error: t || `HTTP ${r.status}` });
    }
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

function isStorageUnavailableMessage(message) {
  return /\u6682\u65e0.*(?:\u50a8\u5b58|\u5b58\u50a8)\u7a7a\u95f4|(?:\u50a8\u5b58|\u5b58\u50a8).*\u7a7a\u95f4.*\u53ef\u7528|no available storage|storage.*unavailable/i.test(String(message || ""));
}

function getUploadTokenFields(raw) {
  const root = raw && typeof raw === "object" ? raw : {};
  const nodes = [root];
  for (let i = 0; i < nodes.length && i < 12; i++) {
    const node = nodes[i];
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    for (const value of Object.values(node)) {
      if (value && typeof value === "object" && !Array.isArray(value)) nodes.push(value);
    }
  }
  const find = (...keys) => {
    for (const node of nodes) {
      for (const key of keys) {
        if (node[key] !== undefined && node[key] !== null && node[key] !== "") return node[key];
      }
    }
    return "";
  };
  return {
    fileId: find("file_id", "fileId"),
    uploadUrl: find("upload_url", "uploadUrl"),
    uploadType: String(find("type", "upload_type", "uploadType") || "tusd").toLowerCase(),
    multipartSize: find("multipart_size", "multipartSize") || null,
  };
}

async function getManagedUploadToken(cfg, job, fileName, fileSize, fileType) {
  const requested = String(job.storage || "auto").toLowerCase();
  const candidates = requested === "auto" ? AUTO_UPLOAD_STORAGES : [requested];
  let lastError = null;
  for (const storage of candidates) {
    try {
      const raw = await emosJson(cfg, "/api/upload/getUploadToken", {
        method: "POST",
        baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
        body: { type: "video", file_type: fileType, file_name: fileName, file_size: fileSize, file_storage: storage },
      });
      const fields = getUploadTokenFields(raw);
      if (fields.fileId && (fields.uploadType === "multipart" || fields.uploadUrl)) return fields;
      lastError = new Error("Upload token response is incomplete");
    } catch (error) {
      lastError = error;
      if (!isStorageUnavailableMessage(error.message)) throw error;
    }
  }
  throw lastError || new Error("No available storage");
}

async function uploadManagedDirect(cfg, job, fullPath, stat, uploadUrl, uploadType, fileType) {
  assertUploadNotCancelled(job);
  const headers = {
    "Content-Type": fileType || "application/octet-stream",
    "Content-Length": String(stat.size),
  };
  if (uploadType === "onedrive") {
    headers["Content-Range"] = `bytes 0-${Math.max(0, stat.size - 1)}/${stat.size}`;
  }
  const stream = createReadStream(fullPath);
  let sent = 0;
  stream.on("data", (chunk) => {
    sent += chunk.length;
    job.progress = stat.size ? Math.round((sent / stat.size) * 100) : 100;
    job.updatedAt = new Date().toISOString();
  });
  try {
    const response = await fetch(uploadUrl, { method: "PUT", headers, body: stream, duplex: "half" });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(text || `${uploadType} direct upload failed: HTTP ${response.status}`);
    }
  } finally {
    stream.destroy();
  }
}

const MULTIPART_CHUNK_MB = 50;
function pickMultipartPartSize(rawSize, fallback = MULTIPART_CHUNK_MB * 1024 * 1024) {
  if (rawSize && typeof rawSize === "object") {
    const min = Number(rawSize.min) || 0;
    const max = Number(rawSize.max) || Infinity;
    return Math.max(min, Math.min(fallback, max));
  }
  const n = Number(rawSize);
  return n > 0 ? n : fallback;
}

async function uploadManagedMultipart(cfg, job, fullPath, stat, token) {
  const fileId = token.fileId;
  const partSize = pickMultipartPartSize(token.multipartSize);
  const numChunks = Math.max(1, Math.ceil(stat.size / partSize));
  const apiBase = cfg.uploadApiBaseUrl || "https://api.emos.best";
  const rawPresigns = await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/presign`, {
    method: "POST",
    baseUrl: apiBase,
    body: { number: numChunks },
  });
  const presigns = Array.isArray(rawPresigns) ? rawPresigns : (rawPresigns?.data && Array.isArray(rawPresigns.data) ? rawPresigns.data : []);
  if (!presigns.length) throw new Error("Failed to get multipart presign urls");
  const handle = await openFile(fullPath, "r");
  const parts = [];
  let sent = 0;
  try {
    for (let i = 0; i < presigns.length; i++) {
      assertUploadNotCancelled(job);
      const item = presigns[i];
      const number = Number(item.number) || i + 1;
      const start = (number - 1) * partSize;
      const size = Math.min(partSize, stat.size - start);
      if (size <= 0) continue;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, start);
      if (!bytesRead) throw new Error(`Failed to read part ${number}`);
      const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      const url = item.upload_url || item.url || "";
      if (!url) throw new Error(`Part ${number} has no upload url`);
      const response = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
      });
      if (!response.ok) throw new Error((await response.text().catch(() => "")) || `Part ${number} upload failed: HTTP ${response.status}`);
      const etag = (response.headers.get("etag") || "").replace(/^"|"$/g, "");
      if (!etag) throw new Error(`Part ${number} missing ETag`);
      parts.push({ number, etag });
      sent += chunk.length;
      job.progress = stat.size ? Math.round((sent / stat.size) * 100) : 100;
      job.updatedAt = new Date().toISOString();
    }
  } finally {
    await handle.close();
  }
  await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/complete`, {
    method: "POST",
    baseUrl: apiBase,
    body: { parts },
  });
  return fileId;
}

async function uploadManagedFile(cfg, job, fullPath) {
  const stat = statSync(fullPath);
  const fileName = basename(fullPath);
  const extension = extname(fileName).slice(1).toLowerCase();
  const mimeTypes = { mp4: "video/mp4", mkv: "video/x-matroska", mov: "video/quicktime", avi: "video/x-msvideo", webm: "video/webm", m4v: "video/x-m4v", ts: "video/mp2t", m2ts: "video/mp2t", wmv: "video/x-ms-wmv", flv: "video/x-flv" };
  const fileType = mimeTypes[extension] || "application/octet-stream";
  const token = job.uploadToken?.fileId && (job.uploadToken?.uploadUrl || job.uploadToken?.uploadType === "multipart")
    ? job.uploadToken
    : await getManagedUploadToken(cfg, job, fileName, stat.size, fileType);
  const { fileId, uploadUrl, uploadType } = token;
  if (uploadType === "multipart") {
    await uploadManagedMultipart(cfg, job, fullPath, stat, token);
  } else if (uploadType === "onedrive" || uploadType === "r2") {
    await uploadManagedDirect(cfg, job, fullPath, stat, uploadUrl, uploadType, fileType);
  } else {
    const target = uploadUrl.replace(/\/+$/, "") + "/" + fileId;
    const handle = await openFile(fullPath, "r");
    const chunkSize = 8 * 1024 * 1024;
    let offset = 0;
    try {
      while (offset < stat.size) {
        assertUploadNotCancelled(job);
        const size = Math.min(chunkSize, stat.size - offset);
        const buffer = Buffer.allocUnsafe(size);
        const { bytesRead } = await handle.read(buffer, 0, size, offset);
        if (!bytesRead) throw new Error("Failed to read local video file");
        const response = await fetch(target, {
          method: "PATCH",
          headers: { "Upload-Offset": String(offset), "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0" },
          body: bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead),
        });
        if (!response.ok) throw new Error((await response.text().catch(() => "")) || "Chunk upload failed: HTTP " + response.status);
        offset += bytesRead;
        job.progress = stat.size ? Math.round((offset / stat.size) * 100) : 100;
        job.updatedAt = new Date().toISOString();
      }
    } finally {
      await handle.close();
    }
  }
  assertUploadNotCancelled(job);
  if (!job.uploadOnly) {
    const savePath = "/api/upload/video/save";
    await emosJson(cfg, savePath, {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
      body: { item_type: job.itemType, item_id: job.itemId, file_id: fileId },
    });
    if (job.deleteAfterSuccess && existsSync(fullPath)) unlinkSync(fullPath);
  }
  return { fileId, deleted: !job.uploadOnly && job.deleteAfterSuccess };
}

// 上传分片循环里检测取消：已取消的任务抛错中断，避免继续往 EMOS 传数据。
function assertUploadNotCancelled(job) {
  if (job.cancelled) {
    const error = new Error("上传已取消");
    throw error;
  }
}

function getManagedUploadPublic(job) {
  if (!job) return null;
  const { id, relativePath, name, status, progress, error, deleted, fileId, createdAt, updatedAt, itemType, itemId, uploadOnly, cancelled } = job;
  return { id, relativePath, name, status, progress, error, deleted, fileId, createdAt, updatedAt, itemType, itemId, uploadOnly, cancelled: Boolean(cancelled) };
}

async function runManagedUploadJob(jobId) {
  const job = managedUploadJobs.get(jobId);
  if (!job) return;
  if (job.cancelled) {
    job.status = "cancelled";
    job.updatedAt = new Date().toISOString();
    managedUploadByPath.delete(job.relativePath.toLowerCase());
    saveManagedUploadJobs();
    return;
  }
  try {
    const cfg = loadConfig();
    const { fullPath } = resolveManagedDownloadFile(cfg, job.relativePath);
    job.status = "uploading";
    job.updatedAt = new Date().toISOString();
    saveManagedUploadJobs();
    const result = await uploadManagedFile(cfg, job, fullPath);
    job.status = "success";
    job.progress = 100;
    job.fileId = result.fileId;
    job.deleted = result.deleted;
  } catch (e) {
    if (job.cancelled || /上传已取消|已被取消/i.test(String(e?.message || ""))) {
      job.status = "cancelled";
      job.error = "上传已取消";
    } else {
      job.status = "failed";
      job.error = e.message;
    }
  } finally {
    job.updatedAt = new Date().toISOString();
    managedUploadByPath.delete(job.relativePath.toLowerCase());
    saveManagedUploadJobs();
  }
}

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

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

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

function isSameOrigin(req) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

// 阻止跨站表单/脚本直接调用本地写接口（登录、上传、配置等）。
app.use("/api", (req, res, next) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: "跨站请求被拒绝" });
  }
  next();
});

function applyRequestEmosToken(cfg, req) {
  const forwardedToken = String(req.headers["x-emos-token"] || "").trim();
  if (forwardedToken) {
    cfg.token = forwardedToken;
    return;
  }
  const auth = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (auth?.[1]) cfg.token = auth[1].trim();
}

// Proxy upload-token requests through the local server to avoid browser CORS/Cloudflare issues.
// Prefer the token sent by the browser so a freshly logged-in token takes effect immediately.
app.post("/api/upload/token", async (req, res) => {
  const cfg = loadConfig();
  applyRequestEmosToken(cfg, req);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const required = ["type", "file_type", "file_name", "file_size", "file_storage"];
  const missing = required.filter((key) => body[key] === undefined || body[key] === null || body[key] === "");
  if (missing.length) return res.status(400).json({ error: `\u7f3a\u5c11\u4e0a\u4f20\u53c2\u6570\uff1a${missing.join(", ")}` });
  try {
    const raw = await emosJson(cfg, "/api/upload/getUploadToken", {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
      body,
    });
    const fields = getUploadTokenFields(raw);
    if (!fields.fileId || (fields.uploadType !== "multipart" && !fields.uploadUrl)) {
      return res.status(502).json({ error: "EMOS \u8fd4\u56de\u7684\u4e0a\u4f20\u51ed\u8bc1\u4e0d\u5b8c\u6574", response: raw });
    }
    res.json(raw);
  } catch (error) {
    res.status(502).json({ error: String(error?.message || error || "\u83b7\u53d6\u4e0a\u4f20\u51ed\u8bc1\u5931\u8d25") });
  }
});

app.post("/api/upload/save", async (req, res) => {
  const cfg = loadConfig();
  applyRequestEmosToken(cfg, req);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const kind = body.kind === "subtitle" ? "subtitle" : "video";
  const saveBody = { item_type: body.item_type, item_id: body.item_id, file_id: body.file_id };
  if (Object.values(saveBody).some((value) => value === undefined || value === null || value === "")) {
    return res.status(400).json({ error: "Missing upload save parameters" });
  }
  try {
    const raw = await emosJson(cfg, `/api/upload/${kind}/save`, {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
      body: saveBody,
    });
    res.json(raw);
  } catch (error) {
    res.status(502).json({ error: String(error?.message || error || "Upload save failed") });
  }
});

// multipart 获取分片上传地址
app.post("/api/upload/multipart/presign", async (req, res) => {
  const cfg = loadConfig();
  applyRequestEmosToken(cfg, req);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const fileId = String(body.file_id || "");
  const number = Number(body.number);
  if (!fileId || !number) return res.status(400).json({ error: "Missing file_id / number" });
  try {
    const raw = await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/presign`, {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
      body: { number },
    });
    res.json(raw);
  } catch (error) {
    res.status(502).json({ error: String(error?.message || error || "\u83b7\u53d6\u5206\u7247\u4e0a\u4f20\u5730\u5740\u5931\u8d25") });
  }
});

// multipart 分片上传代理：浏览器 -> 本地 -> R2 预签名地址
app.post("/api/upload/multipart/part", async (req, res) => {
  const uploadUrl = req.headers["x-upload-url"];
  const partNumber = req.headers["x-part-number"];
  if (!uploadUrl) return res.status(400).json({ error: "Missing x-upload-url" });
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  try {
    const r = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body,
    });
    if (r.ok) {
      const etag = (r.headers.get("etag") || "").replace(/^"|"$/g, "");
      res.json({ ok: true, number: Number(partNumber) || null, etag });
    } else {
      const t = await r.text().catch(() => "");
      res.status(r.status).json({ ok: false, error: t || `HTTP ${r.status}` });
    }
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// multipart 合并分片
app.post("/api/upload/multipart/complete", async (req, res) => {
  const cfg = loadConfig();
  applyRequestEmosToken(cfg, req);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const fileId = String(body.file_id || "");
  const parts = Array.isArray(body.parts) ? body.parts : null;
  if (!fileId || !parts) return res.status(400).json({ error: "Missing file_id / parts" });
  try {
    const raw = await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/complete`, {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
      body: { parts },
    });
    res.json(raw);
  } catch (error) {
    res.status(502).json({ error: String(error?.message || error || "\u5408\u5e76\u5206\u7247\u5931\u8d25") });
  }
});

// 读取当前配置；token 不随配置下发，浏览器端从 localStorage 恢复。
app.get("/api/config", (req, res) => {
  const cfg = loadConfig();
  res.json({
    baseUrl: cfg.baseUrl,
    uploadApiBaseUrl: cfg.uploadApiBaseUrl || "https://api.emos.best",
    loginName: cfg.loginName || "EMOS工具",
    port: cfg.port || 3000,
    hasToken: Boolean(loadAuthToken()),
  });
});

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

app.get("/api/telegram/config", async (req, res) => {
  const cfg = loadConfig();
  res.json(getTelegramConfigPublic(cfg));
});

app.post("/api/telegram/config", async (req, res) => {
  const current = loadConfig();
  const body = req.body || {};
  const patch = {
    telegramAllowedUserIds: normalizeTelegramUserIds(body.allowedUserIds),
    telegramPollingEnabled: Boolean(body.pollingEnabled),
  };
  const botToken = String(body.botToken || "").trim();
  if (botToken) patch.telegramBotToken = botToken;

  const cfg = saveConfig({ ...patch, telegramBotToken: botToken || current.telegramBotToken || "" });
  if (cfg.telegramPollingEnabled && cfg.telegramBotToken) {
    startTelegramPolling();
  } else {
    stopTelegramPolling();
  }
  if (cfg.telegramBotToken) syncTelegramCommands(cfg);
  res.json(getTelegramConfigPublic(loadConfig()));
});

app.post("/api/telegram/polling/start", async (req, res) => {
  const cfg = loadConfig();
  if (!cfg.telegramBotToken) {
    return res.status(400).json({ error: "未配置 Telegram Bot Token", ...getTelegramConfigPublic(cfg) });
  }
  saveConfig({ telegramPollingEnabled: true });
  startTelegramPolling();
  res.json(getTelegramConfigPublic(loadConfig()));
});

app.post("/api/telegram/polling/stop", async (req, res) => {
  saveConfig({ telegramPollingEnabled: false });
  stopTelegramPolling();
  res.json(getTelegramConfigPublic(loadConfig()));
});

app.get("/api/aria2/config", async (req, res) => {
  const cfg = loadConfig();
  res.json(getAria2ConfigPublic(cfg, await getAria2Status(cfg)));
});

app.post("/api/aria2/config", async (req, res) => {
  const current = loadConfig();
  const body = req.body || {};
  const secret = String(body.aria2RpcSecret || "").trim();
  const cfg = saveConfig({
    aria2DownloadDir: String(body.downloadDir || current.aria2DownloadDir || "data/aria2-downloads").trim() || "data/aria2-downloads",
    aria2RpcUrl: String(body.aria2RpcUrl || current.aria2RpcUrl || "http://127.0.0.1:6800/jsonrpc").trim() || "http://127.0.0.1:6800/jsonrpc",
    aria2RpcSecret: secret || current.aria2RpcSecret || "",
    aria2AutoStart: body.aria2AutoStart !== false,
    aria2Executable: String(body.aria2Executable || current.aria2Executable || "aria2c").trim() || "aria2c",
    aria2AutoRename: body.autoRename !== false,
    aria2RenameStyle: body.renameStyle === "full" ? "full" : "compact",
    aria2RenameFormat: String(body.renameFormat || "").trim(),
    aria2RenameTitleCase: body.renameTitleCase === true,
    aria2RenameEnrich: body.renameEnrich === true,
    aria2RenameLanguage: String(body.renameLanguage || "zh-CN").trim() || "zh-CN",
    aria2RenameSubtitle: body.renameSubtitle !== false,
    tmdbApiKey: String(body.tmdbApiKey || current.tmdbApiKey || "").trim(),
    aria2DeleteAfterUpload: body.deleteAfterUpload !== false,
    pipelineEnabled: body.pipelineEnabled !== false,
  });
  res.json(getAria2ConfigPublic(cfg, await getAria2Status(cfg)));
});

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

app.post("/api/aria2/test", async (req, res) => {
  try {
    const current = loadConfig();
    const body = req.body || {};
    const cfg = {
      ...current,
      aria2RpcUrl: String(body.aria2RpcUrl || current.aria2RpcUrl || "").trim(),
      aria2RpcSecret: String(body.aria2RpcSecret || current.aria2RpcSecret || "").trim(),
      aria2AutoStart: body.aria2AutoStart !== false,
      aria2Executable: String(body.aria2Executable || current.aria2Executable || "aria2c").trim(),
    };
    const aria2 = await ensureAria2(cfg);
    res.json({ ok: true, aria2 });
  } catch (e) {
    const cfg = loadConfig();
    res.status(503).json({ error: e.message, aria2: await getAria2Status(cfg) });
  }
});

app.post("/api/aria2/links/parse", async (req, res) => {
  try {
    const links = await normalizeDirectLinks(req.body?.links ?? req.body?.urls ?? "", { alistToken: String(req.body?.alistToken || ""), expandAlist: true });
    res.json({ links, total: links.length, limited: links.length >= DIRECT_LINK_LIMIT });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

function isAria2TaskRunning() {
  return aria2Task && ["queued", "running"].includes(aria2Task.status);
}

// 向持久队列追加下载项（去重）
app.post("/api/aria2/task/start", async (req, res) => {
  try {
    const cfg = loadConfig();
    await ensureAria2(cfg);
    const items = await normalizeDirectLinks(req.body?.links ?? req.body?.urls ?? "", { expandAlist: false });
    const { added, skipped } = appendAria2QueueItems(items);
    if (!added && skipped) return res.status(409).json({ error: "所有文件已存在于队列中", task: getAria2TaskPublic() });
    res.json({ ok: true, task: getAria2TaskPublic(), added, skipped });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 暂停下载
app.post("/api/aria2/task/pause", async (req, res) => {
  try {
    aria2QueuePaused = true;
    if (aria2Task?.currentDownload?.gid) {
      await aria2Call(loadConfig(), "forceRemove", [aria2Task.currentDownload.gid]).catch(() => null);
      const item = aria2Task.queue.find((entry) => entry.id === aria2Task.currentDownload.itemId);
      if (item) {
        patchAria2QueueItemById(item.id, { status: "queued", progress: 0, gid: "", error: "" });
      }
    }
    if (aria2Task) {
      setAria2TaskPatch({ status: "paused", stage: "paused", currentDownload: null, message: "下载已暂停", error: "" });
    }
    persistAria2Queue();
    res.json({ ok: true, task: getAria2TaskPublic() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 继续下载
app.post("/api/aria2/task/resume", async (req, res) => {
  try {
    aria2QueuePaused = false;
    if (aria2Task) {
      setAria2TaskPatch({ status: "running", stage: "download", message: "下载已继续", error: "" });
    }
    persistAria2Queue();
    if (aria2Task) runAria2Task(aria2Task.id);
    res.json({ ok: true, task: getAria2TaskPublic() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 继续下载整个队列：保留已完成项，把失败项重新排队，并从已有临时文件断点续传。
app.post("/api/aria2/task/restore", async (req, res) => {
  try {
    const cacheFiles = getAria2CacheFiles();
    if (!aria2Task) return res.status(404).json({ error: cacheFiles.length ? "发现 aria2 缓存，但没有对应下载地址；请重新添加原下载链接" : "下载队列不存在", cacheFiles });
    if (aria2Task.queue.some((item) => item.status === "downloading")) {
      return res.status(409).json({ error: "当前已有文件正在下载", task: getAria2TaskPublic() });
    }
    const retryItems = aria2Task.queue.filter((item) => item.status === "failed");
    const queuedItems = aria2Task.queue.filter((item) => item.status === "queued");
    if (!retryItems.length && !queuedItems.length) {
      const message = cacheFiles.length
        ? "发现 aria2 缓存，但缓存没有对应下载 URL。请重新添加原始下载链接，系统会按文件名自动绑定并断点续传。"
        : "没有等待下载或失败的文件";
      return res.status(409).json({ error: message, task: getAria2TaskPublic(), cacheFiles });
    }
    await ensureAria2(loadConfig());
    for (const item of aria2Task.queue) {
      if (item.status !== "failed" && item.status !== "queued") continue;
      const match = cacheFiles.find((cache) => cache.name.toLowerCase() === String(item.name || "").toLowerCase());
      if (match) item.localPath = match.localPath;
    }
    for (const item of retryItems) Object.assign(item, { status: "queued", progress: 0, gid: "", error: "" });
    aria2QueuePaused = false;
    aria2Task.cacheFiles = cacheFiles;
    setAria2TaskPatch({ status: "running", stage: "download", currentDownload: null, error: "" });
    refreshAria2TaskSummary("已恢复下载，失败文件已重新排队");
    persistAria2Queue();
    runAria2Task(aria2Task.id);
    res.json({ ok: true, task: getAria2TaskPublic(), retried: retryItems.length, restored: cacheFiles.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 保留旧接口兼容已打开的前端页面；新界面使用 /restore。
app.post("/api/aria2/task/continue", (req, res) => {
  req.url = "/api/aria2/task/restore";
  res.redirect(307, "/api/aria2/task/restore");
});

// 一键清空队列（排除下载中的任务）
app.post("/api/aria2/task/clear", (req, res) => {
  try {
    if (!aria2Task) return res.json({ ok: true, task: null });
    const downloading = aria2Task.queue.filter((item) => item.status === "downloading");
    const removed = aria2Task.queue.length - downloading.length;
    aria2Task.queue = downloading;
    refreshAria2TaskSummary("已清空 " + removed + " 个已完成/等待/失败的队列项");
    if (!downloading.length) {
      setAria2TaskPatch({ status: "complete", stage: "complete", currentDownload: null });
    }
    persistAria2Queue();
    res.json({ ok: true, task: getAria2TaskPublic(), removed });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/aria2/task/status", (req, res) => {
  res.json({ task: getAria2TaskPublic() });
});

app.post("/api/aria2/task/:itemId/retry", async (req, res) => {
  try {
    if (!aria2Task) return res.status(404).json({ error: "下载队列不存在" });
    const item = aria2Task.queue.find((entry) => entry.id === req.params.itemId);
    if (!item) return res.status(404).json({ error: "队列项不存在" });
    if (item.status === "downloading") return res.status(409).json({ error: "当前文件正在下载" });
    await ensureAria2(loadConfig());
    Object.assign(item, { status: "queued", progress: 0, gid: "", error: "" });
    setAria2TaskPatch({ status: "running", stage: "download", error: "" });
    refreshAria2TaskSummary("已加入重试队列：" + item.name);
    persistAria2Queue();
    runAria2Task(aria2Task.id);
    res.json({ ok: true, task: getAria2TaskPublic() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/aria2/task/:itemId", async (req, res) => {
  try {
    if (!aria2Task) return res.status(404).json({ error: "下载队列不存在" });
    const index = aria2Task.queue.findIndex((entry) => entry.id === req.params.itemId);
    if (index < 0) return res.status(404).json({ error: "队列项不存在" });
    const item = aria2Task.queue[index];
    if (item.status === "downloading" && item.gid) await aria2Call(loadConfig(), "forceRemove", [item.gid]).catch(() => null);
    aria2Task.queue.splice(index, 1);
    aria2Task.items = aria2Task.items.filter((entry) => entry.id !== item.id);
    if (aria2Task.currentDownload?.itemId === item.id) setAria2TaskPatch({ currentDownload: null });
    refreshAria2TaskSummary("已从下载队列删除：" + item.name);
    if (!aria2Task.queue.some((entry) => ["queued", "downloading"].includes(entry.status))) {
      const failed = aria2Task.queue.filter((entry) => entry.status === "failed").length;
      setAria2TaskPatch({ status: aria2QueuePaused ? "paused" : (failed ? "partial" : "success"), stage: aria2QueuePaused ? "paused" : "complete" });
    }
    persistAria2Queue();
    res.json({ ok: true, task: getAria2TaskPublic() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/downloads/scan", (req, res) => {
  try {
    const scan = scanDownloadVideos(loadConfig(), { applyRename: req.body?.applyRename !== false });
    lastDownloadScan = { ...scan, reason: String(req.body?.reason || "manual"), scannedAt: new Date().toISOString() };
    res.json(lastDownloadScan);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/downloads/scan", (req, res) => {
  try {
    const scan = scanDownloadVideos(loadConfig(), { applyRename: false });
    lastDownloadScan = { ...scan, reason: "refresh", scannedAt: new Date().toISOString() };
    res.json(lastDownloadScan);
  } catch (e) { res.status(500).json({ error: e.message }); }
});


app.post("/api/downloads/rename", (req, res) => {
  try {
    const cfg = loadConfig();
    const relativePath = String(req.body?.relativePath || "").replace(/\\/g, "/");
    const newName = String(req.body?.newName || "").trim();
    const { rootDir, fullPath } = resolveManagedDownloadFile(cfg, relativePath);
    const uploadKey = relativePath.toLowerCase();
    const existingId = managedUploadByPath.get(uploadKey);
    const existingJob = existingId ? managedUploadJobs.get(existingId) : null;
    if (existingJob && ["queued", "uploading"].includes(existingJob.status)) return res.status(409).json({ error: "文件正在上传，暂不能重命名" });
    if (!newName || newName === "." || newName === ".." || /[<>:"/\\|?*\x00-\x1F]/.test(newName) || /[. ]$/.test(newName) || newName.includes("..")) return res.status(400).json({ error: "新文件名无效，只能填写文件名" });
    if (basename(newName) !== newName) return res.status(400).json({ error: "新文件名不能包含目录" });
    if (!DOWNLOAD_VIDEO_EXTS.has(extname(newName).toLowerCase())) return res.status(400).json({ error: "必须保留视频文件扩展名" });
    if (extname(newName).toLowerCase() !== extname(fullPath).toLowerCase()) return res.status(400).json({ error: "不能修改视频文件扩展名" });
    const nextPath = resolve(dirname(fullPath), newName);
    if (!isInsideDirectory(rootDir, nextPath)) return res.status(400).json({ error: "目标路径无效" });
    if (resolve(nextPath).toLowerCase() !== resolve(fullPath).toLowerCase() && existsSync(nextPath)) return res.status(409).json({ error: "目标文件名已存在" });
    if (resolve(nextPath).toLowerCase() !== resolve(fullPath).toLowerCase()) renameSync(fullPath, nextPath);
    const nextRelativePath = relative(rootDir, nextPath).replace(/\\/g, "/");
    if (existingJob) {
      managedUploadByPath.delete(uploadKey);
      existingJob.relativePath = nextRelativePath;
      existingJob.name = basename(nextPath);
      managedUploadByPath.set(nextRelativePath.toLowerCase(), existingJob.id);
      saveManagedUploadJobs();
    }
    res.json({ ok: true, file: getDownloadFilePublic(rootDir, nextPath, { originalName: basename(fullPath), suggestedName: basename(nextPath), renamed: true }) });
  } catch (e) {
    const message = e?.message || "重命名失败";
    res.status(message.includes("正在上传") ? 409 : 400).json({ error: message });
  }
});

app.get("/api/downloads/file", (req, res) => {
  try {
    const { fullPath } = resolveManagedDownloadFile(loadConfig(), req.query.path);
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(fullPath);
  } catch (e) { res.status(404).json({ error: e.message }); }
});

app.post("/api/downloads/file/delete", (req, res) => {
  try {
    const cfg = loadConfig();
    const relativePath = String(req.body?.relativePath || "").replace(/\\/g, "/");
    const { fullPath } = resolveManagedDownloadFile(cfg, relativePath);
    const uploadKey = relativePath.toLowerCase();
    const existingId = managedUploadByPath.get(uploadKey);
    const existingJob = existingId ? managedUploadJobs.get(existingId) : null;
    if (existingJob && ["queued", "uploading"].includes(existingJob.status)) {
      return res.status(409).json({ error: "\u6587\u4ef6\u6b63\u5728\u4e0a\u4f20\uff0c\u6682\u4e0d\u80fd\u5220\u9664" });
    }
    unlinkSync(fullPath);
    res.json({ ok: true, deleted: true, relativePath });
  } catch (e) {
    const message = e?.message || "\u5220\u9664\u672c\u5730\u89c6\u9891\u5931\u8d25";
    res.status(message.includes("\u6b63\u5728\u4e0a\u4f20") ? 409 : 400).json({ error: message });
  }
});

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

app.post("/api/downloads/upload", (req, res) => {
  try {
    const cfg = loadConfig();
    const relativePath = String(req.body?.relativePath || "").replace(/\\/g, "/");
    const { fullPath } = resolveManagedDownloadFile(cfg, relativePath);
    const key = relativePath.toLowerCase();
    const existingId = managedUploadByPath.get(key);
    if (existingId) return res.json({ ok: true, reused: true, job: getManagedUploadPublic(managedUploadJobs.get(existingId)) });
    const itemType = String(req.body?.itemType || "").toLowerCase();
    const itemId = Number(req.body?.itemId);
    if (!/^(?:vl|ve|vp)$/.test(itemType) || !Number.isFinite(itemId) || itemId <= 0) return res.status(400).json({ error: "上传目标无效" });
    const suppliedToken = req.body?.uploadToken && typeof req.body.uploadToken === "object" ? req.body.uploadToken : null;
    const uploadToken = suppliedToken?.fileId && suppliedToken?.uploadUrl
      ? { fileId: String(suppliedToken.fileId), uploadUrl: String(suppliedToken.uploadUrl), uploadType: String(suppliedToken.uploadType || "tusd").toLowerCase() }
      : null;
    const job = createManagedUploadJob(cfg, { relativePath, fullPath, itemType, itemId, storage: req.body?.storage || "auto", uploadOnly: req.body?.uploadOnly === true, deleteAfterSuccess: req.body?.deleteAfterSuccess !== false, uploadToken });
    enqueueManagedUpload(job.id);
    res.json({ ok: true, job: getManagedUploadPublic(job) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/downloads/upload/:jobId", (req, res) => {
  const job = managedUploadJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "上传任务不存在" });
  res.json({ job: getManagedUploadPublic(job) });
});

// 取消上传：标记任务已取消。上传循环里会检测到并中断；还没轮到上传的排队任务直接置为取消。
app.post("/api/downloads/upload/:jobId/cancel", (req, res) => {
  const job = managedUploadJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "上传任务不存在" });
  if (job.status === "success" || job.status === "cancelled") return res.json({ ok: true, job: getManagedUploadPublic(job) });
  job.cancelled = true;
  if (job.status !== "uploading") {
    job.status = "cancelled";
    job.error = "上传已取消";
    job.updatedAt = new Date().toISOString();
    managedUploadByPath.delete(job.relativePath.toLowerCase());
  }
  saveManagedUploadJobs();
  res.json({ ok: true, job: getManagedUploadPublic(job) });
});

// 列出本地上传任务（页面刷新后用于恢复队列显示）
app.get("/api/downloads/uploads", (req, res) => {
  const jobs = Array.from(managedUploadJobs.values())
    .sort((a, b) => (String(a.createdAt || "") < String(b.createdAt || "") ? -1 : 1))
    .map(getManagedUploadPublic);
  res.json({ jobs });
});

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
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: `你的 Telegram user id：${userId}`,
    });
    return;
  }

  if (!isTelegramAllowed(cfg, userId)) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: "你不在白名单中。发送 /id 获取 Telegram user id 后加入配置页白名单。",
    });
    return;
  }

  if (text === "/start" || text.startsWith("/start@") || text === "/help" || text.startsWith("/help@")) {
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: [
        "EMOS Telegram 工具",
        "",
        "/add 资源名 - 搜索资源并加入片单",
        "/dl 直链或alist链接 - 加入下载队列",
        "/pipeline on|off - 开关自动流水线",
        "/lines - 查询可用线路",
        "/id - 查看你的 Telegram user id",
      ].join("\n"),
    });
    return;
  }

  if (text === "/lines" || text.startsWith("/lines@")) {
    await sendTelegramLines(cfg, chatId);
    return;
  }

  if (text === "/dl" || text.startsWith("/dl@") || text.startsWith("/dl ")) {
    const link = text.replace(/^\/dl(?:@\w+)?\s*/, "").trim();
    await handleTelegramDownload(cfg, chatId, link);
    return;
  }

  const pipelineMatch = text.match(/^\/pipeline(?:@\w+)?(?:\s+(.+))?$/);
  if (pipelineMatch) {
    await handleTelegramPipelineToggle(cfg, chatId, (pipelineMatch[1] || "").trim());
    return;
  }

  const addMatch = text.match(/^\/add(?:@\w+)?(?:\s+(.+))?$/s);
  if (addMatch) {
    const query = (addMatch[1] || "").trim();
    if (!query) {
      await telegramApi(cfg, "sendMessage", {
        chat_id: chatId,
        text: "请发送：/add 资源名",
      });
      return;
    }
    await searchTelegramVideos(cfg, chatId, query);
    return;
  }

  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: "未识别命令。发送 /help 查看可用命令。",
  });
}

async function handleTelegramCallback(cfg, callbackQuery) {
  const callbackId = callbackQuery.id;
  const chatId = callbackQuery.message?.chat?.id;
  const messageId = callbackQuery.message?.message_id;
  const userId = callbackQuery.from?.id;
  const data = String(callbackQuery.data || "");
  if (!chatId || !messageId || !userId) return;

  if (!isTelegramAllowed(cfg, userId)) {
    await telegramApi(cfg, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "你不在白名单中",
      show_alert: true,
    });
    return;
  }

  try {
    if (data.startsWith("addv:")) {
      const videoId = data.slice("addv:".length);
      await showTelegramWatchChoices(cfg, chatId, messageId, videoId);
      await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: callbackId, text: "选择目标片单" });
      return;
    }
    if (data.startsWith("addw:")) {
      const [, videoId, watchId] = data.split(":");
      await addTelegramVideoToWatch(cfg, chatId, messageId, videoId, watchId);
      await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: callbackId, text: "已提交" });
      return;
    }
    await telegramApi(cfg, "answerCallbackQuery", { callback_query_id: callbackId, text: "未知操作" });
  } catch (e) {
    await telegramApi(cfg, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: clipText(e.message, 180),
      show_alert: true,
    });
  }
}

async function sendTelegramLines(cfg, chatId) {
  try {
    const data = await emosJson(cfg, "/api/proxy/line");
    const lines = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    const text = lines.length
      ? ["可用线路：", "", ...lines.map(formatTelegramLine)].join("\n")
      : "暂无可用线路";
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: clipText(text) });
  } catch (e) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "查询线路失败：" + e.message });
  }
}

// /dl 直链：解析并加入 aria2 下载队列（支持 alist 目录展开）。
async function handleTelegramDownload(cfg, chatId, rawLink) {
  if (!rawLink) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "用法：/dl 文件直链或 alist 链接" });
    return;
  }
  try {
    await ensureAria2(cfg);
    const links = await normalizeDirectLinks(rawLink, { expandAlist: true });
    const { added, skipped } = appendAria2QueueItems(links);
    if (!added && skipped) {
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "这些文件已在下载队列中，未重复添加。" });
      return;
    }
    const names = links.slice(0, 10).map((item) => `• ${item.name}`).join("\n");
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: clipText(`已添加 ${added} 个文件到下载队列${skipped ? `（跳过 ${skipped} 个重复）` : ""}。\n${names}${links.length > 10 ? `\n…等共 ${links.length} 项` : ""}`),
    });
  } catch (e) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "加入下载队列失败：" + e.message });
  }
}

// /pipeline on|off：开关服务端自动流水线。
async function handleTelegramPipelineToggle(cfg, chatId, arg) {
  const current = cfg.pipelineEnabled !== false;
  const value = String(arg || "").toLowerCase();
  if (value === "on" || value === "true" || value === "开" || value === "启用") {
    if (current) {
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "自动流水线已经是开启状态。" });
      return;
    }
    saveConfig({ pipelineEnabled: true });
    runPipeline();
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "自动流水线已开启。" });
    return;
  }
  if (value === "off" || value === "false" || value === "关" || value === "停用") {
    if (!current) {
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "自动流水线已经是关闭状态。" });
      return;
    }
    saveConfig({ pipelineEnabled: false });
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "自动流水线已关闭。" });
    return;
  }
  await telegramApi(cfg, "sendMessage", {
    chat_id: chatId,
    text: `当前自动流水线：${current ? "开启" : "关闭"}。\n用法：/pipeline on 或 /pipeline off`,
  });
}

async function searchTelegramVideos(cfg, chatId, query) {
  try {
    const videos = await findVideosForTelegram(cfg, query);
    if (!videos.length) {
      await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: `没有找到资源：${query}` });
      return;
    }
    await telegramApi(cfg, "sendMessage", {
      chat_id: chatId,
      text: ["请选择要加入片单的资源：", "", ...videos.map(formatTelegramVideo)].join("\n"),
      reply_markup: inlineKeyboardFromItems(
        videos,
        (video, index) => `${index + 1}. ${video.video_title || "未命名"}`,
        (video) => `addv:${video.video_id}`
      ),
    });
  } catch (e) {
    await telegramApi(cfg, "sendMessage", { chat_id: chatId, text: "搜索失败：" + e.message });
  }
}

async function findVideosForTelegram(cfg, query) {
  const params = new URLSearchParams({ title: query, page: "1", page_size: "8", with_media: "1" });
  const list = await emosJson(cfg, "/api/video/list?" + params.toString()).catch(() => null);
  const listItems = Array.isArray(list?.items) ? list.items : (Array.isArray(list) ? list : []);
  if (listItems.length) return listItems;

  const fallbackParams = new URLSearchParams({ title: query, page: "1", page_size: "8", with_genre: "1" });
  const fallback = await emosJson(cfg, "/api/video/search?" + fallbackParams.toString());
  return Array.isArray(fallback?.items) ? fallback.items : (Array.isArray(fallback) ? fallback : []);
}

async function showTelegramWatchChoices(cfg, chatId, messageId, videoId) {
  const params = new URLSearchParams({ type: "video", page: "1", page_size: "100" });
  const data = await emosJson(cfg, "/api/watch?" + params.toString());
  const watches = (Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []))
    .filter((watch) => watch.is_edit_video || watch.is_self);
  if (!watches.length) {
    await telegramApi(cfg, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: "没有可编辑的片单。请先在 Web 端创建或确认片单权限。",
    });
    return;
  }
  await telegramApi(cfg, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: ["请选择目标片单：", "", ...watches.slice(0, 20).map(formatTelegramWatch)].join("\n"),
    reply_markup: inlineKeyboardFromItems(
      watches.slice(0, 20),
      (watch, index) => `${index + 1}. ${watch.name || "未命名片单"}`,
      (watch) => `addw:${videoId}:${watch.id ?? watch.watch_id}`
    ),
  });
}

async function addTelegramVideoToWatch(cfg, chatId, messageId, videoId, watchId) {
  await emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/video/${encodeURIComponent(videoId)}`, {
    method: "POST",
    body: { sort: 80, remark: null },
  });
  await telegramApi(cfg, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: `已加入片单。\n资源 ID：${videoId}\n片单 ID：${watchId}`,
  });
}

// 临时保存登录会话：uuid -> 时间戳，用于校验回调
const sessions = new Map();

/**
 * 发起快捷登录：生成 uuid，返回 EMOS 登录页地址。
 * 回调地址指向本服务的 /callback，EMOS 登录成功后会带 token 跳回这里。
 */
app.post("/api/login/start", (req, res) => {
  const cfg = loadConfig();
  if (!cfg.baseUrl || cfg.baseUrl.includes("你的emos地址"))
    return res.status(400).json({ error: "未配置 baseUrl，请先编辑 server/config.json" });
  const uuid = randomUUID();
  sessions.set(uuid, Date.now());
  // 10 分钟过期
  setTimeout(() => sessions.delete(uuid), 10 * 60 * 1000);
  const host = req.protocol + "://" + req.get("host");
  // uuid 放在回调路径里：即使 EMOS 重写 query/hash，路径仍能带回会话标识。
  const callback = host + "/callback/" + encodeURIComponent(uuid);
  const loginUrl = new URL("/link", cfg.baseUrl);
  loginUrl.searchParams.set("uuid", uuid);
  loginUrl.searchParams.set("name", cfg.loginName || "EMOS工具");
  loginUrl.searchParams.set("url", callback);
  res.json({ loginUrl, uuid });
});

/**
 * 登录回调落地页：EMOS 把 token 带到这里。
 * token 可能在 query(?token=) 或 hash 片段(#/sign?token=)中。
 * hash 不会发到服务器，所以这里始终返回一个页面，由页面 JS 提取后回传。
 */
app.get("/callback/:uuid", (req, res) => res.send(renderCallbackPage({}, req.params.uuid)));
app.post("/callback/:uuid", (req, res) => res.send(renderCallbackPage(req.body || {}, req.params.uuid)));
app.get("/callback", (req, res) => res.send(renderCallbackPage({}, String(req.query.uuid || ""))));
app.post("/callback", (req, res) => {
  const body = req.body || {};
  res.send(renderCallbackPage(body, String(body.uuid || req.query.uuid || "")));
});

function renderCallbackPage(queryParams, uuidParam) {
  if (!uuidParam) {
    return `<!doctype html><meta charset="utf-8"><title>EMOS 登录回调</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#222}h2{color:#dc2626}</style>
<h2>缺少登录会话</h2>
<p>回调地址缺少 uuid，可能是旧链接。请回到主页面重新点击“快捷登录”。</p>`;
  }
  const q = queryParams || {};
  const qKeys = Object.keys(q);
  const qTokenKey = qKeys.find((k) => tokenFieldNames.has(k.toLowerCase()));
  const qToken = qTokenKey ? q[qTokenKey] : "";
  return `<!doctype html><meta charset="utf-8"><title>EMOS 登录回调</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#222}
  h2{color:#16a34a} .err{color:#dc2626} pre{background:#f4f4f5;padding:12px;border-radius:6px;white-space:pre-wrap;word-break:break-all;font-size:12px}
  .hidden{display:none}
</style>
<h2 id="t">正在处理登录…</h2>
<p id="m" class="hidden"></p>
<pre id="dbg" class="hidden"></pre>
<script>
  // 兼容: ?token= / #/sign?token= / #token= / access_token 等
  function extractToken(hash, search){
    const combined = (hash||"") + " " + (search||"");
    const m = combined.match(/[?&#]?token=([^&\\s]+)/);
    if (m) return m[1];
    const m2 = combined.match(/[?&#]?access_token=([^&\\s]+)/);
    return m2 ? m2[1] : "";
  }
  (async function(){
    const fromServer = ${JSON.stringify(qToken)};
    const fromHash = extractToken(location.hash, location.search);
    const token = fromServer || fromHash;
    const uuid = ${JSON.stringify(uuidParam)};
    const dbg = document.getElementById("dbg");
    const t = document.getElementById("t");
    const m = document.getElementById("m");
    if(!token){
      t.textContent = "⚠ 未识别到 token";
      t.className = "err";
      dbg.classList.remove("hidden");
      dbg.textContent = "location:\\n" + location.href + "\\n\\nserver query keys: " + ${JSON.stringify(qKeys)};
      return;
    }
    try{
      // 1. 先让服务端校验会话并落盘，通过后才写入 localStorage
      const r = await fetch("/api/login/token", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({token, uuid})});
      const d = await r.json();
      if(d.ok){
        localStorage.setItem("emos_token", token);
        history.replaceState(null, "", "/callback/done");
        t.textContent="✅ 登录成功";
        m.textContent="token 已保存，可以关闭此页面。";
        m.classList.remove("hidden");
        setTimeout(()=>window.close(),1500);
      } else {
        t.textContent="⚠ 保存失败";
        t.className="err";
        m.textContent = d.error || "登录会话已失效，请重新登录";
        m.classList.remove("hidden");
      }
    }catch(e){ t.textContent="⚠ 网络错误: "+e; t.className="err"; }
  })();
</script>`;
}

const tokenFieldNames = new Set(["token", "access_token", "auth", "authorization", "t", "session"]);

/**
 * 查询登录状态：用当前 token 调 EMOS /api/sign/check
 */
app.get("/api/login/status", async (req, res) => {
  const cfg = loadConfig();
  if (!getEffectiveToken(cfg)) return res.json({ is_sign: false, hasToken: false });
  try {
    const r = await emosFetch(cfg, "/api/sign/check");
    const data = await r.json().catch(() => ({}));
    res.json({ ...data, hasToken: true, httpStatus: r.status });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e), hasToken: true });
  }
});

/**
 * 手动设置 token（粘贴 token 的兜底方式）
 */
app.post("/api/login/token", (req, res) => {
  const token = (req.body && req.body.token) || "";
  if (!token.trim()) return res.status(400).json({ error: "token 为空" });
  const uuid = String((req.body && req.body.uuid) || "").trim();
  if (uuid) {
    if (!sessions.has(uuid)) return res.status(403).json({ error: "登录会话已失效，请重新发起登录" });
    sessions.delete(uuid);
  }
  saveAuthToken(token.trim());
  if (pipeline.status === "auth_required") {
    runEmosSelfTest().then((check) => {
      if (!check.ok) return;
      pipeline.status = "idle";
      savePipeline();
      runPipeline();
    });
  }
  res.json({ ok: true });
});

/** 退出：清空 token */
app.post("/api/login/logout", (req, res) => {
  saveAuthToken("");
  res.json({ ok: true });
});

// ---------- 启动 ----------
restoreManagedUploadJobs();
const port = loadConfig().port || 3000;
restoreAria2Queue();
restorePipeline();

app.listen(port, () => {
  const cfg = loadConfig();
  console.log(`EMOS 工具已启动: http://localhost:${port}`);
  if (!cfg.baseUrl || cfg.baseUrl.includes("你的emos地址")) {
    console.log("⚠ 请先编辑 server/config.json 填入 baseUrl");
  }
  if (cfg.telegramPollingEnabled && cfg.telegramBotToken) {
    startTelegramPolling();
    console.log("Telegram polling 已启动");
  }
  runEmosSelfTest().then((r) => {
    console.log("EMOS 自检:", r.ok ? "通过 · " + r.host : "失败 · " + r.message);
  });
});











