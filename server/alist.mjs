import { randomUUID } from "node:crypto";
import { basename, dirname, extname } from "node:path";
import { DOWNLOAD_VIDEO_EXTS, UA, getAlistToken } from "./config.mjs";
import { safeDownloadName } from "./rename.mjs";

export const DIRECT_LINK_LIMIT = 2000;
export const ALIST_LIST_LIMIT = 2000;
const ALIST_PER_PAGE = 200;
const ALIST_TOKEN_TTL_MS = 30 * 60 * 1000;

// 按 base|username 缓存登录 JWT（支持账号密码或 guest 自动刷新）
const alistAuthCache = new Map();

export function guessDirectFileName(rawUrl, index = 0) {
  try {
    const url = new URL(rawUrl);
    const pathName = decodeURIComponent(url.pathname || "");
    return safeDownloadName(basename(pathName), `download-${index + 1}.bin`);
  } catch {
    return `download-${index + 1}.bin`;
  }
}

export function isQbittorrentLink(rawUrl, parsedUrl = null) {
  let url = parsedUrl;
  try {
    url ||= new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === "magnet:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (/\.torrent$/i.test(url.pathname)) return true;
  return /(?:^|&)(?:passkey|authkey|torrent_pass|trackerid|pt_key)=/i.test(url.search.slice(1));
}

export function guessTorrentName(url, index = 0) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "magnet:") {
      const name = parsed.searchParams.get("dn");
      if (name) return safeDownloadName(name, `pt-download-${index + 1}`);
    }
    const name = guessDirectFileName(url, index);
    return name === `download-${index + 1}.bin` ? `pt-download-${index + 1}` : name;
  } catch {
    return `pt-download-${index + 1}`;
  }
}

export function isAlistShareUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (/(?:^|\.)pan\.quark\.cn$/i.test(url.hostname)) return false;
    const path = url.pathname.replace(/\/+$/, "");
    if (
      /\.(mp4|mkv|mov|avi|webm|m4v|ts|m2ts|wmv|flv|zip|rar|7z|iso|bin|txt|pdf|srt|ass|mp3|flac|jpg|jpeg|png|gif|torrent)$/i.test(
        path
      )
    ) {
      return false;
    }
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

export function parseOpenListDirUrl(rawUrl) {
  const url = new URL(rawUrl);
  const base = `${url.protocol}//${url.host}`;
  const pathname = decodeURIComponent(url.pathname.replace(/\/+$/, ""));
  const path = pathname.replace(/^\/d(?=\/|$)/, "") || "/";
  return { base, path };
}

export function buildPublicFileUrl(base, path, sign = "") {
  const normalized = String(path || "/").replace(/^\/+/, "");
  const encoded = normalized
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const baseUrl = `${String(base || "").replace(/\/+$/, "")}/d/${encoded}`;
  return sign ? `${baseUrl}?sign=${encodeURIComponent(sign)}` : baseUrl;
}

function getOpenListHeaders(token = "") {
  const headers = { "Content-Type": "application/json", "User-Agent": UA, Accept: "application/json" };
  const auth = String(token || "").trim();
  // AList/OpenList Authorization 为原始 JWT，不带 Bearer 前缀
  if (auth) headers.Authorization = auth;
  return headers;
}

async function loginAlist(base, username, password, { forceRefresh = false } = {}) {
  const cacheKey = `${base}|${username}`;
  const cached = alistAuthCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.at < ALIST_TOKEN_TTL_MS) {
    return cached.token;
  }
  try {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: getOpenListHeaders(""),
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await r.json().catch(() => ({}));
    if (data?.code === 200 && data?.data?.token) {
      alistAuthCache.set(cacheKey, { token: data.data.token, at: Date.now() });
      return data.data.token;
    }
  } catch {
    /* 忽略登录失败，后续走降级流程 */
  }
  alistAuthCache.delete(cacheKey);
  return "";
}

async function resolveAlistAuth(base, { token = "", username = "", password = "" } = {}, { forceRefresh = false } = {}) {
  const manual = String(token || "").trim();
  if (manual) return { authToken: manual, canRefresh: false };
  const user = String(username || "").trim();
  if (user) {
    const jwt = await loginAlist(base, user, String(password || ""), { forceRefresh });
    if (jwt) return { authToken: jwt, canRefresh: true };
  }
  const guest = await loginAlist(base, "guest", "", { forceRefresh });
  return { authToken: guest, canRefresh: true };
}

export function getAlistAuthOptions(cfg = {}, tokenOverride = "") {
  return {
    token: String(tokenOverride || getAlistToken(cfg) || "").trim(),
    username: String(process.env.ALIST_USERNAME || cfg.alistUsername || "").trim(),
    password: String(process.env.ALIST_PASSWORD || cfg.alistPassword || "").trim(),
  };
}

function isTokenExpiredResponse(status, data) {
  if (status === 401 || data?.code === 401) return true;
  return /token.*(?:expired|invalid)|unauthorized/i.test(String(data?.message || ""));
}

function isListDirectory(item) {
  return item?.is_dir === true || item?.type === 1 || item?.type === "folder" || item?.message === "folder";
}

function getListItemUrl(item) {
  return item?.raw_url || item?.download_url || item?.url || "";
}

// 把 AList/OpenList fs/get 返回的 header（string 或 string[]）整理为 aria2 用的 ["Key: Value"] 数组
export function normalizeAlistHeaders(rawHeader) {
  if (!rawHeader || typeof rawHeader !== "object") return [];
  const out = [];
  for (const [key, val] of Object.entries(rawHeader)) {
    const name = String(key || "").trim();
    if (!name) continue;
    const values = Array.isArray(val) ? val : [val];
    for (const v of values) {
      const clean = String(v ?? "").trim();
      if (clean) out.push(`${name}: ${clean}`);
    }
  }
  return out;
}

async function alistPublicList(base, shareId, path, password = "", token = "") {
  const collected = [];
  for (let page = 1; page <= 50; page++) {
    const r = await fetch(`${base}/api/public/share/list`, {
      method: "POST",
      headers: getOpenListHeaders(token),
      body: JSON.stringify({
        share_id: shareId,
        path: path || "/",
        password: password || "",
        token: token || "",
        page,
        per_page: ALIST_PER_PAGE,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`alist API ${r.status}: ${r.statusText}`);
    const data = await r.json();
    if (data?.code !== 200) throw new Error(`alist API 错误 ${data?.code}: ${data?.message || "未知错误"}`);
    const content = Array.isArray(data?.data?.content) ? data.data.content : [];
    collected.push(...content);
    const total = Number(data?.data?.total || 0);
    if (content.length < ALIST_PER_PAGE || (total > 0 && collected.length >= total) || collected.length >= ALIST_LIST_LIMIT) {
      break;
    }
  }
  return collected;
}

async function openListListPage(base, path, page, authOpts = {}, { allowRefresh = true, refresh = false } = {}) {
  const payload = { path: path || "/", password: "", page, per_page: ALIST_PER_PAGE, refresh: Boolean(refresh) };
  const { authToken, canRefresh } = await resolveAlistAuth(base, authOpts);
  const endpoints = ["/api/fs/list", "/api/public/path"];
  const errors = [];
  let tokenExpired = false;

  for (const endpoint of endpoints) {
    let r;
    let raw = "";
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
    try {
      data = JSON.parse(raw);
    } catch {
      /* 非 JSON 响应 */
    }
    if (isTokenExpiredResponse(r.status, data)) tokenExpired = true;
    if (!r.ok) {
      errors.push(`${endpoint} ${r.status}: ${r.statusText}${raw ? ` · ${raw.slice(0, 200)}` : ""}`);
      continue;
    }
    if (data?.code !== 200) {
      errors.push(`${endpoint} 错误 ${data?.code ?? "undefined"}: ${data?.message || raw.slice(0, 200) || "未知错误"}`);
      continue;
    }
    const content = data?.data?.content || (Array.isArray(data?.data) ? data.data : data?.content) || [];
    if (Array.isArray(content)) {
      return { content, total: Number(data?.data?.total || 0) };
    }
    errors.push(`${endpoint} 返回非列表格式`);
  }

  if (tokenExpired && canRefresh && allowRefresh) {
    await resolveAlistAuth(base, authOpts, { forceRefresh: true });
    return openListListPage(base, path, page, authOpts, { allowRefresh: false, refresh });
  }
  throw new Error(`列表 API 全部失败：${errors.join(" | ")}`);
}

export async function openListList(base, path, authOpts = {}, { refresh = false } = {}) {
  const collected = [];
  for (let page = 1; page <= 50; page++) {
    const { content, total } = await openListListPage(base, path, page, authOpts, { refresh: page === 1 && refresh });
    collected.push(...content);
    if (content.length < ALIST_PER_PAGE || (total > 0 && collected.length >= total) || collected.length >= ALIST_LIST_LIMIT) {
      break;
    }
  }
  return collected;
}

export async function openListGet(base, path, authOpts = {}, allowRefresh = true) {
  const payload = { path: path || "/", password: "" };
  const { authToken, canRefresh } = await resolveAlistAuth(base, authOpts);
  const endpoints = ["/api/fs/get", "/api/public/path"];
  const errors = [];
  let tokenExpired = false;

  for (const endpoint of endpoints) {
    let r;
    let raw = "";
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
    try {
      data = JSON.parse(raw);
    } catch {
      /* 非 JSON */
    }
    if (isTokenExpiredResponse(r.status, data)) tokenExpired = true;
    if (!r.ok) {
      errors.push(`${endpoint} ${r.status}: ${r.statusText}${raw ? ` · ${raw.slice(0, 200)}` : ""}`);
      continue;
    }
    if (data?.code !== 200) {
      errors.push(`${endpoint} 错误 ${data?.code ?? "undefined"}: ${data?.message || raw.slice(0, 200) || "未知错误"}`);
      continue;
    }
    const d = data?.data;
    if (Array.isArray(d)) return d[0] || null;
    if (d && typeof d === "object") return d;
    errors.push(`${endpoint} 返回非对象格式`);
  }

  if (tokenExpired && canRefresh && allowRefresh) {
    await resolveAlistAuth(base, authOpts, { forceRefresh: true });
    return openListGet(base, path, authOpts, false);
  }
  throw new Error(`文件 API 全部失败：${errors.join(" | ")}`);
}

// 轮到某项真正开始下载时，实时向 AList/OpenList 取新鲜 raw_url 与所需请求头（避免夸克签名直链过期和 403）
export async function resolveFreshAlistDownload(base, alistPath, cfg = {}, fallbackUrl = "") {
  const authOpts = getAlistAuthOptions(cfg);
  try {
    const info = await openListGet(base, alistPath, authOpts);
    const raw = getListItemUrl(info);
    const headers = normalizeAlistHeaders(info?.header);
    const provider = String(info?.provider || "");
    const isQuark = /quark/i.test(provider);
    if (raw) return { url: raw, headers, provider, isQuark };
    const signedUrl = buildPublicFileUrl(base, alistPath, info?.sign || "");
    return { url: signedUrl, headers, provider, isQuark };
  } catch {
    return { url: fallbackUrl || buildPublicFileUrl(base, alistPath), headers: [], provider: "", isQuark: false };
  }
}

export async function removeOpenListFile(base, alistPath, cfg = {}, allowRefresh = true) {
  const authOpts = getAlistAuthOptions(cfg);
  const { authToken, canRefresh } = await resolveAlistAuth(base, authOpts);
  const normalized = "/" + String(alistPath || "").replace(/^\/+/, "");
  const dir = dirname(normalized).replace(/\\/g, "/") || "/";
  const name = basename(normalized);
  if (!name) return false;
  const r = await fetch(`${base}/api/fs/remove`, {
    method: "POST",
    headers: getOpenListHeaders(authToken),
    body: JSON.stringify({ dir, names: [name] }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (isTokenExpiredResponse(r.status, data) && canRefresh && allowRefresh) {
    await resolveAlistAuth(base, authOpts, { forceRefresh: true });
    return removeOpenListFile(base, alistPath, cfg, false);
  }
  if (!r.ok || data?.code !== 200) {
    throw new Error(data?.message || `AList 删除失败 HTTP ${r.status}`);
  }
  return true;
}

export async function expandOpenListPath(base, path, authOpts = {}, depth = 0, acc = [], { refresh = false } = {}) {
  if (depth > 6) return acc;
  const content = await openListList(base, path, authOpts, { refresh });
  for (const item of content) {
    if (acc.length >= ALIST_LIST_LIMIT) break;
    const childPath = path === "/" ? "/" + item.name : path + "/" + item.name;
    if (isListDirectory(item)) {
      await expandOpenListPath(base, childPath, authOpts, depth + 1, acc, { refresh });
    } else if (item?.name) {
      acc.push({
        name: item.name,
        size: Number(item.size) || 0,
        path: childPath,
        sign: String(item.sign || ""),
        rawUrl: getListItemUrl(item),
      });
    }
  }
  if (depth === 0) {
    acc.sort((a, b) => String(a.path || "").localeCompare(String(b.path || ""), undefined, { numeric: true }));
  }
  return acc;
}

// 展开 OpenList/AList 目录：入队阶段仅记稳定的 alistBase + alistPath 与 /d/ 兜底链接，
// 轮到该项下载时再实时调用 fs/get 拿新鲜 raw_url + header，防止整季排队期间夸克直链过期。
async function resolveOpenListDir(rawUrl, authOpts = {}, { refresh = false } = {}) {
  const { base, path } = parseOpenListDirUrl(rawUrl);
  const items = await expandOpenListPath(base, path, authOpts, 0, [], { refresh });
  return items.map((item) => ({
    url: buildPublicFileUrl(base, item.path, item.sign),
    name: item.name,
    size: item.size,
    sourcePath: item.path,
    alistBase: base,
    alistPath: item.path,
  }));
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
      const dl = item.download_url ? new URL(item.download_url, parts.base).toString() : "";
      if (dl) {
        const sourcePath = (parts.subPath === "/" ? "" : parts.subPath) + "/" + item.name;
        acc.push({ url: dl, name: item.name, size: Number(item.size) || 0, sourcePath });
      }
    }
  }
  if (depth === 0) {
    acc.sort((a, b) => String(a.sourcePath || a.name || "").localeCompare(String(b.sourcePath || b.name || ""), undefined, { numeric: true }));
  }
  return acc;
}

export async function resolveAlistLinks(rawUrl, authOrToken = "", { refresh = false } = {}) {
  const authOpts = typeof authOrToken === "string" ? { token: authOrToken } : authOrToken || {};
  const parts = alistShareParts(rawUrl);
  if (parts) return expandAlistShare(parts, "", authOpts.token || "", 0, []);
  return resolveOpenListDir(rawUrl, authOpts, { refresh });
}

// 扫描固定 AList 收件箱目录，仅返回视频文件（跳过宣传图/nfo/txt 等杂项，默认强制刷新目录缓存）
export async function listAlistInboxVideos(inboxUrl, cfg = {}, { refresh = true } = {}) {
  const url = String(inboxUrl || "").trim();
  if (!url) throw new Error("未配置 alistInboxUrl");
  const authOpts = getAlistAuthOptions(cfg);
  const items = await resolveAlistLinks(url, authOpts, { refresh });
  return items.filter((item) => DOWNLOAD_VIDEO_EXTS.has(extname(item.name || "").toLowerCase()));
}

export async function checkAlistInboxHealth(inboxUrl, cfg = {}) {
  const url = String(inboxUrl || "").trim();
  if (!url) return { configured: false, ok: false, error: "未配置 alistInboxUrl" };
  try {
    const { base, path } = parseOpenListDirUrl(url);
    const items = await openListList(base, path, getAlistAuthOptions(cfg), { refresh: false });
    return { configured: true, ok: true, count: items.length, url };
  } catch (e) {
    return { configured: true, ok: false, error: e.message, url };
  }
}

export async function normalizeDirectLinks(
  value,
  { alistToken = "", alistAuth = null, expandAlist = true, resolveQuarkShare = null } = {}
) {
  let input = value;
  if (typeof input === "string") input = input.split(/\r?\n/);
  if (!Array.isArray(input)) input = [];
  const authOpts = alistAuth || { token: alistToken };
  const links = [];
  const usedNames = new Map();

  const pushExpandedItems = (expandedItems, prefix = "alist") => {
    for (const al of expandedItems) {
      if (links.length >= DIRECT_LINK_LIMIT) break;
      const name = safeDownloadName(al.name, `${prefix}-${links.length + 1}.bin`);
      const count = usedNames.get(name.toLowerCase()) || 0;
      usedNames.set(name.toLowerCase(), count + 1);
      const extension = extname(name);
      const stem = extension ? name.slice(0, -extension.length) : name;
      const finalName = count ? `${stem} (${count + 1})${extension}` : name;
      const itemDownloader = isQbittorrentLink(String(al.url)) ? "qbittorrent" : "aria2";
      links.push({
        id: randomUUID(),
        url: String(al.url),
        name: finalName,
        path: finalName,
        size: al.size || 0,
        sourcePath: al.sourcePath || "",
        alistBase: al.alistBase || "",
        alistPath: al.alistPath || "",
        quarkTitle: al.quarkTitle || "",
        fromInbox: Boolean(al.fromInbox),
        downloader: itemDownloader,
      });
    }
  };

  for (const rawItem of input) {
    const item = typeof rawItem === "string" ? { url: rawItem } : rawItem || {};
    const rawUrl = String(item.url || "").trim();
    if (!rawUrl) continue;
    let url;
    try {
      url = new URL(rawUrl);
      if (!/^https?:$/.test(url.protocol) && url.protocol !== "magnet:") throw new Error("unsupported protocol");
    } catch {
      throw new Error(`无效的 HTTP/HTTPS、磁力或种子链接：${rawUrl.slice(0, 120)}`);
    }

    const downloader = isQbittorrentLink(rawUrl, url) ? "qbittorrent" : "aria2";
    const isQuarkShare = /(?:^|\.)pan\.quark\.cn$/i.test(url.hostname) && /^\/s\/[a-zA-Z0-9]+/i.test(url.pathname);
    if (isQuarkShare) {
      if (typeof resolveQuarkShare !== "function") {
        throw new Error("当前未启用夸克分享自动转存解析");
      }
      const quarkItems = await resolveQuarkShare(rawUrl);
      if (!quarkItems.length) throw new Error(`夸克分享中未找到视频文件：${rawUrl.slice(0, 120)}`);
      pushExpandedItems(quarkItems, "quark");
      continue;
    }

    if (expandAlist && downloader === "aria2" && isAlistShareUrl(rawUrl)) {
      let alistItems;
      try {
        alistItems = await resolveAlistLinks(rawUrl, authOpts);
      } catch (e) {
        throw new Error(`解析 alist 目录失败：${e.message}`);
      }
      if (!alistItems.length) throw new Error(`alist 目录无文件：${rawUrl.slice(0, 120)}`);
      pushExpandedItems(alistItems, "alist");
      continue;
    }

    const baseName = safeDownloadName(
      item.name || (downloader === "qbittorrent" ? guessTorrentName(rawUrl, links.length) : guessDirectFileName(url.toString(), links.length)),
      `download-${links.length + 1}.bin`
    );
    const count = usedNames.get(baseName.toLowerCase()) || 0;
    usedNames.set(baseName.toLowerCase(), count + 1);
    const extension = extname(baseName);
    const stem = extension ? baseName.slice(0, -extension.length) : baseName;
    const name = count ? `${stem} (${count + 1})${extension}` : baseName;
    let sourcePath = String(item.sourcePath || "");
    if (!sourcePath && url.protocol !== "magnet:") {
      try {
        sourcePath = decodeURIComponent(url.pathname || "");
      } catch {
        sourcePath = url.pathname || "";
      }
    }
    links.push({
      id: randomUUID(),
      url: url.toString(),
      name,
      path: name,
      size: Number(item.size) || 0,
      sourcePath,
      alistBase: item.alistBase || "",
      alistPath: item.alistPath || "",
      quarkTitle: item.quarkTitle || "",
      fromInbox: Boolean(item.fromInbox),
      downloader,
    });
    if (links.length >= DIRECT_LINK_LIMIT) break;
  }

  if (!links.length) throw new Error("请至少提供一个夸克分享链接、HTTP/HTTPS 直链、AList 链接或 PT 磁力/种子链接");
  return links;
}
