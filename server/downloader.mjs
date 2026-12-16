import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DIRECT_LINK_LIMIT,
  getAlistAuthOptions,
  listAlistInboxVideos,
  normalizeDirectLinks,
  removeOpenListFile,
  resolveFreshAlistDownload,
} from "./alist.mjs";
import {
  DATA_DIR,
  DOWNLOAD_VIDEO_EXTS,
  ROOT,
  UA,
  getAlistInboxUrl,
  isInsideDirectory,
  loadConfig,
  resolveAria2DownloadDir,
  uniqueLocalPath,
  writeJsonAtomic,
} from "./config.mjs";
import { enrichMediaMetadata } from "./enrich.mjs";
import { preprocessDownloadInput, resolveQuarkShareToAlistItems } from "./quark.mjs";
import {
  cleanMediaTitle,
  isTechOnlyTitle,
  parseChineseNumber,
  parseMediaEpisode,
  safeDownloadName,
  subtitleCompanionMoves,
  suggestMediaRename,
} from "./rename.mjs";

const ARIA2_QUEUE_FILE = join(DATA_DIR, "aria2-queue.json");
const ALIST_INBOX_SEEN_FILE = join(DATA_DIR, "alist-inbox-seen.json");
const ALIST_INBOX_SEEN_MAX = 2000;
const ARIA2_CACHE_EXT = ".aria2";
const PERSIST_THROTTLE_MS = 5000;
const MIN_SEASON_VIDEO_BYTES = 5 * 1024 * 1024; // 过滤种子内 <5MB 的 sample 宣传片

let aria2Task = null;
let aria2Process = null;
let aria2LaunchError = "";
let aria2TaskRunnerActive = false;
let aria2QueuePaused = false;
let qbittorrentSession = { key: "", sid: "" };
let lastPersistAt = 0;
let onDownloadedFilesHook = null;
let onInboxSyncedHook = null;
let inboxSyncRunning = false;
let inboxPollTimer = null;
let inboxPollerStopped = false;

export function setOnDownloadedFilesHook(fn) {
  onDownloadedFilesHook = typeof fn === "function" ? fn : null;
}

export function setOnInboxSyncedHook(fn) {
  onInboxSyncedHook = typeof fn === "function" ? fn : null;
}

// ---------- aria2 RPC ----------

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
  const rpcParams = secret ? [`token:${secret}`, ...params] : params;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(getAria2RpcUrl(cfg), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: `aria2.${method}`, params: rpcParams }),
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`aria2 RPC HTTP ${r.status}`);
    if (data?.error) throw new Error(data.error.message || `aria2 RPC 错误 ${data.error.code}`);
    return data?.result;
  } catch (e) {
    if (e?.name === "AbortError") throw new Error("连接 aria2 RPC 超时");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function getAria2Status(cfg = loadConfig()) {
  try {
    const version = await aria2Call(cfg, "getVersion", [], 2500);
    const global = await aria2Call(cfg, "getGlobalStat", [], 2500).catch(() => ({}));
    return {
      connected: true,
      version: version?.version || "",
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
    return `找不到 aria2c：${executable}。请先安装 aria2 或在 server/config.json 配置完整路径`;
  }
  return error?.message || String(error);
}

export async function ensureAria2(cfg = loadConfig()) {
  const current = await getAria2Status(cfg);
  if (current.connected) return current;
  if (cfg.aria2AutoStart === false) throw new Error("无法连接 aria2 RPC：" + (current.error || "未就绪"));
  const rpc = new URL(getAria2RpcUrl(cfg));
  if (!["127.0.0.1", "localhost", "::1"].includes(rpc.hostname)) {
    throw new Error("远程 aria2 RPC 无法自动启动，请先在 RPC 主机上启动 aria2");
  }
  if (aria2Process && !aria2Process.killed) {
    throw new Error("aria2 已启动但 RPC 仍不可用：" + (current.error || "未知错误"));
  }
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
    if (code && !aria2LaunchError) aria2LaunchError = `aria2 进程退出，代码 ${code}`;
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

function isQuarkDownloadUrl(rawUrl) {
  try {
    return /(?:^|\.)(?:quark\.cn|uc\.cn|ucweb\.com)$/i.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

export function buildAria2DownloadOptions(filePath, downloadUrl = "", extraHeaders = [], cfg = {}, { isQuark = false } = {}) {
  const headers = Array.isArray(extraHeaders) ? extraHeaders.filter(Boolean) : [];
  const hasHeader = (name) => headers.some((h) => h.toLowerCase().startsWith(name.toLowerCase() + ":"));
  if (!hasHeader("User-Agent")) headers.push(`User-Agent: ${UA}`);
  const isDirectQuark = isQuarkDownloadUrl(downloadUrl);
  const applyQuarkCap = Boolean(isQuark || isDirectQuark);
  if (isDirectQuark && !hasHeader("Referer")) headers.push("Referer: https://pan.quark.cn/");

  const quarkSplit = Math.max(1, Math.min(16, Number(cfg.aria2QuarkSplit) || 8));
  const split = String(applyQuarkCap ? quarkSplit : 16);

  return {
    dir: dirname(filePath),
    out: basename(filePath),
    header: headers,
    continue: "true",
    "allow-overwrite": "true",
    "auto-file-renaming": "false",
    "max-connection-per-server": split,
    split,
    "min-split-size": "10M",
  };
}

async function downloadDirectLink(cfg, item, filePath, onProgress, onState) {
  let targetUrl = item.url;
  let extraHeaders = [];
  let isQuark = false;
  if (item.alistBase && item.alistPath) {
    const resolved = await resolveFreshAlistDownload(item.alistBase, item.alistPath, cfg, item.url);
    targetUrl = resolved.url;
    extraHeaders = resolved.headers;
    isQuark = Boolean(resolved.isQuark);
  }
  const gid = await aria2Call(cfg, "addUri", [[targetUrl], buildAria2DownloadOptions(filePath, targetUrl, extraHeaders, cfg, { isQuark })]);
  if (!gid) throw new Error("aria2 未返回下载 GID");
  onState?.({ downloader: "aria2", gid, status: "waiting", completedLength: 0, totalLength: 0, downloadSpeed: 0 });
  try {
    while (true) {
      if (aria2QueuePaused) {
        await aria2Call(cfg, "forceRemove", [gid]).catch(() => null);
        throw new Error("下载已暂停");
      }
      const status = await aria2Call(cfg, "tellStatus", [
        gid,
        ["gid", "status", "totalLength", "completedLength", "downloadSpeed", "errorCode", "errorMessage"],
      ]);
      const total = Number(status?.totalLength || 0);
      const loaded = Number(status?.completedLength || 0);
      onProgress?.(loaded, total);
      onState?.({
        downloader: "aria2",
        gid,
        status: status?.status || "waiting",
        completedLength: loaded,
        totalLength: total,
        downloadSpeed: Number(status?.downloadSpeed || 0),
      });
      if (status?.status === "complete") break;
      if (["error", "removed"].includes(status?.status)) {
        throw new Error(status?.errorMessage || `aria2 下载失败，错误码 ${status?.errorCode || "未知"}`);
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  } catch (e) {
    await aria2Call(cfg, "remove", [gid]).catch(() => null);
    throw e;
  }
  if (!existsSync(filePath)) throw new Error(`aria2 报告完成但文件不存在：${filePath}`);
  return { gid, paths: [filePath] };
}

// ---------- qBittorrent WebUI ----------

function getQbittorrentBaseUrl(cfg) {
  const raw = String(process.env.QBITTORRENT_URL || cfg.qbittorrentUrl || "http://127.0.0.1:8080")
    .trim()
    .replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
    return url.toString().replace(/\/+$/, "");
  } catch {
    throw new Error("qBittorrent WebUI 地址无效");
  }
}

function getQbittorrentKey(cfg) {
  return [
    getQbittorrentBaseUrl(cfg),
    String(cfg.qbittorrentUsername || "admin"),
    String(process.env.QBITTORRENT_PASSWORD || cfg.qbittorrentPassword || ""),
  ].join("\n");
}

async function qbittorrentLogin(cfg) {
  const base = getQbittorrentBaseUrl(cfg);
  const body = new URLSearchParams({
    username: String(cfg.qbittorrentUsername || "admin"),
    password: String(process.env.QBITTORRENT_PASSWORD || cfg.qbittorrentPassword || ""),
  });
  const response = await fetch(`${base}/api/v2/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body,
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text().catch(() => "");
  if (!response.ok || !/^ok\.?$/i.test(text.trim())) {
    throw new Error(text.trim() || `qBittorrent 登录失败：HTTP ${response.status}`);
  }
  const cookie = response.headers.get("set-cookie") || "";
  const sid = cookie.match(/(?:^|[,;\s])SID=([^;\s,]+)/i)?.[1] || "";
  if (!sid) throw new Error("qBittorrent 登录成功但没有返回 SID");
  qbittorrentSession = { key: getQbittorrentKey(cfg), sid };
  return sid;
}

async function qbittorrentCall(cfg, endpoint, { method = "GET", form = null, retry = true } = {}) {
  const key = getQbittorrentKey(cfg);
  if (qbittorrentSession.key !== key || !qbittorrentSession.sid) await qbittorrentLogin(cfg);
  const headers = { Cookie: `SID=${qbittorrentSession.sid}` };
  let body;
  if (form) {
    body = new FormData();
    for (const [name, value] of Object.entries(form)) body.append(name, String(value));
  }
  const response = await fetch(getQbittorrentBaseUrl(cfg) + endpoint, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 403 && retry) {
    qbittorrentSession = { key: "", sid: "" };
    await qbittorrentLogin(cfg);
    return qbittorrentCall(cfg, endpoint, { method, form, retry: false });
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const err = new Error(text.trim() || `qBittorrent API HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return text;
}

// 兼容 qBittorrent v5+（stop/start）与 v4（pause/resume）
async function qbittorrentAction(cfg, action, hashes) {
  const endpoints =
    action === "pause"
      ? ["/api/v2/torrents/stop", "/api/v2/torrents/pause"]
      : ["/api/v2/torrents/start", "/api/v2/torrents/resume"];
  for (const ep of endpoints) {
    try {
      return await qbittorrentCall(cfg, ep, { method: "POST", form: { hashes } });
    } catch (e) {
      if (e?.status === 404) continue;
      throw e;
    }
  }
  return null;
}

export async function getQbittorrentStatus(cfg = loadConfig()) {
  try {
    const version = (await qbittorrentCall(cfg, "/api/v2/app/version")).trim();
    return { connected: true, version, url: getQbittorrentBaseUrl(cfg) };
  } catch (e) {
    return { connected: false, error: e.message, url: String(cfg.qbittorrentUrl || "") };
  }
}

export async function ensureQbittorrent(cfg = loadConfig()) {
  const status = await getQbittorrentStatus(cfg);
  if (!status.connected) throw new Error("无法连接 qBittorrent：" + (status.error || "WebUI 未就绪"));
  return status;
}

async function getQbittorrentInfo(cfg, hash = "", tag = "") {
  const params = new URLSearchParams();
  if (hash) params.set("hashes", hash);
  if (tag) params.set("tag", tag);
  const text = await qbittorrentCall(cfg, `/api/v2/torrents/info${params.toString() ? `?${params}` : ""}`);
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}

async function addQbittorrentLink(cfg, item, outputDir) {
  const tag = "emos-" + String(item.id || randomUUID()).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40);
  await qbittorrentCall(cfg, "/api/v2/torrents/add", {
    method: "POST",
    form: { urls: item.url, savepath: outputDir, paused: "false", tags: tag, sequentialDownload: "false" },
  });
  for (let i = 0; i < 20; i++) {
    const found = await getQbittorrentInfo(cfg, "", tag).catch(() => []);
    if (found.length) return { ...found[0], tag };
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error("qBittorrent 已接收链接，但无法获取任务哈希");
}

// 支持单文件与整季多集种子：扫描全部视频文件，过滤混在剧集目录里的极小 sample 片段
export function findDownloadedVideoPaths(rootPath) {
  if (existsSync(rootPath) && statSync(rootPath).isFile()) {
    return DOWNLOAD_VIDEO_EXTS.has(extname(rootPath).toLowerCase()) ? [rootPath] : [];
  }
  if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) return [];
  const candidates = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(?:sample|samples|extras|featurettes|_diagnostics)$/i.test(entry.name)) walk(fullPath);
      } else if (entry.isFile() && DOWNLOAD_VIDEO_EXTS.has(extname(entry.name).toLowerCase())) {
        try {
          candidates.push({ path: fullPath, size: statSync(fullPath).size, name: entry.name });
        } catch {
          /* 文件可能刚被移动 */
        }
      }
    }
  };
  walk(rootPath);
  if (!candidates.length) return [];
  const large = candidates.filter((c) => c.size >= MIN_SEASON_VIDEO_BYTES && !/\bsample\b/i.test(c.name));
  const picked = large.length ? large : candidates;
  picked.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  return picked.map((c) => c.path);
}

async function downloadQbittorrentLink(cfg, item, outputDir, onProgress, onState) {
  let info = item.qbittorrentHash ? (await getQbittorrentInfo(cfg, item.qbittorrentHash).catch(() => []))[0] : null;
  if (!info) info = await addQbittorrentLink(cfg, item, outputDir);
  const hash = String(info.hash || item.qbittorrentHash || "").toLowerCase();
  if (!hash) throw new Error("qBittorrent 任务没有返回哈希");
  item.qbittorrentHash = hash;
  await qbittorrentAction(cfg, "resume", hash).catch(() => null);
  while (true) {
    if (aria2QueuePaused) {
      await qbittorrentAction(cfg, "pause", hash).catch(() => null);
      throw new Error("下载已暂停");
    }
    const current = (await getQbittorrentInfo(cfg, hash))[0];
    if (!current) throw new Error("qBittorrent 任务不存在");
    info = current;
    const progress = Number(current.progress || 0);
    const total = Number(current.size || 0);
    const loaded = total ? Math.round(total * progress) : Number(current.completed || 0);
    onProgress?.(loaded, total);
    onState?.({
      downloader: "qbittorrent",
      gid: hash,
      status: current.state || "downloading",
      completedLength: loaded,
      totalLength: total,
      downloadSpeed: Number(current.dlspeed || 0),
    });
    if (progress >= 0.999999 && Number(current.amount_left || 0) === 0) break;
    if (["error", "missingFiles", "unknown"].includes(String(current.state))) {
      throw new Error(current.message || current.error_message || current.state || "qBittorrent 下载失败");
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  const contentPath = String(
    info.content_path || (info.save_path && join(info.save_path, info.name)) || join(outputDir, item.name)
  );
  for (let i = 0; i < 20; i++) {
    const paths = findDownloadedVideoPaths(contentPath);
    if (paths.length) return { hash, paths };
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error("qBittorrent 已完成，但下载目录中没有找到视频文件");
}

// ---------- 重命名 + TMDb 联网补全 + 伴随字幕 ----------

async function renameAndEnrichVideo(cfg, filePath, outputDir, sourceHint) {
  if (cfg.aria2AutoRename === false) return filePath;
  const renameOptions = {
    format: cfg.aria2RenameFormat,
    titleCase: cfg.aria2RenameTitleCase === true,
  };
  let suggestion = suggestMediaRename(filePath, outputDir, sourceHint, cfg.aria2RenameStyle, renameOptions);

  if (cfg.aria2RenameEnrich === true && cfg.tmdbApiKey) {
    try {
      const oldName = basename(filePath);
      const ext = extname(oldName);
      const stem = ext ? oldName.slice(0, -ext.length) : oldName;
      const hint = String(sourceHint || "");
      let hintPath = hint;
      try {
        hintPath = decodeURIComponent(new URL(hint).pathname || "");
      } catch {
        try {
          hintPath = decodeURIComponent(hint);
        } catch {
          hintPath = hint;
        }
      }
      const relParts = dirname(relative(outputDir, filePath).replace(/\\/g, "/"))
        .split("/")
        .filter((p) => p && p !== ".")
        .reverse();
      const hintParts = hintPath.split("/").filter(Boolean).slice(0, -1).reverse();
      const contextNames = [...relParts, ...hintParts];
      const combined = [...contextNames, stem].join(" ");
      let parsed = parseMediaEpisode(combined);
      if (!parsed && /^\d{1,4}$/.test(stem)) {
        const sm = combined.match(/(?:\bS0*(\d{1,2})\b|\bSeason\s*0*(\d{1,2})\b|第\s*([零〇一二两三四五六七八九十\d]{1,4})\s*[季部])/i);
        const season = sm ? parseChineseNumber(sm[1] || sm[2] || sm[3]) : 1;
        parsed = { season: Number.isFinite(season) ? season : 1, episode: Number(stem) };
      }
      const stemTitle = cleanMediaTitle(stem);
      const searchTitle = !isTechOnlyTitle(stemTitle)
        ? stemTitle
        : contextNames
            .map(cleanMediaTitle)
            .find((t) => t && !/^\d+$/.test(t) && !isTechOnlyTitle(t)) || stemTitle;

      const enriched = await enrichMediaMetadata(cfg, {
        searchTitle,
        season: parsed?.season,
        episode: parsed?.episode,
      });
      if (enriched) {
        suggestion = suggestMediaRename(filePath, outputDir, sourceHint, cfg.aria2RenameStyle, {
          ...renameOptions,
          overrides: enriched,
        });
      }
    } catch (e) {
      console.error("TMDb 联网补全失败（降级本地重命名）:", e.message);
    }
  }

  if (!suggestion.changed) return filePath;
  const renamedPath = uniqueLocalPath(join(dirname(filePath), suggestion.suggestedName));
  renameSync(filePath, renamedPath);

  if (cfg.aria2RenameSubtitle !== false) {
    try {
      const siblings = readdirSync(dirname(filePath));
      for (const move of subtitleCompanionMoves(basename(filePath), basename(renamedPath), siblings)) {
        const src = join(dirname(filePath), move.name);
        const dst = join(dirname(filePath), move.next);
        if (!existsSync(dst)) renameSync(src, dst);
      }
    } catch {
      /* 伴随字幕改名失败不阻塞主流程 */
    }
  }
  return renamedPath;
}

// ---------- 持久化下载队列 ----------

export function scanAria2CacheFiles(rootDir = resolveAria2DownloadDir(loadConfig())) {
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
      let fileSize = 0;
      try {
        fileSize = existsSync(targetPath) ? statSync(targetPath).size : 0;
      } catch {
        /* ignore */
      }
      files.push({
        name: basename(targetPath),
        relativePath: relative(rootDir, targetPath).replace(/\\/g, "/"),
        localPath: targetPath,
        fileSize,
      });
    }
  };
  walk(rootDir);
  return files;
}

function persistAria2Queue({ force = false } = {}) {
  if (!aria2Task) return;
  const now = Date.now();
  if (!force && now - lastPersistAt < PERSIST_THROTTLE_MS) return;
  lastPersistAt = now;
  try {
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
        alistBase: item.alistBase || "",
        alistPath: item.alistPath || "",
        fromInbox: Boolean(item.fromInbox),
        downloader: item.downloader === "qbittorrent" ? "qbittorrent" : "aria2",
        qbittorrentHash: item.qbittorrentHash || "",
        status: item.status,
        progress: item.progress || 0,
        gid: item.gid || "",
        error: item.error || "",
        localPath: item.localPath || "",
        createdAt: item.createdAt || "",
      })),
    };
    writeJsonAtomic(ARIA2_QUEUE_FILE, data);
  } catch (e) {
    console.error("保存下载队列失败:", e.message);
  }
}

function setAria2TaskPatch(patch) {
  if (!aria2Task) return;
  Object.assign(aria2Task, patch, { updatedAt: new Date().toISOString() });
}

function refreshAria2TaskSummary(message = "", { forcePersist = true } = {}) {
  if (!aria2Task) return;
  aria2Task.queue.forEach((item, index) => {
    item.order = index + 1;
  });
  const visible = aria2Task.queue.filter((item) => item.status !== "deleted");
  const completed = visible.filter((item) => item.status === "success").length;
  const failed = visible.filter((item) => item.status === "failed").length;
  const pending = visible.filter((item) => item.status === "queued").length;
  const processed = completed + failed;
  Object.assign(aria2Task, {
    total: visible.length,
    done: processed,
    progress: visible.length ? Math.round((processed / visible.length) * 100) : 0,
    message:
      message ||
      (aria2QueuePaused
        ? "下载已暂停"
        : pending
          ? "等待继续下载"
          : failed
            ? `队列完成：成功 ${completed}，失败 ${failed}`
            : "下载队列已完成"),
    updatedAt: new Date().toISOString(),
  });
  persistAria2Queue({ force: forcePersist });
}

function patchQueueItem(itemId, patch, { forcePersist = false } = {}) {
  const item = aria2Task?.queue?.find((entry) => entry.id === itemId);
  if (!item) return null;
  Object.assign(item, patch);
  aria2Task.updatedAt = new Date().toISOString();
  persistAria2Queue({ force: forcePersist });
  return item;
}

export function restoreDownloadQueue() {
  try {
    const cfg = loadConfig();
    const outputDir = resolveAria2DownloadDir(cfg);
    const cacheFiles = scanAria2CacheFiles(outputDir);
    if (!existsSync(ARIA2_QUEUE_FILE)) return;
    const raw = JSON.parse(readFileSync(ARIA2_QUEUE_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object") return;
    const queue = Array.isArray(raw.queue) ? raw.queue : [];
    if (!queue.length) return;

    for (const item of queue) {
      if (item.status === "downloading") {
        item.status = "queued";
        item.progress = 0;
        item.gid = "";
      }
      if (!item.localPath && item.downloader !== "qbittorrent") {
        const match = cacheFiles.find((c) => c.name.toLowerCase() === String(item.name || "").toLowerCase());
        if (match) item.localPath = match.localPath;
      }
    }
    aria2QueuePaused = Boolean(raw.paused);
    aria2Task = {
      id: raw.id || randomUUID(),
      status: aria2QueuePaused ? "paused" : queue.some((q) => q.status === "queued") ? "running" : "complete",
      stage: aria2QueuePaused ? "paused" : "download",
      progress: 0,
      total: 0,
      done: 0,
      message: aria2QueuePaused ? "下载已暂停" : "队列已恢复",
      error: "",
      queue,
      currentDownload: null,
      outputDir: raw.outputDir || outputDir,
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    refreshAria2TaskSummary(aria2QueuePaused ? "下载已暂停" : "队列已恢复", { forcePersist: true });
    if (!aria2QueuePaused) runDownloadQueue(aria2Task.id);
  } catch (e) {
    console.error("恢复下载队列失败:", e.message);
  }
}

export async function enqueueDownloadLinks(rawInput, { fromInbox = false, autoStart = true } = {}) {
  const cfg = loadConfig();
  const normalizedInput = typeof rawInput === "string" ? preprocessDownloadInput(rawInput) : rawInput;
  const links = await normalizeDirectLinks(normalizedInput, {
    alistAuth: getAlistAuthOptions(cfg),
    expandAlist: !fromInbox,
    resolveQuarkShare: (url) => resolveQuarkShareToAlistItems(url, cfg),
  });
  if (autoStart && links.some((item) => item.downloader === "aria2")) await ensureAria2(cfg);
  if (autoStart && links.some((item) => item.downloader === "qbittorrent")) await ensureQbittorrent(cfg);

  if (!aria2Task) {
    aria2Task = {
      id: randomUUID(),
      status: aria2QueuePaused ? "paused" : "running",
      stage: aria2QueuePaused ? "paused" : "download",
      progress: 0,
      total: 0,
      done: 0,
      message: "队列已创建",
      error: "",
      queue: [],
      currentDownload: null,
      outputDir: resolveAria2DownloadDir(cfg),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  const existingUrls = new Set(aria2Task.queue.map((item) => item.url));
  const cacheFiles = scanAria2CacheFiles(resolveAria2DownloadDir(cfg));
  let added = 0;
  let skipped = 0;
  const addedInboxItems = [];
  for (const item of links) {
    if (existingUrls.has(item.url)) {
      skipped++;
      continue;
    }
    existingUrls.add(item.url);
    const cacheMatch =
      item.downloader === "qbittorrent"
        ? null
        : cacheFiles.find((c) => c.name.toLowerCase() === String(item.name || "").toLowerCase());
    const itemFromInbox = Boolean(fromInbox || item.fromInbox);
    const entry = {
      id: item.id,
      url: item.url,
      name: item.name,
      path: item.path || item.name,
      sourcePath: item.sourcePath || "",
      alistBase: item.alistBase || "",
      alistPath: item.alistPath || "",
      fromInbox: itemFromInbox,
      downloader: item.downloader === "qbittorrent" ? "qbittorrent" : "aria2",
      qbittorrentHash: "",
      order: aria2Task.queue.length + 1,
      status: "queued",
      progress: 0,
      gid: "",
      error: "",
      localPath: cacheMatch?.localPath || "",
      createdAt: new Date().toISOString(),
    };
    aria2Task.queue.push(entry);
    if (itemFromInbox) addedInboxItems.push(item);
    added++;
  }

  if (addedInboxItems.length && !fromInbox) {
    markInboxItemsSeen(addedInboxItems);
  }
  if (added > 0 && aria2QueuePaused) {
    aria2QueuePaused = false;
  }
  refreshAria2TaskSummary(
    added ? `已添加 ${added} 项到队列${skipped ? `，跳过 ${skipped} 项重复` : ""}` : `全部 ${skipped} 项已存在`,
    { forcePersist: true }
  );
  if (autoStart && added > 0) runDownloadQueue(aria2Task.id);
  return { links, added, skipped, paused: aria2QueuePaused };
}

export async function pauseDownloadQueue() {
  aria2QueuePaused = true;
  const cfg = loadConfig();
  if (aria2Task?.currentDownload?.gid) {
    if (aria2Task.currentDownload.downloader === "qbittorrent") {
      await qbittorrentAction(cfg, "pause", aria2Task.currentDownload.gid).catch(() => null);
    } else {
      await aria2Call(cfg, "forceRemove", [aria2Task.currentDownload.gid]).catch(() => null);
    }
    const item = aria2Task.queue.find((e) => e.id === aria2Task.currentDownload.itemId);
    if (item) patchQueueItem(item.id, { status: "queued", gid: "", error: "" }, { forcePersist: true });
  }
  if (aria2Task) {
    setAria2TaskPatch({ status: "paused", stage: "paused", currentDownload: null, message: "下载已暂停", error: "" });
    persistAria2Queue({ force: true });
  }
  return getDownloadStatusSummary();
}

export async function resumeDownloadQueue({ retryFailed = true } = {}) {
  const cfg = loadConfig();
  if (!aria2Task || !aria2Task.queue.length) {
    aria2QueuePaused = false;
    return { resumed: false, retried: 0, message: "当前没有可恢复的下载队列" };
  }
  const cacheFiles = scanAria2CacheFiles(resolveAria2DownloadDir(cfg));
  let retried = 0;
  for (const item of aria2Task.queue) {
    if (retryFailed && item.status === "failed") {
      Object.assign(item, { status: "queued", progress: 0, gid: "", error: "" });
      retried++;
    }
    if (["queued", "failed"].includes(item.status) && item.downloader !== "qbittorrent") {
      const match = cacheFiles.find((c) => c.name.toLowerCase() === String(item.name || "").toLowerCase());
      if (match) item.localPath = match.localPath;
    }
  }
  const hasWork = aria2Task.queue.some((i) => i.status === "queued");
  if (!hasWork) {
    aria2QueuePaused = false;
    persistAria2Queue({ force: true });
    return { resumed: false, retried: 0, message: "队列中没有等待或失败的项目" };
  }
  if (aria2Task.queue.some((i) => i.status === "queued" && i.downloader !== "qbittorrent")) await ensureAria2(cfg);
  if (aria2Task.queue.some((i) => i.status === "queued" && i.downloader === "qbittorrent")) await ensureQbittorrent(cfg);

  aria2QueuePaused = false;
  setAria2TaskPatch({ status: "running", stage: "download", error: "" });
  refreshAria2TaskSummary(retried ? `已恢复下载，重试 ${retried} 个失败项` : "已恢复下载", { forcePersist: true });
  runDownloadQueue(aria2Task.id);
  return { resumed: true, retried, message: aria2Task.message };
}

export function clearInactiveDownloads() {
  if (!aria2Task) return 0;
  const downloading = aria2Task.queue.filter((item) => item.status === "downloading");
  const removed = aria2Task.queue.length - downloading.length;
  aria2Task.queue = downloading;
  if (!downloading.length) {
    setAria2TaskPatch({ status: "complete", stage: "complete", currentDownload: null });
  }
  refreshAria2TaskSummary(`已清空 ${removed} 个非活动队列项`, { forcePersist: true });
  return removed;
}

export function getDownloadStatusSummary() {
  const queue = aria2Task?.queue || [];
  const counts = { queued: 0, downloading: 0, success: 0, failed: 0 };
  for (const item of queue) {
    if (counts[item.status] !== undefined) counts[item.status]++;
  }
  return {
    paused: aria2QueuePaused,
    status: aria2Task?.status || "idle",
    message: aria2Task?.message || "暂无下载任务",
    counts,
    total: queue.length,
    currentDownload: aria2Task?.currentDownload || null,
    failedItems: queue.filter((i) => i.status === "failed").map((i) => ({ name: i.name, error: i.error })),
  };
}

async function runDownloadQueue(taskId) {
  if (aria2TaskRunnerActive) return;
  const task = aria2Task;
  if (!task || task.id !== taskId || aria2QueuePaused) return;
  aria2TaskRunnerActive = true;
  setAria2TaskPatch({ status: "running", stage: "download", error: "", message: "顺序下载已开始" });
  persistAria2Queue({ force: true });

  try {
    while (true) {
      if (aria2QueuePaused) break;
      const item = task.queue.find((entry) => entry.status === "queued");
      if (!item) break;

      const cfg = loadConfig();
      const outputDir = resolveAria2DownloadDir(cfg);
      task.outputDir = outputDir;
      const itemId = item.id;
      const queueIndex = task.queue.findIndex((entry) => entry.id === itemId);
      const defaultFilePath = join(outputDir, safeDownloadName(item.name, `download-${queueIndex + 1}.bin`));
      const savedPath = item.localPath ? resolve(String(item.localPath)) : "";
      const canResume = Boolean(savedPath && isInsideDirectory(outputDir, savedPath) && existsSync(savedPath) && statSync(savedPath).isFile());
      const filePath = canResume ? savedPath : uniqueLocalPath(defaultFilePath);

      try {
        if (item.downloader === "qbittorrent") await ensureQbittorrent(cfg);
        else await ensureAria2(cfg);
      } catch (e) {
        patchQueueItem(itemId, { status: "failed", error: e.message }, { forcePersist: true });
        refreshAria2TaskSummary("", { forcePersist: true });
        continue;
      }

      patchQueueItem(
        itemId,
        { status: "downloading", progress: 0, error: "", gid: "", localPath: item.downloader === "qbittorrent" ? item.localPath || "" : filePath },
        { forcePersist: true }
      );
      refreshAria2TaskSummary(`下载 ${queueIndex + 1}/${task.queue.length}：${item.name}`, { forcePersist: true });

      try {
        const result =
          item.downloader === "qbittorrent"
            ? await downloadQbittorrentLink(
                cfg,
                item,
                outputDir,
                (loaded, total) => {
                  patchQueueItem(itemId, { progress: total > 0 ? Math.round((loaded / total) * 100) : 0 });
                },
                (currentDownload) => {
                  const active = patchQueueItem(itemId, {
                    gid: currentDownload.gid,
                    status: "downloading",
                    qbittorrentHash: item.qbittorrentHash || currentDownload.gid,
                  });
                  if (active) setAria2TaskPatch({ currentDownload: { ...currentDownload, file: active.name, itemId } });
                }
              )
            : await downloadDirectLink(
                cfg,
                item,
                filePath,
                (loaded, total) => {
                  patchQueueItem(itemId, { progress: total > 0 ? Math.round((loaded / total) * 100) : 0 });
                },
                (currentDownload) => {
                  const active = patchQueueItem(itemId, { gid: currentDownload.gid, status: "downloading" });
                  if (active) setAria2TaskPatch({ currentDownload: { ...currentDownload, file: active.name, itemId } });
                }
              );

        const activeItem = task.queue.find((entry) => entry.id === itemId);
        if (activeItem) {
          const freshCfg = loadConfig();
          const finalPaths = [];
          for (const downloadedPath of result.paths) {
            const finalPath = await renameAndEnrichVideo(
              freshCfg,
              downloadedPath,
              outputDir,
              activeItem.sourcePath || activeItem.url
            );
            finalPaths.push(finalPath);
          }
          const primaryPath = finalPaths[0] || filePath;
          Object.assign(activeItem, {
            status: "success",
            progress: 100,
            localPath: primaryPath,
            name: finalPaths.length > 1 ? `${activeItem.name} (${finalPaths.length} 个视频)` : basename(primaryPath),
            path: basename(primaryPath),
          });
          if (activeItem.fromInbox && freshCfg.alistDeleteAfterDownload === true && activeItem.alistBase && activeItem.alistPath) {
            removeOpenListFile(activeItem.alistBase, activeItem.alistPath, freshCfg).catch((err) => {
              console.error(`删除 AList 收件箱文件失败 (${activeItem.alistPath}):`, err.message);
            });
          }
          if (onDownloadedFilesHook) {
            const entries = finalPaths.map((p) => ({
              relativePath: relative(outputDir, p).replace(/\\/g, "/"),
              name: basename(p),
            }));
            onDownloadedFilesHook(entries);
          }
        }
      } catch (e) {
        if (aria2QueuePaused || /下载已暂停/i.test(String(e?.message || ""))) {
          patchQueueItem(itemId, { status: "queued", error: "", gid: "" }, { forcePersist: true });
        } else {
          patchQueueItem(itemId, { status: "failed", error: e.message }, { forcePersist: true });
        }
      }

      if (task.currentDownload?.itemId === itemId) setAria2TaskPatch({ currentDownload: null });
      refreshAria2TaskSummary("", { forcePersist: true });
    }

    const failed = task.queue.filter((i) => i.status === "failed").length;
    const queued = task.queue.filter((i) => i.status === "queued").length;
    setAria2TaskPatch({
      status: aria2QueuePaused ? "paused" : queued ? "running" : failed ? "partial" : "success",
      stage: aria2QueuePaused ? "paused" : queued ? "download" : "complete",
      currentDownload: null,
      error: failed ? `${failed} 个文件下载失败` : "",
    });
    refreshAria2TaskSummary("", { forcePersist: true });
  } catch (e) {
    setAria2TaskPatch({ status: "failed", stage: "failed", error: e.message, currentDownload: null, message: "下载任务失败" });
    persistAria2Queue({ force: true });
  } finally {
    aria2TaskRunnerActive = false;
    if (aria2Task?.id === taskId && !aria2QueuePaused && aria2Task.queue.some((i) => i.status === "queued")) {
      queueMicrotask(() => runDownloadQueue(taskId));
    }
  }
}

// ---------- AList 固定收件箱同步（方案 2） ----------

function loadInboxSeenSet() {
  try {
    if (!existsSync(ALIST_INBOX_SEEN_FILE)) return [];
    const raw = JSON.parse(readFileSync(ALIST_INBOX_SEEN_FILE, "utf8").replace(/^\uFEFF/, ""));
    return Array.isArray(raw) ? raw.map(String) : [];
  } catch {
    return [];
  }
}

function saveInboxSeenList(list) {
  try {
    const trimmed = list.slice(-ALIST_INBOX_SEEN_MAX);
    writeJsonAtomic(ALIST_INBOX_SEEN_FILE, trimmed);
  } catch (e) {
    console.error("保存 AList 收件箱去重记录失败:", e.message);
  }
}

export function resetAlistInboxSeen() {
  saveInboxSeenList([]);
}

function inboxItemKey(item) {
  return `${String(item.alistPath || item.sourcePath || item.url).toLowerCase()}|${Number(item.size || 0)}`;
}

function markInboxItemsSeen(items = []) {
  if (!items.length) return;
  const seenList = loadInboxSeenSet();
  const seenSet = new Set(seenList);
  let changed = false;
  for (const item of items) {
    const k = inboxItemKey(item);
    if (!seenSet.has(k)) {
      seenSet.add(k);
      seenList.push(k);
      changed = true;
    }
  }
  if (changed) saveInboxSeenList(seenList);
}

export async function syncAlistInbox({ fromPoller = false } = {}) {
  const cfg = loadConfig();
  const inboxUrl = getAlistInboxUrl(cfg);
  if (!inboxUrl) {
    if (fromPoller) return { configured: false, total: 0, added: 0, skipped: 0, items: [] };
    throw new Error("未配置 alistInboxUrl，请先在 server/config.json 中填写 AList 收件箱目录地址");
  }
  if (inboxSyncRunning) {
    return { configured: true, busy: true, total: 0, added: 0, skipped: 0, items: [] };
  }
  inboxSyncRunning = true;
  try {
    const videos = await listAlistInboxVideos(inboxUrl, cfg);
    if (!videos.length) return { configured: true, total: 0, added: 0, skipped: 0, items: [] };

    const seenList = loadInboxSeenSet();
    const seenSet = new Set(seenList);
    const fresh = videos.filter((item) => !seenSet.has(inboxItemKey(item)));
    if (!fresh.length) {
      return { configured: true, total: videos.length, added: 0, skipped: videos.length, items: [] };
    }

    const res = await enqueueDownloadLinks(fresh, { fromInbox: true });
    markInboxItemsSeen(fresh);

    if (fromPoller && res.added > 0 && onInboxSyncedHook) {
      Promise.resolve(onInboxSyncedHook({ added: res.added, items: fresh })).catch(() => {});
    }
    return { configured: true, total: videos.length, added: res.added, skipped: videos.length - res.added, items: fresh };
  } finally {
    inboxSyncRunning = false;
  }
}

export function startAlistInboxPoller() {
  inboxPollerStopped = false;
  clearTimeout(inboxPollTimer);
  const scheduleNext = () => {
    if (inboxPollerStopped) return;
    const cfg = loadConfig();
    const intervalSec = Number(cfg.alistPollIntervalSec || 0);
    const inboxUrl = getAlistInboxUrl(cfg);
    const delayMs = inboxUrl && intervalSec >= 30 ? intervalSec * 1000 : 60 * 1000;
    inboxPollTimer = setTimeout(async () => {
      if (inboxPollerStopped) return;
      const freshCfg = loadConfig();
      if (getAlistInboxUrl(freshCfg) && Number(freshCfg.alistPollIntervalSec || 0) >= 30) {
        try {
          await syncAlistInbox({ fromPoller: true });
        } catch (e) {
          console.error("AList 收件箱自动同步失败:", e.message);
        }
      }
      scheduleNext();
    }, delayMs);
    inboxPollTimer.unref?.();
  };
  scheduleNext();
}

export function stopAlistInboxPoller() {
  inboxPollerStopped = true;
  clearTimeout(inboxPollTimer);
  inboxPollTimer = null;
}

export function shutdownDownloader() {
  stopAlistInboxPoller();
  aria2QueuePaused = true;
  persistAria2Queue({ force: true });
  if (aria2Process && !aria2Process.killed) {
    try {
      aria2Process.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}
