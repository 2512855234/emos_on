import { randomUUID } from "node:crypto";
import { basename, extname } from "node:path";
import { UA } from "./config.mjs";
import { safeDownloadName } from "./rename.mjs";

export const DIRECT_LINK_LIMIT = 2000;
export const ALIST_LIST_LIMIT = 2000;
const ALIST_PER_PAGE = 200;
const ALIST_GUEST_TTL_MS = 30 * 60 * 1000;

const alistGuestTokenCache = new Map();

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

function buildPublicFileUrl(base, path) {
  const normalized = String(path || "/").replace(/^\/+/, "");
  return `${base}/d/${normalized
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;
}

function getOpenListHeaders(token = "") {
  const headers = { "Content-Type": "application/json", "User-Agent": UA, Accept: "application/json" };
  const auth = String(token || "").trim();
  // AList/OpenList Authorization 为原始 JWT，不带 Bearer 前缀
  if (auth) headers.Authorization = auth;
  return headers;
}

async function getAlistGuestToken(base, { forceRefresh = false } = {}) {
  const cached = alistGuestTokenCache.get(base);
  if (!forceRefresh && cached && Date.now() - cached.at < ALIST_GUEST_TTL_MS) {
    return cached.token;
  }
  try {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: getOpenListHeaders(""),
      body: JSON.stringify({ username: "guest", password: "" }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await r.json().catch(() => ({}));
    if (data?.code === 200 && data?.data?.token) {
      alistGuestTokenCache.set(base, { token: data.data.token, at: Date.now() });
      return data.data.token;
    }
  } catch {
    /* 匿名站点忽略 guest 登录失败 */
  }
  alistGuestTokenCache.delete(base);
  return "";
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

async function openListListPage(base, path, page, token = "", allowRefresh = true) {
  const payload = { path: path || "/", password: "", page, per_page: ALIST_PER_PAGE, refresh: false };
  const manualToken = String(token || "").trim();
  const authToken = manualToken || (await getAlistGuestToken(base));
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

  if (tokenExpired && !manualToken && allowRefresh) {
    await getAlistGuestToken(base, { forceRefresh: true });
    return openListListPage(base, path, page, token, false);
  }
  throw new Error(`列表 API 全部失败：${errors.join(" | ")}`);
}

async function openListList(base, path, token = "") {
  const collected = [];
  for (let page = 1; page <= 50; page++) {
    const { content, total } = await openListListPage(base, path, page, token);
    collected.push(...content);
    if (content.length < ALIST_PER_PAGE || (total > 0 && collected.length >= total) || collected.length >= ALIST_LIST_LIMIT) {
      break;
    }
  }
  return collected;
}

async function openListGet(base, path, token = "", allowRefresh = true) {
  const payload = { path: path || "/", password: "" };
  const manualToken = String(token || "").trim();
  const authToken = manualToken || (await getAlistGuestToken(base));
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

  if (tokenExpired && !manualToken && allowRefresh) {
    await getAlistGuestToken(base, { forceRefresh: true });
    return openListGet(base, path, token, false);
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
      acc.push({
        name: item.name,
        size: Number(item.size) || 0,
        path: childPath,
        rawUrl: getListItemUrl(item),
      });
    }
  }
  return acc;
}

async function resolveOpenListDir(rawUrl, token = "") {
  const url = new URL(rawUrl);
  const base = `${url.protocol}//${url.host}`;
  const pathname = decodeURIComponent(url.pathname.replace(/\/+$/, ""));
  const path = pathname.replace(/^\/d(?=\/|$)/, "") || "/";
  const items = await expandOpenListPath(base, path, token, 0, []);
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(5, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx];
        try {
          const info = item.rawUrl ? null : await openListGet(base, item.path, token);
          const raw = item.rawUrl || getListItemUrl(info);
          results[idx] = {
            url: raw || buildPublicFileUrl(base, item.path),
            name: item.name,
            size: item.size,
            sourcePath: item.path,
          };
        } catch {
          results[idx] = {
            url: buildPublicFileUrl(base, item.path),
            name: item.name,
            size: item.size,
            sourcePath: item.path,
          };
        }
      }
    })
  );
  return results.filter(Boolean);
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
  return acc;
}

export async function resolveAlistLinks(rawUrl, token = "") {
  const parts = alistShareParts(rawUrl);
  if (parts) return expandAlistShare(parts, "", token, 0, []);
  return resolveOpenListDir(rawUrl, token);
}

export async function normalizeDirectLinks(value, { alistToken = "", expandAlist = true } = {}) {
  let input = value;
  if (typeof input === "string") input = input.split(/\r?\n/);
  if (!Array.isArray(input)) input = [];
  const links = [];
  const usedNames = new Map();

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
    if (expandAlist && downloader === "aria2" && isAlistShareUrl(rawUrl)) {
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
        const itemDownloader = isQbittorrentLink(String(al.url)) ? "qbittorrent" : "aria2";
        links.push({
          id: randomUUID(),
          url: String(al.url),
          name: finalName,
          path: finalName,
          size: al.size || 0,
          sourcePath: al.sourcePath || "",
          downloader: itemDownloader,
        });
      }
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
      downloader,
    });
    if (links.length >= DIRECT_LINK_LIMIT) break;
  }

  if (!links.length) throw new Error("请至少提供一个 HTTP/HTTPS 直链、AList 链接或 PT 磁力/种子链接");
  return links;
}
