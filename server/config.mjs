import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, "..");
export const DATA_DIR = join(ROOT, "data");
export const CONFIG_PATH = join(__dirname, "config.json");
export const AUTH_TOKEN_PATH = join(DATA_DIR, "auth-token.json");

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
export const FIXED_UPLOAD_STORAGE = "zn_r2_upload";
export const AUTO_UPLOAD_STORAGES = [FIXED_UPLOAD_STORAGE, "default", "global", "internal"];
export const DOWNLOAD_VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts", ".m2ts", ".wmv", ".flv"]);

export const DEFAULT_CONFIG = Object.freeze({
  baseUrl: "https://emos.best",
  publicBaseUrl: "",
  uploadApiBaseUrl: "https://api.emos.best",
  apiBaseUrl: "https://api.emos.best",
  host: "",
  port: 3000,
  loginName: "EMOS工具",
  telegramBotToken: "",
  telegramAllowedUserIds: [],
  telegramPollingEnabled: false,
  alistToken: "",
  alistUsername: "",
  alistPassword: "",
  alistInboxUrl: "",
  alistPollIntervalSec: 0,
  alistDeleteAfterDownload: false,
  quarkCookie: "",
  quarkSaveFolderId: "",
  aria2DownloadDir: "data/aria2-downloads",
  aria2RpcUrl: "http://127.0.0.1:6800/jsonrpc",
  aria2RpcSecret: "",
  aria2AutoStart: true,
  aria2Executable: "aria2c",
  aria2QuarkSplit: 8,
  qbittorrentUrl: "http://127.0.0.1:8080",
  qbittorrentUsername: "admin",
  qbittorrentPassword: "",
  aria2AutoRename: true,
  aria2RenameStyle: "compact",
  aria2RenameFormat: "",
  aria2RenameTitleCase: false,
  aria2RenameEnrich: false,
  aria2RenameLanguage: "zh-CN",
  aria2RenameSubtitle: true,
  tmdbApiKey: "",
  aria2DeleteAfterUpload: true,
  uploadStorage: FIXED_UPLOAD_STORAGE,
});

let configCache = { mtimeMs: -1, size: -1, data: null };
let tokenCache = { mtimeMs: -1, size: -1, token: "" };

export function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

export function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    configCache = { mtimeMs: -1, size: -1, data: { ...DEFAULT_CONFIG } };
    return { ...configCache.data };
  }
  try {
    const stat = statSync(CONFIG_PATH);
    if (configCache.data && configCache.mtimeMs === stat.mtimeMs && configCache.size === stat.size) {
      return { ...configCache.data };
    }
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
    const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) };
    delete merged.token;
    configCache = { mtimeMs: stat.mtimeMs, size: stat.size, data: merged };
    return { ...merged };
  } catch (e) {
    console.error("读取配置失败，使用默认值:", e.message);
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(patch = {}) {
  const next = { ...loadConfig(), ...patch };
  delete next.token;
  writeJsonAtomic(CONFIG_PATH, next);
  try {
    const stat = statSync(CONFIG_PATH);
    configCache = { mtimeMs: stat.mtimeMs, size: stat.size, data: next };
  } catch {
    configCache = { mtimeMs: -1, size: -1, data: next };
  }
  return { ...next };
}

export function loadAuthToken() {
  if (!existsSync(AUTH_TOKEN_PATH)) {
    tokenCache = { mtimeMs: -1, size: -1, token: "" };
    return "";
  }
  try {
    const stat = statSync(AUTH_TOKEN_PATH);
    if (tokenCache.mtimeMs === stat.mtimeMs && tokenCache.size === stat.size) {
      return tokenCache.token;
    }
    const raw = JSON.parse(readFileSync(AUTH_TOKEN_PATH, "utf8").replace(/^\uFEFF/, ""));
    const token = String(raw?.token || "").trim();
    tokenCache = { mtimeMs: stat.mtimeMs, size: stat.size, token };
    return token;
  } catch {
    return "";
  }
}

export function saveAuthToken(token) {
  const clean = String(token || "").trim();
  writeJsonAtomic(AUTH_TOKEN_PATH, { token: clean });
  try {
    const stat = statSync(AUTH_TOKEN_PATH);
    tokenCache = { mtimeMs: stat.mtimeMs, size: stat.size, token: clean };
  } catch {
    tokenCache = { mtimeMs: -1, size: -1, token: clean };
  }
  return clean;
}

export function getEffectiveToken(cfg = {}) {
  return String(cfg.token || loadAuthToken()).trim();
}

export function migrateLegacyToken() {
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
    writeJsonAtomic(CONFIG_PATH, raw);
    configCache = { mtimeMs: -1, size: -1, data: null };
  }
}

export function normalizeTelegramUserIds(value) {
  if (Array.isArray(value)) return value.map(String).map((id) => id.trim()).filter(Boolean);
  return String(value || "")
    .split(/[\s,，]+/)
    .map((id) => id.trim())
    .filter(Boolean);
}

export function isTelegramAllowed(cfg, userId) {
  const allowed = normalizeTelegramUserIds(cfg.telegramAllowedUserIds);
  return allowed.includes(String(userId));
}

export function getBindHost(cfg) {
  return String(process.env.HOST || cfg.host || "127.0.0.1").trim() || "127.0.0.1";
}

export function getListenPort(cfg) {
  const n = Number(process.env.EMOS_PORT || process.env.PORT || cfg.port || 3000);
  return Number.isFinite(n) && n > 0 ? n : 3000;
}

export function getPublicCallbackBaseUrl(cfg) {
  const raw = String(process.env.PUBLIC_BASE_URL || cfg.publicBaseUrl || "").trim().replace(/\/+$/, "");
  if (raw) return raw;
  const host = getBindHost(cfg);
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${displayHost}:${getListenPort(cfg)}`;
}

export function getAlistToken(cfg) {
  return String(process.env.ALIST_TOKEN || cfg.alistToken || "").trim();
}

export function getAlistInboxUrl(cfg) {
  return String(process.env.ALIST_INBOX_URL || cfg.alistInboxUrl || "").trim();
}

export function getQuarkCookie(cfg) {
  return String(process.env.QUARK_COOKIE || cfg.quarkCookie || "").trim();
}

export function getQuarkSaveFolderId(cfg) {
  return String(process.env.QUARK_SAVE_FOLDER_ID || cfg.quarkSaveFolderId || "").trim();
}

export function resolveAria2DownloadDir(cfg) {
  const raw = cfg.aria2DownloadDir || "data/aria2-downloads";
  const dir = isAbsolute(raw) ? raw : join(ROOT, raw);
  const resolved = resolve(dir);
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

export function isInsideDirectory(rootDir, candidate) {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function uniqueLocalPath(candidate) {
  if (!existsSync(candidate)) return candidate;
  const extension = extname(candidate);
  const stem = extension ? candidate.slice(0, -extension.length) : candidate;
  let index = 2;
  while (existsSync(`${stem} (${index})${extension}`)) index++;
  return `${stem} (${index})${extension}`;
}

export function resolveManagedDownloadFile(cfg, relativePath) {
  const rootDir = resolveAria2DownloadDir(cfg);
  const fullPath = resolve(rootDir, String(relativePath || ""));
  if (!isInsideDirectory(rootDir, fullPath) || !DOWNLOAD_VIDEO_EXTS.has(extname(fullPath).toLowerCase())) {
    throw new Error("下载目录文件路径无效");
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new Error("下载目录中的视频文件不存在");
  }
  return { rootDir, fullPath };
}
