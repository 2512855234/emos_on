import { UA, getEffectiveToken, loadConfig } from "./config.mjs";

export const CLOUDFLARE_CHALLENGE_MESSAGE =
  "EMOS 接口触发了 Cloudflare 验证，服务端无法自动通过，请检查 apiBaseUrl（默认 https://api.emos.best）或重新登录。";

export function isCloudflareChallenge(text, contentType = "") {
  return (
    /text\/html/i.test(contentType) ||
    /Just a moment|cf-chl|challenge-platform|Enable JavaScript and cookies to continue/i.test(String(text || ""))
  );
}

function buildFetchSignal(timeoutMs, externalSignal) {
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  if (timeoutSignal && externalSignal) return AbortSignal.any([timeoutSignal, externalSignal]);
  return externalSignal || timeoutSignal || undefined;
}

// 服务端一律走 apiBaseUrl（api.emos.best，无 Cloudflare 挑战）。
export async function emosFetch(
  cfg,
  path,
  { method = "GET", body, headers = {}, baseUrl, timeoutMs = 30000, signal } = {}
) {
  const targetBase = baseUrl || cfg.apiBaseUrl || cfg.uploadApiBaseUrl || "https://api.emos.best";
  const h = { "User-Agent": UA, Accept: "*/*", ...headers };
  const token = getEffectiveToken(cfg);
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = body;
  if (payload && typeof payload === "object" && !(payload instanceof Uint8Array)) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(payload);
  }
  return fetch(new URL(path, targetBase), {
    method,
    headers: h,
    body: payload,
    signal: buildFetchSignal(timeoutMs, signal),
  });
}

export async function emosJson(cfg, path, options = {}) {
  const r = await emosFetch(cfg, path, options);
  const contentType = r.headers.get("content-type") || "";
  const text = await r.text();
  if (isCloudflareChallenge(text, contentType)) {
    const error = new Error(CLOUDFLARE_CHALLENGE_MESSAGE);
    error.authFailed = true;
    error.status = r.status;
    throw error;
  }
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  if (!r.ok) {
    const message = data?.message || data?.error || data?.msg || text || `HTTP ${r.status}`;
    const error = new Error(String(message).slice(0, 500));
    error.status = r.status;
    if (r.status === 401 || r.status === 403) error.authFailed = true;
    throw error;
  }
  return data;
}

let lastSelfTest = null;

export function getLastSelfTest() {
  return lastSelfTest;
}

export async function runEmosSelfTest(cfg = loadConfig()) {
  const host = cfg.apiBaseUrl || cfg.uploadApiBaseUrl || "https://api.emos.best";
  const result = {
    ok: false,
    host,
    status: 0,
    cloudflare: false,
    message: "",
    checkedAt: new Date().toISOString(),
  };
  if (!getEffectiveToken(cfg)) {
    result.message = "尚未配置 EMOS Token";
    lastSelfTest = result;
    return result;
  }
  try {
    const response = await emosFetch(cfg, "/api/video/list?page=1&page_size=1", { timeoutMs: 15000 });
    result.status = response.status;
    const contentType = response.headers.get("content-type") || "";
    const text = await response.text();
    if (isCloudflareChallenge(text, contentType)) {
      result.cloudflare = true;
      result.message = "命中 Cloudflare 挑战";
    } else if (!response.ok) {
      result.message = `HTTP ${response.status}`;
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

export async function checkSignStatus(cfg) {
  if (!getEffectiveToken(cfg)) return { is_sign: false, hasToken: false };
  const data = await emosJson(cfg, "/api/sign/check", { timeoutMs: 15000 });
  return { ...data, hasToken: true };
}

// ---------- 片单管理 API ----------

function toItems(data) {
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data?.items)) return data.data.items;
  if (Array.isArray(data)) return data;
  return [];
}

export async function listWatches(cfg, { filter = "all", query = "", page = 1, pageSize = 8 } = {}) {
  const params = new URLSearchParams({
    type: "video",
    page: String(Math.max(1, Number(page) || 1)),
    page_size: String(Math.max(1, Math.min(50, Number(pageSize) || 8))),
  });
  if (query) params.set("name", String(query).trim());
  if (filter === "mine") params.set("is_self", "1");
  if (filter === "subscribed") params.set("is_subscribe", "1");
  const data = await emosJson(cfg, `/api/watch?${params.toString()}`);
  const items = toItems(data);
  const total = Number(data?.total ?? items.length);
  return {
    items,
    total,
    page: Number(data?.page ?? page),
    pageSize: Number(data?.page_size ?? pageSize),
  };
}

export async function getWatchById(cfg, watchId) {
  const params = new URLSearchParams({ type: "video", watch_id: String(watchId), page: "1", page_size: "1" });
  const data = await emosJson(cfg, `/api/watch?${params.toString()}`);
  const items = toItems(data);
  return items.find((w) => String(w.id ?? w.watch_id) === String(watchId)) || items[0] || null;
}

export async function saveWatch(cfg, watch) {
  const body = {
    id: watch.id ?? null,
    type: "video",
    name: String(watch.name || "").trim().slice(0, 100),
    description: String(watch.description ?? "").trim(),
    is_public: watch.is_public !== false,
    point: Math.max(0, Math.min(50000, Number(watch.point) || 0)),
    tags: Array.isArray(watch.tags) ? watch.tags : [],
    is_show_empty: watch.is_show_empty !== false,
  };
  if (watch.image_poster_url) body.image_poster_url = String(watch.image_poster_url).trim();
  return emosJson(cfg, "/api/watch", { method: "POST", body });
}

export async function deleteWatch(cfg, watchId) {
  return emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}`, { method: "DELETE" });
}

export async function toggleWatchSubscribe(cfg, watchId) {
  return emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/subscribe`, { method: "PUT" });
}

export async function listWatchVideos(cfg, watchId, { title = "" } = {}) {
  const params = new URLSearchParams({ video_title: String(title || "") });
  const data = await emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/video?${params.toString()}`);
  return toItems(data);
}

export async function searchWatchAvailableVideos(cfg, watchId, { title, type = "" } = {}) {
  const params = new URLSearchParams({ title: String(title || "").trim() });
  if (type) params.set("type", type);
  const data = await emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/video/search?${params.toString()}`);
  return toItems(data);
}

export async function addVideoToWatch(cfg, watchId, videoId, { sort = 80, remark = null } = {}) {
  return emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/video/${encodeURIComponent(videoId)}`, {
    method: "POST",
    body: { sort, remark },
  });
}

export async function removeVideoFromWatch(cfg, watchId, videoId) {
  return emosJson(cfg, `/api/watch/${encodeURIComponent(watchId)}/video/${encodeURIComponent(videoId)}`, {
    method: "DELETE",
  });
}

export async function searchLibraryVideos(cfg, query, { type = "", pageSize = 8 } = {}) {
  const params = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_media: "1" });
  if (type) params.set("type", type);
  const list = await emosJson(cfg, `/api/video/list?${params.toString()}`).catch(() => null);
  const listItems = toItems(list);
  if (listItems.length) return listItems;

  const fallbackParams = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_genre: "1" });
  if (type) fallbackParams.set("type", type);
  const fallback = await emosJson(cfg, `/api/video/search?${fallbackParams.toString()}`);
  return toItems(fallback);
}
