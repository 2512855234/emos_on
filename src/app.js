const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const userInfoEl = $("user-info");
const TOKEN_KEY = "emos_token";
const FIXED_UPLOAD_STORAGE = "zn_r2_upload";
const AUTO_UPLOAD_STORAGES = [FIXED_UPLOAD_STORAGE, "default", "global", "internal"];
let baseUrl = "";
let lastUser = null; // 缓存最近一次 /api/user 结果

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = "pill pill--" + kind;
}
function getToken() { return localStorage.getItem(TOKEN_KEY) || ""; }
function setToken(t) { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); }

// 轻提示
const CLOUDFLARE_CHALLENGE_MESSAGE = "EMOS \u63a5\u53e3\u89e6\u53d1\u4e86 Cloudflare \u6d4f\u89c8\u5668\u9a8c\u8bc1\u3002\u8bf7\u5148\u5728\u6d4f\u89c8\u5668\u65b0\u6807\u7b7e\u9875\u6253\u5f00 EMOS \u9875\u9762\u5b8c\u6210\u9a8c\u8bc1\uff0c\u518d\u56de\u5230\u672c\u9875\u9762\u91cd\u8bd5\uff1b\u672c\u5730\u4e0b\u8f7d\u89c6\u9891\u5df2\u6539\u4e3a\u6d4f\u89c8\u5668\u76f4\u4f20\uff0c\u907f\u514d Node \u670d\u52a1\u5668\u88ab\u6311\u6218\u9875\u62e6\u622a\u3002";
function isCloudflareChallenge(data) {
  return typeof data === "string" && /Just a moment|cf-chl|challenge-platform|Enable JavaScript and cookies to continue/i.test(data);
}
function getEmosError(data, fallback = "\u8bf7\u6c42\u5931\u8d25") {
  if (isCloudflareChallenge(data)) return CLOUDFLARE_CHALLENGE_MESSAGE;
  if (data && typeof data === "object") {
    const nested = data.data && typeof data.data === "object" ? data.data : {};
    return data.message || data.error || data.msg || nested.message || nested.error || nested.msg || fallback;
  }
  return String(data || fallback).replace(/<[^>]+>/g, "").trim().slice(0, 300) || fallback;
}

function toast(msg) {
  const box = $("toast");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}
function copyText(text) {
  navigator.clipboard?.writeText(text).then(
    () => toast("已复制：" + (text.length > 16 ? text.slice(0, 16) + "…" : text)),
    () => toast("复制失败")
  );
}

async function readJsonResponse(response, fallbackMessage = "请求失败") {
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const preview = text.trim().slice(0, 120);
    const isHtml = /^<!doctype html|^<html|^</i.test(preview);
    throw new Error(isHtml ? `${fallbackMessage}：接口返回了 HTML，请重启本地服务后再试` : `${fallbackMessage}：接口返回了非 JSON 内容`);
  }
  if (!response.ok) throw new Error(data.error || data.message || fallbackMessage);
  return data;
}

function setDisplayName(name) {
  $("profile-name").textContent = name || "未登录";
  $("welcome-name").textContent = name || "访客";
  $("sidebar-username").textContent = name || "未登录";
}

/**
 * 浏览器直连 EMOS API(真实 TLS 能过 Cloudflare, CORS 允许 *)。
 */
async function emosApi(path, { method = "GET", body } = {}) {
  const token = getToken();
  const headers = { Accept: "*/*" };
  if (token) headers["Authorization"] = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetch(new URL(path, baseUrl).href, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { ok: r.ok, status: r.status, data };
}

// ---------- 登录流程 ----------
$("btn-login").addEventListener("click", async () => {
  setStatus("正在生成登录链接…", "unknown");
  try {
    const r = await fetch("/api/login/start", { method: "POST" });
    const data = await r.json();
    if (data.error) { setStatus(data.error, "bad"); return; }
    window.open(data.loginUrl, "_blank");
    setStatus("已打开登录页，登录后自动回填…", "unknown");
  } catch (e) {
    setStatus("生成登录链接失败：" + e.message, "bad");
  }
});

// 回调页设置 localStorage 后,本窗口收到 storage 事件
window.addEventListener("storage", (e) => {
  if (e.key === TOKEN_KEY && e.newValue) {
    setStatus("检测到 token，正在验证…", "unknown");
    refreshStatus();
  }
});

$("btn-refresh").addEventListener("click", refreshStatus);

// 手动保存 token(支持粘贴 token 或 emos.best/#/sign?token=xxx 网址)
$("btn-save-token").addEventListener("click", async () => {
  const raw = $("manual-token").value.trim();
  if (!raw) { toast("请粘贴 token 或登录后的网址"); return; }
  const m = raw.match(/[?&#]token=([^&\s]+)/);
  const token = m ? m[1] : raw;
  setToken(token);
  await fetch("/api/login/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  toast("已保存 token");
  refreshStatus();
});

$("btn-logout").addEventListener("click", async () => {
  setToken("");
  await fetch("/api/login/logout", { method: "POST" });
  lastUser = null;
  setStatus("已退出", "bad");
  userInfoEl.classList.add("hidden");
  updateLoginUI(false);
  setDisplayName("");
});

// 复制按钮
$("btn-copy-token").addEventListener("click", () => {
  const t = getToken();
  t ? copyText(t) : toast("暂无 token，请先登录");
});
$("btn-copy-uid").addEventListener("click", () => {
  const uid = lastUser?.user_id || (lastUser?.username || "");
  uid ? copyText(uid) : toast("暂无用户信息，先拉取 /api/user");
});

// ---------- 状态查询(浏览器直连) ----------
async function refreshStatus() {
  const token = getToken();
  if (!token) {
    setStatus("未登录", "bad");
    userInfoEl.classList.add("hidden");
    updateLoginUI(false);
    setDisplayName("");
    return;
  }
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
      userInfoEl.innerHTML = `<div><svg class="ico" aria-hidden="true" style="color:var(--brand)"><use href="#i-id-card"/></svg> 用户ID：<b>${data.user_id || "-"}</b></div>`;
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

function updateLoginUI(loggedIn) {
  $("btn-login").classList.toggle("hidden", loggedIn);
  $("card-token").classList.toggle("hidden", loggedIn);
  $("card-user-data").classList.toggle("hidden", !loggedIn);
  // 未登录时隐藏导航（标签页），只留主页的登录卡片；登录后恢复。
  document.querySelector(".tabbar")?.classList.toggle("hidden", !loggedIn);
  if (!loggedIn) {
    $("sheet")?.setAttribute("aria-hidden", "true");
    $("sheet-overlay")?.setAttribute("hidden", "");
    if (pageIdFromHash() !== "page-dashboard") showPage("page-dashboard");
  }
}

function formatBytes(bytes) {
  if (bytes === 0 || bytes == null) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

function formatDuration(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!total) return "-";
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function formatDate(value) {
  if (!value) return "-";
  return String(value).slice(0, 10);
}

function renderUserData(data) {
  const serverVideo = data.server_video || "-";
  const tgId = data.telegram_user_id != null ? String(data.telegram_user_id) : "未绑定";
  const userId = data.user_id || "-";
  const pwd = data.password != null ? String(data.password) : "-";
  const sizeUpload = data.size_upload != null ? formatBytes(data.size_upload) : "-";
  const carrot = data.carrot != null ? String(data.carrot) : "-";

  $("field-server-video").textContent = serverVideo;
  $("field-telegram-user-id").textContent = tgId;
  $("field-user-id").textContent = userId;
  $("field-password").textContent = pwd;
  $("field-size-upload").textContent = sizeUpload;
  $("field-carrot").textContent = carrot;
}

// ---------- 示例:用 token 拉 API 数据展示 ----------
async function fetchUserData() {
  const { ok, status, data } = await emosApi("/api/user");
  if (ok && data && typeof data === "object") {
    lastUser = data;
    if (data.username) setDisplayName(data.username);
    renderUserData(data);
  }
}

// ---------- 上传 ----------
let uploadItems = [];
let uploadItemSeq = 0;
let currentTargetItemId = null;
let pipelineTargetItem = null;
let modalSearchSeq = 0;
let detailUploadState = null;
let quarkState = {
  files: [],
  rawLinks: [],
  lastQueue: [],
  renderedRows: new Map(),
  lastScrolledId: "",
  taskTimer: null,
  scannedSuccessIds: new Set(),
};
// 自动流水线：粘贴链接 → 下载 → 重命名 → 识别 → 上传 → 删除本地文件。
// 服务端驱动，浏览器关闭也会继续；本页只是看状态和处理识别失败项的控制台。
let pipelineEnabled = true;
let pipelineState = { items: [] };
let downloadFileState = {
  files: [],
  selected: new Set(),
};
const managedUploadTimers = new Map();
const episodeCache = new Map();
const VIDEO_EXTS = new Set(["mp4", "mkv", "mov", "avi", "webm", "m4v", "ts"]);
const SUBTITLE_EXTS = new Set(["srt", "ass", "ssa", "vtt", "sub"]);

// ---------- 上传队列持久化（刷新后恢复） ----------
const UPLOAD_QUEUE_KEY = "emos_upload_queue_v1";
let queuePersistTimer = null;

// 用户从上传队列里「移除」过的下载目录文件要记住，避免刷新/自动扫描时又被重新加回来。
const REMOVED_MANAGED_KEY = "emos_removed_managed_v1";
let removedManagedPaths = new Set();
// Windows 服务端可能返回反斜杠分隔符，统一转成正斜杠再比较。
function normalizeManagedPath(path) {
  return String(path || "").toLowerCase().replace(/\\/g, "/");
}
function loadRemovedManagedPaths() {
  try {
    const raw = localStorage.getItem(REMOVED_MANAGED_KEY);
    removedManagedPaths = new Set((raw ? JSON.parse(raw) : []).map(normalizeManagedPath));
  } catch (e) {
    removedManagedPaths = new Set();
  }
}
function persistRemovedManagedPaths() {
  try {
    localStorage.setItem(REMOVED_MANAGED_KEY, JSON.stringify([...removedManagedPaths]));
  } catch (e) {
    /* 忽略隐私模式 / 配额错误 */
  }
}

function serializeUploadItem(item) {
  const file = item.file || {};
  return {
    id: item.id,
    createdAt: item.createdAt || Date.now(),
    key: item.key || "",
    kind: item.kind || "video",
    parsed: item.parsed || null,
    target: item.target || null,
    progress: Number(item.progress || 0),
    status: item.status || "queued",
    error: item.error || "",
    searchResults: item.searchResults || [],
    managedPath: item.managedPath || "",
    managedUploadJobId: item.managedUploadJobId || "",
    renamed: Boolean(item.renamed),
    originalName: item.originalName || "",
    localDeleted: Boolean(item.localDeleted),
    needsFile: Boolean(item.needsFile),
    fileMeta: {
      name: file.name || "",
      size: Number(file.size || 0),
      type: file.type || "",
      lastModified: Number(file.lastModified || 0),
      webkitRelativePath: file.webkitRelativePath || "",
    },
  };
}

function persistUploadQueue() {
  try {
    localStorage.setItem(UPLOAD_QUEUE_KEY, JSON.stringify(uploadItems.map(serializeUploadItem)));
  } catch (e) {
    /* 忽略隐私模式 / 配额错误 */
  }
}

function scheduleQueuePersist() {
  clearTimeout(queuePersistTimer);
  queuePersistTimer = setTimeout(persistUploadQueue, 250);
}

function restoreUploadQueue() {
  let saved = [];
  try {
    const raw = localStorage.getItem(UPLOAD_QUEUE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (e) {
    saved = [];
  }
  if (!Array.isArray(saved)) saved = [];
  uploadItems = saved
    .filter((s) => s && s.fileMeta && s.fileMeta.name)
    .filter((s) => !(s.managedPath && removedManagedPaths.has(normalizeManagedPath(s.managedPath))))
    .map((s) => {
      const meta = s.fileMeta || {};
      const file = {
        name: meta.name || "",
        size: Number(meta.size || 0),
        type: meta.type || "",
        lastModified: Number(meta.lastModified || 0),
        webkitRelativePath: meta.webkitRelativePath || "",
      };
      const isManaged = Boolean(s.managedPath);
      const isDone = s.status === "success";
      return {
        id: ++uploadItemSeq,
        createdAt: s.createdAt || meta.lastModified || Date.now(),
        key: s.key || "",
        file,
        kind: s.kind === "subtitle" ? "subtitle" : "video",
        parsed: s.parsed || null,
        target: s.target || null,
        progress: isDone ? 100 : Number(s.progress || 0),
        status: isDone ? "success" : "queued",
        error: s.error || "",
        searchResults: Array.isArray(s.searchResults) ? s.searchResults : [],
        managedPath: s.managedPath || "",
        managedUploadJobId: s.managedUploadJobId || "",
        renamed: Boolean(s.renamed),
        originalName: s.originalName || "",
        localDeleted: Boolean(s.localDeleted),
        needsFile: !isManaged && !isDone,
      };
    });
}

function pickFileForItem(item) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = item.kind === "subtitle"
    ? ".srt,.ass,.ssa,.vtt,.sub"
    : "video/*,.mp4,.mkv,.mov,.avi,.webm,.m4v,.ts";
  input.onchange = () => {
    const file = input.files && input.files[0];
    if (!file) return;
    item.file = file;
    item.needsFile = false;
    item.key = [file.webkitRelativePath || file.name, file.size, file.lastModified].join("|");
    item.progress = 0;
    item.error = "";
    item.status = item.target ? "ready" : "queued";
    renderQueue();
    if (!item.target) identifyQueueItem(item);
  };
  input.click();
}

function showPage(id) {
  $("page-dashboard").classList.toggle("hidden", id !== "page-dashboard");
  $("page-media").classList.toggle("hidden", id !== "page-media");
  $("page-watch").classList.toggle("hidden", id !== "page-watch");
  $("page-telegram").classList.toggle("hidden", id !== "page-telegram");
  $("page-upload").classList.toggle("hidden", id !== "page-upload");
  document.querySelector(".js-nav-home")?.classList.toggle("is-active", id === "page-dashboard");
  document.querySelector(".js-nav-media")?.classList.toggle("is-active", id === "page-media");
  document.querySelector(".js-nav-watch")?.classList.toggle("is-active", id === "page-watch");
  document.querySelector(".tab.js-nav-upload")?.classList.toggle("is-active", id === "page-upload");
ensurePageData(id);
const hash = id.replace("page-", "");
  if (location.hash !== "#" + hash) history.replaceState(null, "", "#" + hash);
  if (id === "page-upload") beginPipelinePolling();
  else stopPipelinePolling();
}

// 页面首次进入时才拉数据；手动「刷新」按钮走各自的 force 路径。
let telegramConfigLoaded = false;
let aria2ConfigLoaded = false;

function ensurePageData(id) {
  if (id === "page-media" && !mediaState.loaded) loadMedia();
  if (id === "page-watch" && !watchState.loaded) loadWatchList();
  if (id === "page-telegram" && !telegramConfigLoaded) loadTelegramConfig();
  if (id === "page-upload" && !aria2ConfigLoaded) loadAria2Config();
}

// ---------- hash 路由：刷新后停留在原页面 ----------
function pageIdFromHash() {
  const h = location.hash.replace(/^#/, "");
  const valid = ["dashboard", "media", "watch", "telegram", "upload"];
  return valid.includes(h) ? "page-" + h : "page-dashboard";
}
window.addEventListener("hashchange", () => {
  showPage(pageIdFromHash());
});

$("btn-upload-back").addEventListener("click", () => showPage("page-dashboard"));

document.querySelector(".js-nav-home")?.addEventListener("click", (e) => {
  e.preventDefault();
  showPage("page-dashboard");
});

document.querySelector(".js-nav-media")?.addEventListener("click", (e) => {
  e.preventDefault();
  showPage("page-media");
  showMediaListView();
});

document.querySelector(".js-nav-watch")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("sheet").classList.remove("is-open");
  $("sheet").setAttribute("aria-hidden", "true");
  $("sheet-overlay").hidden = true;
  showPage("page-watch");
  showWatchListView();
});

document.querySelector(".js-nav-telegram")?.addEventListener("click", (e) => {
  e.preventDefault();
  $("sheet").classList.remove("is-open");
  $("sheet").setAttribute("aria-hidden", "true");
  $("sheet-overlay").hidden = true;
  showPage("page-telegram");
});

document.querySelectorAll(".js-nav-upload").forEach(link => {
  link.addEventListener("click", (e) => {
    e.preventDefault();
    $("sheet").classList.remove("is-open");
    $("sheet").setAttribute("aria-hidden", "true");
    $("sheet-overlay").hidden = true;
    showPage("page-upload");
  });
});

// ---------- 媒体 ----------
const mediaState = {
  page: 1,
  pageSize: 20,
  total: 0,
  items: [],
  selected: null,
  loaded: false,
  loading: false,
  detailSeasons: [],
  detailExpandedSeasonKey: "",
  detailSeasonEpisodes: [],
  detailSeasonResources: [],
  detailSeasonLoading: false,
  detailSeasonError: "",
  detailMovieResources: [],
  detailMovieLoading: false,
  detailMovieError: "",
};

function mediaTypeText(type) {
  return type === "movie" ? "电影" : type === "tv" ? "电视剧" : (type || "-");
}

function setMediaLoading(loading) {
  mediaState.loading = loading;
  $("btn-media-search").disabled = loading;
  $("btn-media-refresh").disabled = loading;
  $("btn-media-prev").disabled = loading || mediaState.page <= 1;
  $("btn-media-next").disabled = loading || mediaState.page >= getMediaTotalPages();
}

function getMediaTotalPages() {
  return Math.max(1, Math.ceil((Number(mediaState.total) || 0) / mediaState.pageSize));
}

function buildMediaParams() {
  const query = $("media-query").value.trim();
  const type = $("media-type").value;
  const params = new URLSearchParams({
    page: String(mediaState.page),
    page_size: String(mediaState.pageSize),
  });
  if (query) params.set("title", query);
  if (type) params.set("type", type);
  params.set("with_media", "1");
  return params;
}

function normalizeMediaPayload(data) {
  const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  return {
    items,
    total: Number(data?.total ?? items.length),
    page: Number(data?.page ?? mediaState.page),
    pageSize: Number(data?.page_size ?? mediaState.pageSize),
  };
}

async function loadMedia() {
  setMediaLoading(true);
  renderMediaHead();
  // 骨架行占住表格高度，避免加载完成时的塌陷再撑开
  $("media-results-body").innerHTML = Array.from({ length: 8 }, () =>
    `<tr class="skel-row">${Array.from({ length: 5 }, () => '<td><span class="skel skel-line"></span></td>').join("")}</tr>`
  ).join("");
  try {
    const { ok, status, data } = await emosApi("/api/video/list?" + buildMediaParams().toString());
    if (!ok) throw new Error(data?.message || "HTTP " + status);
    const payload = normalizeMediaPayload(data);
    mediaState.items = payload.items;
    mediaState.total = payload.total;
    mediaState.page = payload.page || mediaState.page;
    mediaState.pageSize = payload.pageSize || mediaState.pageSize;
    mediaState.loaded = true;
    renderMedia();
  } catch (e) {
    mediaState.items = [];
    mediaState.total = 0;
    $("media-results-body").innerHTML = `<tr class="queue-empty-row"><td colspan="5">加载失败：${escapeHtml(e.message)}</td></tr>`;
    renderMediaStats();
  } finally {
    setMediaLoading(false);
  }
}

function renderMedia() {
  renderMediaHead();
  renderMediaRows();
  renderMediaStats();
  setMediaLoading(false);
}

function renderMediaHead() {
  $("media-table-head").innerHTML = `
    <tr>
      <th>片名</th>
      <th>类型</th>
      <th>编号</th>
      <th>资源</th>
      <th>日期</th>
    </tr>
  `;
}

function renderMediaRows() {
  const body = $("media-results-body");
  if (!mediaState.items.length) {
    body.innerHTML = `<tr class="queue-empty-row"><td colspan="5">没有匹配的媒体数据</td></tr>`;
    return;
  }
  body.innerHTML = "";
  mediaState.items.forEach((item) => {
    const tr = document.createElement("tr");
    tr.className = "media-row";
    tr.dataset.mediaKey = getMediaRowKey(item);
    tr.innerHTML = renderLibraryRow(item);
    tr.addEventListener("click", () => {
      openMediaDetail(item);
    });
    body.appendChild(tr);
  });
}

function renderMediaStats() {
  const totalPages = getMediaTotalPages();
  $("media-total").textContent = String(mediaState.total || 0);
  $("media-page-label").textContent = `${mediaState.page} / ${totalPages}`;
  $("btn-media-prev").disabled = mediaState.loading || mediaState.page <= 1;
  $("btn-media-next").disabled = mediaState.loading || mediaState.page >= totalPages;
}

function getMediaRowKey(item) {
  return item.video_id || item.item_id || item.tmdb_id || "";
}

function getVideoId(item) {
  return parsePlainId(item?.video_id) || parsePlainId(item?.item_id);
}

function renderLibraryRow(item) {
  const poster = getVideoPoster(item);
  return `
    <td>
<div class="media-title-cell">
        ${poster ? `<img src="${escapeHtml(poster)}" alt="" width="42" height="62" loading="lazy" decoding="async">` : '<span class="media-poster-fallback"><svg class="ico" aria-hidden="true"><use href="#i-film"/></svg></span>'}
        <span><strong>${escapeHtml(item.video_title || "未命名")}</strong><small>${escapeHtml(item.video_origin_title || item.video_description || "")}</small></span>
      </div>
    </td>
    <td>${mediaTypeText(item.video_type)}</td>
    <td>${escapeHtml(item.item_id || ("video " + (item.video_id || "-")))}<br><span class="queue-muted">TMDB ${escapeHtml(item.tmdb_id || "-")}</span></td>
    <td>${item.medias_count ?? 0} 资源<br><span class="queue-muted">${item.subtitles_count ?? 0} 字幕</span></td>
    <td>${formatDate(item.video_date_air || item.date_air)}</td>
  `;
}

function selectMediaItem(item) {
  mediaState.selected = item;
  document.querySelectorAll(".media-row").forEach((row) => {
    row.classList.toggle("is-selected", row.dataset.mediaKey === String(getMediaRowKey(item)));
  });
}

function showMediaListView() {
  $("media-list-view").classList.remove("hidden");
  $("media-detail-view").classList.add("hidden");
}

async function openMediaDetail(item) {
  selectMediaItem(item);
  $("media-list-view").classList.add("hidden");
  $("media-detail-view").classList.remove("hidden");
  mediaState.detailSeasons = [];
  mediaState.detailExpandedSeasonKey = "";
  mediaState.detailSeasonEpisodes = [];
  mediaState.detailSeasonResources = [];
  mediaState.detailSeasonLoading = false;
  mediaState.detailSeasonError = "";
  mediaState.detailMovieResources = [];
  mediaState.detailMovieLoading = item.video_type === "movie";
  mediaState.detailMovieError = "";
  renderMediaDetailPage(item, { loading: true });
  const videoId = getVideoId(item);
  if (!videoId) {
    mediaState.detailMovieLoading = false;
    if (item.video_type === "movie") mediaState.detailMovieError = "缺少 video_id，无法加载资源";
    renderMediaDetailPage(item, { error: "缺少 video_id，无法加载详情" });
    return;
  }
  try {
    if (item.video_type === "tv") {
      mediaState.detailSeasons = await fetchMediaSeasons(videoId);
    } else if (item.video_type === "movie") {
      mediaState.detailMovieResources = await fetchMovieResources(videoId);
    }
  } catch (e) {
    if (item.video_type === "movie") {
      mediaState.detailMovieError = e.message;
    } else {
      mediaState.detailSeasonError = e.message;
    }
  } finally {
    mediaState.detailMovieLoading = false;
    renderMediaDetailPage(item, { error: mediaState.detailSeasonError });
  }
}

async function fetchMediaSeasons(videoId) {
  const { ok, status, data } = await emosApi(`/api/video/${encodeURIComponent(videoId)}/season`);
  if (!ok) throw new Error(data?.message || "HTTP " + status);
  return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
}

async function fetchMediaResourceList(videoId, { seasonId = "", episodeId = "" } = {}) {
  const params = new URLSearchParams({
    video_list_id: String(videoId),
    video_season_id: seasonId === "" ? "" : String(seasonId),
    video_episode_id: episodeId === "" ? "" : String(episodeId),
    video_part_id: "",
    include_metadata: "",
  });
  const { ok, status, data } = await emosApi("/api/video/media/list?" + params.toString());
  if (!ok) throw new Error(data?.message || "HTTP " + status);
  return Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
}

async function fetchMovieResources(videoId) {
  const resources = await fetchMediaResourceList(videoId);
  return resources.filter((resource) => !resourceHasSeasonOrEpisodeRef(resource));
}

async function fetchSeasonResources(videoId, season, episodes = []) {
  const seasonId = season?.season_id ?? "";
  const seasonResources = (await fetchMediaResourceList(videoId, { seasonId }))
    .filter((resource) => resourceBelongsToSeason(resource, season));

  if (seasonResources.some(resourceHasEpisodeRef)) {
    return seasonResources;
  }
  if (seasonResources.length && episodes.length === 1) {
    return seasonResources.map((resource) => tagResourceWithEpisode(resource, season, episodes[0]));
  }

  const candidates = episodes.filter((episode) => Number(episode.medias_count || 0) > 0);
  const targets = candidates.length ? candidates : (seasonHasMedia(season, false) ? episodes : []);
  if (!targets.length) return [];

  const batches = await Promise.allSettled(targets.map((episode) => fetchEpisodeResources(videoId, season, episode)));
  return batches.flatMap((result) => result.status === "fulfilled" ? result.value : []);
}

async function fetchEpisodeResources(videoId, season, episode) {
  const episodeId = episode?.episode_id ?? parsePlainId(episode?.item_id);
  if (!episodeId) return [];
  const seasonId = season?.season_id ?? episode?.season_id ?? "";
  const resources = await fetchMediaResourceList(videoId, { seasonId, episodeId });
  return resources.map((resource) => tagResourceWithEpisode(resource, season, episode));
}

function renderMediaDetailPage(item, state = {}) {
  $("media-detail-page").innerHTML = `
    ${renderMediaInfoCard(item)}
    ${renderMovieResourcePanel(item)}
    ${renderSeasonPanel(item, state)}
  `;
}

function renderMediaInfoCard(item) {
  const poster = getVideoPoster(item);
  const itemId = parsePlainId(item.item_id) || parsePlainId(item.video_id);
  const description = item.video_description || item.description || "暂无简介";
  return `
    <section class="detail-card detail-card--hero">
      <div class="detail-hero">
        ${poster ? `<img class="detail-poster" src="${escapeHtml(poster)}" alt="" width="100" height="160" loading="lazy" decoding="async">` : '<span class="detail-poster detail-poster--empty"><svg class="ico" aria-hidden="true"><use href="#i-film"/></svg></span>'}
        <div class="detail-hero__body">
          <h1>${escapeHtml(item.video_title || "未命名")}</h1>
          <div class="detail-pills">
            <span>${mediaTypeText(item.video_type)}</span>
            <span>TMDB ${escapeHtml(item.tmdb_id || "-")}</span>
            <span>Video ID ${escapeHtml(item.video_id || "-")}</span>
            <span>TODB ${escapeHtml(item.todb_id || "-")}</span>
            <span class="detail-pill--dark">${item.medias_count ?? 0} 资源</span>
          </div>
          <p class="detail-air">首播 ${formatDate(item.video_date_air || item.date_air)}</p>
          <p class="detail-description">${escapeHtml(description)}</p>
          <button class="btn btn--ghost btn--mini" type="button"><svg class="ico" aria-hidden="true"><use href="#i-list-check"/></svg> 添加到片单</button>
        </div>
      </div>
    </section>
  `;
}

function renderSeasonPanel(item, state = {}) {
  if (item.video_type !== "tv") return "";
  if (state.loading) {
    return `<section class="detail-card"><h2>季集列表</h2><div class="detail-empty">正在加载季集...</div></section>`;
  }
  if (state.error) {
    return `<section class="detail-card"><h2>季集列表</h2><div class="detail-empty">加载失败：${escapeHtml(state.error)}</div></section>`;
  }
  const seasons = mediaState.detailSeasons;
  if (!seasons.length) {
    return `<section class="detail-card"><h2>季集列表</h2><div class="detail-empty">暂无季集</div></section>`;
  }
  return `
    <section class="detail-card">
      <h2>季集列表</h2>
      <div class="season-chip-list">
        ${seasons.map((season, index) => {
          const key = getSeasonKey(season, index);
          const isExpanded = mediaState.detailExpandedSeasonKey === key;
          const hasMedia = seasonHasMedia(season, isExpanded);
          return `
          <div class="season-item">
            <button class="season-chip ${isExpanded ? "is-expanded" : ""}" data-season-key="${escapeHtml(key)}" type="button">
              <span>Season ${escapeHtml(getSeasonNumberLabel(season, index))}</span>
              <span>第 ${escapeHtml(getSeasonNumberLabel(season, index))} 季</span>
              <strong>共 ${escapeHtml(season.episodes_count ?? "-")} 集</strong>
              ${hasMedia ? '<em>有资源</em>' : '<em class="season-chip__no-media">无资源</em>'}
              <small>${isExpanded ? "收起" : "展开"}</small>
            </button>
            ${isExpanded ? renderExpandedSeasonPanel(season, index) : ""}
          </div>
        `;
        }).join("")}
      </div>
    </section>
  `;
}

function renderMovieResourcePanel(item) {
  if (item.video_type !== "movie") return "";
  if (mediaState.detailMovieLoading) {
    return `<section class="detail-card"><h2>资源信息</h2><div class="detail-empty">正在加载资源...</div></section>`;
  }
  if (mediaState.detailMovieError) {
    return `<section class="detail-card"><h2>资源信息</h2><div class="detail-empty">加载失败：${escapeHtml(mediaState.detailMovieError)}</div></section>`;
  }

  const itemId = getMovieItemId(item);
  const resources = mediaState.detailMovieResources;

  return `
    <section class="detail-card">
      <h2>资源信息</h2>
      <div class="season-expanded movie-resource-panel">
        <div class="season-summary">
          <span>编号 <b>vl-${escapeHtml(itemId || "-")}</b></span>
          <span>资源 <b>${resources.length || Number(item.medias_count || 0)}</b></span>
          <span>字幕 <b>${Number(item.subtitles_count || 0)}</b></span>
        </div>
        <div class="movie-resource-actions">
          <button class="episode-upload-chip ${resources.length ? "has-media" : ""}" data-movie-upload-kind="video" type="button">${resources.length || Number(item.medias_count || 0)} 资源</button>
          <button class="episode-upload-chip" data-movie-upload-kind="subtitle" type="button">${Number(item.subtitles_count || 0)} 字幕</button>
        </div>
        ${resources.length ? renderMovieResourceList(resources) : '<div class="detail-empty movie-resource-empty">暂无资源明细，可直接上传新资源</div>'}
      </div>
    </section>
  `;
}

function renderMovieResourceList(resources) {
  return `
    <div class="season-episode-list">
      ${resources.map((resource, index) => `
        <div class="season-episode-row movie-resource-row">
          <span class="season-episode-row__index">${escapeHtml(index + 1)}</span>
          <span class="season-episode-row__body">
            <strong>${escapeHtml(getResourceTitle(resource, index))}</strong>
            <small>${escapeHtml(getResourceMetaText(resource))}</small>
          </span>
          <span class="season-episode-row__counts">
            <em class="has-media">${escapeHtml(getResourceStatusText(resource))}</em>
          </span>
        </div>
      `).join("")}
    </div>
  `;
}

function getSeasonKey(season, index) {
  return String(season.season_id ?? season.season_number ?? index);
}

function getSeasonNumberLabel(season, index) {
  return season.season_number ?? index + 1;
}

function seasonHasMedia(season, isExpanded) {
  return Boolean(season.has_media)
    || Number(season.medias_count ?? season.media_count ?? season.resources_count ?? 0) > 0
    || (isExpanded && mediaState.detailSeasonResources.length > 0);
}

function episodeBelongsToSeason(episode, season) {
  if (!episode || !season) return false;
  if (episode.season_id != null && season.season_id != null) {
    return String(episode.season_id) === String(season.season_id);
  }
  return Number(episode.season_number) === Number(season.season_number);
}

function resourceBelongsToSeason(resource, season) {
  if (!resource || !season) return false;
  const resourceSeasonId = resource.season_id ?? resource.video_season_id;
  if (hasValue(resourceSeasonId) && hasValue(season.season_id)) {
    return String(resourceSeasonId) === String(season.season_id);
  }
  const resourceSeasonNumber = resource.season_number ?? resource.video_season_number;
  if (hasValue(resourceSeasonNumber) && hasValue(season.season_number)) {
    return Number(resourceSeasonNumber) === Number(season.season_number);
  }
  return true;
}

function resourceBelongsToEpisode(resource, episode) {
  if (!resource || !episode) return false;
  const resourceEpisodeId = getResourceEpisodeId(resource);
  const episodeId = episode.episode_id ?? parsePlainId(episode.item_id);
  if (hasValue(resourceEpisodeId) && hasValue(episodeId)) {
    return String(resourceEpisodeId) === String(episodeId);
  }
  const resourceEpisodeNumber = getResourceEpisodeNumber(resource);
  if (hasValue(resourceEpisodeNumber) && hasValue(episode.episode_number)) {
    return Number(resourceEpisodeNumber) === Number(episode.episode_number);
  }
  return false;
}

function resourceHasEpisodeRef(resource) {
  return hasValue(getResourceEpisodeId(resource)) || hasValue(getResourceEpisodeNumber(resource));
}

function resourceHasSeasonOrEpisodeRef(resource) {
  return resourceHasEpisodeRef(resource)
    || hasValue(resource?.season_id)
    || hasValue(resource?.video_season_id)
    || hasValue(resource?.season_number)
    || hasValue(resource?.video_season_number);
}

function hasValue(value) {
  return value !== null && value !== undefined && value !== "";
}

function tagResourceWithEpisode(resource, season, episode) {
  return {
    ...resource,
    __season_id: season?.season_id ?? episode?.season_id ?? null,
    __season_number: season?.season_number ?? episode?.season_number ?? null,
    __episode_id: episode?.episode_id ?? parsePlainId(episode?.item_id) ?? null,
    __episode_number: episode?.episode_number ?? null,
  };
}

function getResourceEpisodeId(resource) {
  return resource.episode_id ?? resource.video_episode_id ?? resource.__episode_id;
}

function getResourceEpisodeNumber(resource) {
  return resource.episode_number ?? resource.video_episode_number ?? resource.__episode_number;
}

function getResourceSize(resource) {
  return Number(resource.media_file_size ?? resource.file_size ?? resource.size ?? 0);
}

function getResourceUploadTime(resource) {
  return resource.created_at || resource.uploaded_at || resource.updated_at || resource.media_created_at || "";
}

function getResourceDuration(resource) {
  return Number(resource.media_file_second ?? resource.file_second ?? resource.duration ?? resource.runtime ?? 0);
}

function getResourceTitle(resource, index = 0) {
  return resource.media_name
    || resource.media_title
    || resource.file_name
    || resource.filename
    || resource.title
    || `资源 ${index + 1}`;
}

function getResourceQuality(resource) {
  return resource.quality
    || resource.resolution
    || resource.media_quality
    || resource.media_resolution
    || resource.video_quality
    || "";
}

function getResourceMetaText(resource) {
  const size = getResourceSize(resource);
  const duration = getResourceDuration(resource);
  const parts = [
    size ? `视频体积 ${formatBytes(size)}` : "视频体积 -",
    `上传时间 ${formatDate(getResourceUploadTime(resource))}`,
    duration ? `时长 ${formatDuration(duration)}` : "",
    getResourceQuality(resource),
    resource.source || resource.media_source || resource.type || resource.media_type || "",
    resource.codec || resource.video_codec || "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "-";
}

function getResourceStatusText(resource) {
  const status = resource.media_status || resource.status || "";
  return status === "complete" ? "可用" : (status || "资源");
}

function getMovieItemId(item) {
  return parsePlainId(item?.item_id) || parsePlainId(item?.video_id);
}

function summarizeEpisodeResources(episode) {
  const resources = mediaState.detailSeasonResources.filter((resource) => resourceBelongsToEpisode(resource, episode));
  const totalSize = resources.reduce((sum, resource) => sum + getResourceSize(resource), 0);
  const latestUpload = resources.reduce((latest, resource) => {
    const current = getResourceUploadTime(resource);
    const currentTime = Date.parse(current);
    const latestTime = Date.parse(latest || "");
    return Number.isFinite(currentTime) && (!Number.isFinite(latestTime) || currentTime > latestTime)
      ? current
      : latest;
  }, "");
  return { count: resources.length, totalSize, latestUpload };
}

function renderExpandedSeasonPanel(season, index) {
  const label = getSeasonNumberLabel(season, index);
  if (mediaState.detailSeasonLoading) {
    return `<div class="season-expanded"><div class="detail-empty">正在加载第 ${escapeHtml(label)} 季...</div></div>`;
  }
  if (mediaState.detailSeasonError) {
    return `<div class="season-expanded"><div class="detail-empty">加载失败：${escapeHtml(mediaState.detailSeasonError)}</div></div>`;
  }
  const episodes = mediaState.detailSeasonEpisodes;
  if (!episodes.length) {
    return `<div class="season-expanded"><div class="detail-empty">这一季暂时没有集数数据</div></div>`;
  }
  const resourceEpisodeCount = episodes.filter((episode) => Number(episode.medias_count || 0) > 0).length;
  const resourceTotal = episodes.reduce((sum, episode) => sum + Number(episode.medias_count || 0), 0);
  const subtitleTotal = episodes.reduce((sum, episode) => sum + Number(episode.subtitles_count || 0), 0);
  return `
    <div class="season-expanded">
      <div class="season-summary">
        <span>当前季 <b>${episodes.length}</b> 集</span>
        <span><b>${resourceEpisodeCount}</b> 集有资源</span>
        <span>资源 <b>${resourceTotal}</b></span>
        <span>字幕 <b>${subtitleTotal}</b></span>
      </div>
      <div class="season-episode-list">
        ${episodes.map(renderSeasonEpisodeRow).join("")}
      </div>
    </div>
  `;
}

function renderSeasonEpisodeRow(episode) {
  const itemId = parsePlainId(episode.item_id) || parsePlainId(episode.episode_id);
  const mediaSummary = summarizeEpisodeResources(episode);
  const resourceCount = Math.max(Number(episode.medias_count || 0), mediaSummary.count);
  const subtitleCount = Number(episode.subtitles_count || 0);
  const videoSize = mediaSummary.totalSize ? formatBytes(mediaSummary.totalSize) : "-";
  const uploadTime = formatDate(mediaSummary.latestUpload);
  return `
    <div class="season-episode-row">
      <span class="season-episode-row__index">E${escapeHtml(episode.episode_number ?? "-")}</span>
      <span class="season-episode-row__body">
        <strong>${escapeHtml(episode.episode_title || "第 " + (episode.episode_number || "-") + " 集")}</strong>
        <small>ve-${escapeHtml(itemId || "-")} · ${formatDate(episode.date_air)} · ${formatDuration(episode.runtime ? Number(episode.runtime) * 60 : 0)} · 视频体积 ${escapeHtml(videoSize)} · 上传时间 ${escapeHtml(uploadTime)}</small>
      </span>
      <span class="season-episode-row__counts">
        <button class="episode-upload-chip ${resourceCount ? "has-media" : ""}" data-episode-upload-kind="video" data-episode-id="${escapeHtml(itemId || "")}" type="button">${resourceCount} 资源</button>
        <button class="episode-upload-chip" data-episode-upload-kind="subtitle" data-episode-id="${escapeHtml(itemId || "")}" type="button">${subtitleCount} 字幕</button>
      </span>
    </div>
  `;
}

$("btn-media-back").addEventListener("click", showMediaListView);
$("media-detail-page").addEventListener("click", (e) => {
  const movieUploadButton = e.target.closest("[data-movie-upload-kind]");
  if (movieUploadButton) {
    openMovieDetailUploadModal(movieUploadButton.dataset.movieUploadKind);
    return;
  }
  const uploadButton = e.target.closest("[data-episode-upload-kind]");
  if (uploadButton) {
    openDetailUploadModal(uploadButton.dataset.episodeId, uploadButton.dataset.episodeUploadKind);
    return;
  }
  const seasonButton = e.target.closest("[data-season-key]");
  if (seasonButton && mediaState.selected) {
    toggleMediaSeason(seasonButton.dataset.seasonKey);
  }
});

function getExpandedSeason() {
  return mediaState.detailSeasons.find((entry, index) => getSeasonKey(entry, index) === mediaState.detailExpandedSeasonKey) || null;
}

function getExpandedEpisodeByItemId(itemId) {
  return mediaState.detailSeasonEpisodes.find((episode) => {
    const id = parsePlainId(episode.item_id) || parsePlainId(episode.episode_id);
    return String(id || "") === String(itemId || "");
  }) || null;
}

function openDetailUploadModal(episodeItemId, kind) {
  const episode = getExpandedEpisodeByItemId(episodeItemId);
  if (!episode || !episodeItemId) {
    toast("缺少当前集 ID，无法上传");
    return;
  }
  const uploadKind = kind === "subtitle" ? "subtitle" : "video";
  openBoundDetailUpload({
    kind: uploadKind,
    context: "episode",
    itemType: "ve",
    itemId: Number(episodeItemId),
    label: `${mediaState.selected?.video_title || "当前影片"} · S${episode.season_number ?? "-"}E${episode.episode_number ?? "-"} · ve-${episodeItemId}`,
    episode,
  });
}

function openMovieDetailUploadModal(kind) {
  const item = mediaState.selected;
  const itemId = getMovieItemId(item);
  if (!item || !itemId) {
    toast("缺少当前电影 ID，无法上传");
    return;
  }
  const uploadKind = kind === "subtitle" ? "subtitle" : "video";
  openBoundDetailUpload({
    kind: uploadKind,
    context: "movie",
    itemType: "vl",
    itemId,
    label: `${item.video_title || "当前电影"} · vl-${itemId}`,
  });
}

function openBoundDetailUpload({ kind, context, itemType, itemId, label, episode = null }) {
  detailUploadState = {
    kind,
    context,
    episode,
    itemType,
    itemId,
    file: null,
    uploading: false,
  };
  $("detail-upload-title").textContent = kind === "subtitle" ? "上传字幕" : "上传资源";
  $("detail-upload-target").textContent = label;
  $("detail-upload-kind-label").textContent = kind === "subtitle" ? "选择字幕文件" : "选择视频文件";
  $("detail-upload-file-info").textContent = "未选择文件";
  $("detail-upload-file").value = "";
  $("detail-upload-file").accept = kind === "subtitle" ? ".srt,.ass,.ssa,.vtt,.sub" : "video/*,.mp4,.mkv,.mov,.avi,.webm,.m4v,.ts";
  $("detail-upload-storage").value = $("bulk-storage")?.value || "auto";
  setDetailUploadProgress(0, false);
  setDetailUploadError("");
  $("btn-detail-upload-submit").disabled = true;
  $("detail-upload-modal").classList.remove("hidden");
  $("detail-upload-modal").setAttribute("aria-hidden", "false");
}

function closeDetailUploadModal() {
  if (detailUploadState?.uploading) return;
  detailUploadState = null;
  $("detail-upload-modal").classList.add("hidden");
  $("detail-upload-modal").setAttribute("aria-hidden", "true");
}

function setDetailUploadProgress(progress, visible = true) {
  $("detail-upload-progress").classList.toggle("hidden", !visible);
  $("detail-upload-progress-bar").style.width = `${Math.max(0, Math.min(100, progress))}%`;
  $("detail-upload-progress-text").textContent = `${Math.round(progress)}%`;
}

function setDetailUploadError(message) {
  $("detail-upload-error").textContent = message || "";
  $("detail-upload-error").classList.toggle("hidden", !message);
}

function handleDetailUploadFile(file) {
  if (!detailUploadState || !file) return;
  const actualKind = getUploadKind(file);
  if (actualKind !== detailUploadState.kind) {
    toast(detailUploadState.kind === "subtitle" ? "请选择字幕文件" : "请选择视频文件");
    $("detail-upload-file").value = "";
    detailUploadState.file = null;
    $("btn-detail-upload-submit").disabled = true;
    $("detail-upload-file-info").textContent = "未选择文件";
    return;
  }
  detailUploadState.file = file;
  $("detail-upload-file-info").textContent = `${file.name} · ${formatBytes(file.size)}`;
  $("btn-detail-upload-submit").disabled = false;
  setDetailUploadError("");
}

async function submitDetailUpload() {
  if (!detailUploadState?.file || detailUploadState.uploading) return;
  detailUploadState.uploading = true;
  $("btn-detail-upload-submit").disabled = true;
  $("btn-detail-upload-cancel").disabled = true;
  $("btn-detail-upload-close").disabled = true;
  setDetailUploadProgress(0, true);
  setDetailUploadError("");
  try {
    await uploadBoundFile({
      file: detailUploadState.file,
      kind: detailUploadState.kind,
      storage: $("detail-upload-storage").value,
      itemType: detailUploadState.itemType,
      itemId: detailUploadState.itemId,
      onProgress: (progress) => setDetailUploadProgress(progress, true),
    });
    toast("上传完成");
    const expandedKey = mediaState.detailExpandedSeasonKey;
    const uploadedContext = detailUploadState.context;
    detailUploadState = null;
    $("detail-upload-modal").classList.add("hidden");
    $("detail-upload-modal").setAttribute("aria-hidden", "true");
    if (uploadedContext === "movie") {
      await reloadMovieResources();
    } else if (expandedKey) {
      await toggleMediaSeason(expandedKey, { forceReload: true });
    }
  } catch (e) {
    setDetailUploadError(e.message);
  } finally {
    if (detailUploadState) {
      detailUploadState.uploading = false;
      $("btn-detail-upload-submit").disabled = !detailUploadState.file;
    }
    $("btn-detail-upload-cancel").disabled = false;
    $("btn-detail-upload-close").disabled = false;
  }
}

async function reloadMovieResources() {
  if (!mediaState.selected || mediaState.selected.video_type !== "movie") return;
  const videoId = getVideoId(mediaState.selected);
  if (!videoId) return;
  mediaState.detailMovieLoading = true;
  mediaState.detailMovieError = "";
  renderMediaDetailPage(mediaState.selected);
  try {
    mediaState.detailMovieResources = await fetchMovieResources(videoId);
  } catch (e) {
    mediaState.detailMovieError = e.message;
  } finally {
    mediaState.detailMovieLoading = false;
    renderMediaDetailPage(mediaState.selected);
  }
}

async function toggleMediaSeason(seasonKey, { forceReload = false } = {}) {
  if (!mediaState.selected) return;
  if (!forceReload && mediaState.detailExpandedSeasonKey === seasonKey && !mediaState.detailSeasonLoading) {
    mediaState.detailExpandedSeasonKey = "";
    mediaState.detailSeasonEpisodes = [];
    mediaState.detailSeasonResources = [];
    mediaState.detailSeasonError = "";
    renderMediaDetailPage(mediaState.selected);
    return;
  }

  const seasons = mediaState.detailSeasons;
  const season = seasons.find((entry, index) => getSeasonKey(entry, index) === seasonKey);
  if (!season) return;
  const videoId = getVideoId(mediaState.selected);
  if (!videoId) return;

  mediaState.detailExpandedSeasonKey = seasonKey;
  mediaState.detailSeasonEpisodes = [];
  mediaState.detailSeasonResources = [];
  mediaState.detailSeasonError = "";
  mediaState.detailSeasonLoading = true;
  renderMediaDetailPage(mediaState.selected);

  try {
    const allEpisodes = await fetchEpisodes(videoId);
    if (mediaState.detailExpandedSeasonKey !== seasonKey) return;
    const episodes = allEpisodes
      .filter((episode) => episodeBelongsToSeason(episode, season))
      .sort((a, b) => Number(a.episode_number || 0) - Number(b.episode_number || 0));
    const resources = await fetchSeasonResources(videoId, season, episodes);
    if (mediaState.detailExpandedSeasonKey !== seasonKey) return;
    mediaState.detailSeasonEpisodes = episodes;
    mediaState.detailSeasonResources = resources;
  } catch (e) {
    if (mediaState.detailExpandedSeasonKey === seasonKey) {
      mediaState.detailSeasonError = e.message;
    }
  } finally {
    if (mediaState.detailExpandedSeasonKey === seasonKey) {
      mediaState.detailSeasonLoading = false;
      renderMediaDetailPage(mediaState.selected);
    }
  }
}

$("btn-media-search").addEventListener("click", () => {
  mediaState.page = 1;
  loadMedia();
});
$("media-query").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    mediaState.page = 1;
    loadMedia();
  }
});
$("btn-media-refresh").addEventListener("click", () => loadMedia());
$("media-type").addEventListener("change", () => { mediaState.page = 1; loadMedia(); });
$("btn-media-prev").addEventListener("click", () => {
  if (mediaState.page > 1) {
    mediaState.page--;
    loadMedia();
  }
});
$("btn-media-next").addEventListener("click", () => {
  if (mediaState.page < getMediaTotalPages()) {
    mediaState.page++;
    loadMedia();
  }
});

// ---------- 片单 ----------
const watchState = {
  page: 1,
  pageSize: 20,
  total: 0,
  items: [],
  filter: "all",
  loaded: false,
  loading: false,
  selected: null,
  detailVideos: [],
  detailLoading: false,
  detailError: "",
};

function showWatchListView() {
  $("watch-list-view").classList.remove("hidden");
  $("watch-detail-view").classList.add("hidden");
}

function showWatchDetailView() {
  $("watch-list-view").classList.add("hidden");
  $("watch-detail-view").classList.remove("hidden");
}

function getWatchTotalPages() {
  return Math.max(1, Math.ceil((Number(watchState.total) || 0) / watchState.pageSize));
}

function buildWatchParams() {
  const params = new URLSearchParams({
    page: String(watchState.page),
    page_size: String(watchState.pageSize),
    type: "video",
  });
  const query = $("watch-query").value.trim();
  if (query) params.set("name", query);
  if (watchState.filter === "mine") params.set("is_self", "1");
  if (watchState.filter === "subscribed") params.set("is_subscribe", "1");
  return params;
}

function normalizeWatchPayload(data) {
  const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  return {
    items,
    total: Number(data?.total ?? items.length),
    page: Number(data?.page ?? watchState.page),
    pageSize: Number(data?.page_size ?? watchState.pageSize),
  };
}

async function loadWatchList() {
  watchState.loading = true;
  renderWatchLoading();
  try {
    const { ok, status, data } = await emosApi("/api/watch?" + buildWatchParams().toString());
    if (!ok) throw new Error(data?.message || data?.error || "HTTP " + status);
    const payload = normalizeWatchPayload(data);
    watchState.items = payload.items;
    watchState.total = payload.total;
    watchState.page = payload.page || watchState.page;
    watchState.pageSize = payload.pageSize || watchState.pageSize;
    watchState.loaded = true;
    renderWatchList();
  } catch (e) {
    watchState.items = [];
    $("watch-grid").innerHTML = "";
    $("watch-empty").textContent = "加载失败：" + e.message;
    $("watch-empty").classList.remove("hidden");
    renderWatchPager();
  } finally {
    watchState.loading = false;
    renderWatchPager();
  }
}

function renderWatchLoading() {
  $("watch-empty").classList.add("hidden");
  $("watch-grid").innerHTML = Array.from({ length: 8 }, (_, index) => `
    <article class="watch-card watch-card--loading" style="--accent:${getWatchAccent(index)}">
      <div class="watch-card__cover"></div>
      <div class="watch-card__body"><span></span><p></p><p></p></div>
    </article>
  `).join("");
  renderWatchPager();
}

function renderWatchList() {
  const grid = $("watch-grid");
  $("watch-empty").classList.toggle("hidden", watchState.items.length > 0);
  $("watch-empty").textContent = "没有找到片单";
  grid.innerHTML = watchState.items.map(renderWatchCard).join("");
  renderWatchPager();
}

function renderWatchCard(item, index) {
  const tags = normalizeTags(item.tags).slice(0, 3);
  const extraTags = Math.max(0, normalizeTags(item.tags).length - tags.length);
  const author = item.author?.username || item.maintainers?.[0]?.username || item.user_username || "官方";
  const image = getWatchPoster(item);
  const accent = getWatchAccent(index ?? watchState.items.indexOf(item));
  return `
    <article class="watch-card" data-watch-id="${escapeHtml(getWatchId(item))}" style="--accent:${accent}">
      <button class="watch-card__main" data-watch-open="${escapeHtml(getWatchId(item))}" type="button">
        <div class="watch-card__cover">
${image ? `<img src="${escapeHtml(image)}" alt="" width="320" height="205" loading="lazy" decoding="async">` : renderWatchCoverFallback(item)}
          <div class="watch-card__stats">
            <span><svg class="ico" aria-hidden="true"><use href="#i-film"/></svg>${escapeHtml(item.video_count ?? 0)}</span>
            <span><svg class="ico" aria-hidden="true"><use href="#i-user-group"/></svg>${escapeHtml(item.subscribe_count ?? 0)}</span>
          </div>
        </div>
        <div class="watch-card__body">
          <div class="watch-card__title-row">
            <strong>${escapeHtml(item.name || "未命名片单")}</strong>
            <span><svg class="ico" aria-hidden="true"><use href="#i-carrot"/></svg>${escapeHtml(item.carrot ?? item.point ?? 0)}</span>
          </div>
          <div class="watch-tags">
            ${tags.map((tag) => `<em>${escapeHtml(tag)}</em>`).join("")}
            ${extraTags ? `<em>+${extraTags}</em>` : ""}
          </div>
          <div class="watch-card__foot">
            <span class="watch-author"><svg class="ico" aria-hidden="true"><use href="#i-user"/></svg>${escapeHtml(author)} <small>${escapeHtml(formatDate(item.updated_at))}</small></span>
          </div>
        </div>
      </button>
      <button class="watch-subscribe ${item.is_subscribe ? "is-on" : ""}" data-watch-subscribe="${escapeHtml(getWatchId(item))}" type="button" title="${item.is_subscribe ? "取消订阅" : "订阅"}" aria-label="${item.is_subscribe ? "取消订阅" : "订阅"}">
        <svg class="ico" aria-hidden="true"><use href="#i-${item.is_subscribe ? "check" : "plus"}"/></svg>
      </button>
    </article>
  `;
}

function renderWatchCoverFallback(item) {
  const name = item.name || "片单";
  const words = String(name).slice(0, 6);
  return `
    <div class="watch-cover-fallback">
      <b>${escapeHtml(words)}</b>
      <small>${escapeHtml(item.description || "WATCH")}</small>
    </div>
  `;
}

function renderWatchPager() {
  const totalPages = getWatchTotalPages();
  $("watch-page-label").textContent = `${watchState.page} / ${totalPages}`;
  $("btn-watch-prev").disabled = watchState.loading || watchState.page <= 1;
  $("btn-watch-next").disabled = watchState.loading || watchState.page >= totalPages;
}

function getWatchId(item) {
  return item?.id ?? item?.watch_id ?? item?.subscribe_id ?? "";
}

function getWatchPoster(item) {
  return item.image_poster_url || item.image_background_url || item.poster_url || "";
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) return tags.filter(Boolean).map(String);
  if (typeof tags === "string") return tags.split(/[，,]/).map((tag) => tag.trim()).filter(Boolean);
  return [];
}

function getWatchAccent(index = 0) {
  const colors = ["#16806c", "#877d67", "#6d4fa0", "#c06c91", "#ad4638", "#8b742d", "#3f6f3b", "#8f1732", "#275a83", "#344c7a"];
  return colors[Math.abs(Number(index) || 0) % colors.length];
}

async function toggleWatchSubscribe(watchId) {
  const item = watchState.items.find((entry) => String(getWatchId(entry)) === String(watchId));
  if (!watchId || !item) return;
  const wasSubscribed = Boolean(item.is_subscribe);
  item.is_subscribe = !wasSubscribed;
  item.subscribe_count = Math.max(0, Number(item.subscribe_count || 0) + (item.is_subscribe ? 1 : -1));
  renderWatchList();
  try {
    const { ok, status, data } = await emosApi(`/api/watch/${encodeURIComponent(watchId)}/subscribe`, { method: "PUT" });
    if (!ok) throw new Error(data?.message || data?.error || "HTTP " + status);
    item.is_subscribe = Boolean(data?.is_subscribe ?? item.is_subscribe);
    toast(item.is_subscribe ? "已订阅片单" : "已取消订阅");
    renderWatchList();
  } catch (e) {
    item.is_subscribe = wasSubscribed;
    item.subscribe_count = Math.max(0, Number(item.subscribe_count || 0) + (wasSubscribed ? 1 : -1));
    renderWatchList();
    toast("操作失败：" + e.message);
  }
}

async function openWatchDetail(watchId) {
  const item = watchState.items.find((entry) => String(getWatchId(entry)) === String(watchId));
  if (!item) return;
  watchState.selected = item;
  watchState.detailVideos = [];
  watchState.detailError = "";
  watchState.detailLoading = true;
  showWatchDetailView();
  renderWatchDetail();
  try {
    const { ok, status, data } = await emosApi(`/api/watch/${encodeURIComponent(watchId)}/video?video_title=`);
    if (!ok) throw new Error(data?.message || data?.error || "HTTP " + status);
    watchState.detailVideos = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  } catch (e) {
    watchState.detailError = e.message;
  } finally {
    watchState.detailLoading = false;
    renderWatchDetail();
  }
}

function renderWatchDetail() {
  const item = watchState.selected;
  if (!item) return;
  const image = getWatchPoster(item);
  $("watch-detail").innerHTML = `
    <section class="watch-detail-hero" style="--accent:${getWatchAccent(watchState.items.indexOf(item))}">
      <div class="watch-detail-cover">
        ${image ? `<img src="${escapeHtml(image)}" alt="" width="360" height="240" loading="lazy" decoding="async">` : renderWatchCoverFallback(item)}
      </div>
      <div class="watch-detail-meta">
        <h1>${escapeHtml(item.name || "未命名片单")}</h1>
        <p>${escapeHtml(item.description || "暂无简介")}</p>
        <div class="watch-detail-pills">
          <span>${escapeHtml(item.video_count ?? 0)} 视频</span>
          <span>${escapeHtml(item.subscribe_count ?? 0)} 订阅</span>
          <span>${item.is_public ? "公开" : "私有"}</span>
          <span>${item.is_edit_video ? "可编辑" : "只读"}</span>
        </div>
      </div>
    </section>
    <section class="detail-card watch-video-panel">
      <h2>片单视频</h2>
      ${renderWatchVideoList()}
    </section>
  `;
}

function renderWatchVideoList() {
  if (watchState.detailLoading) return `<div class="detail-empty">正在加载视频...</div>`;
  if (watchState.detailError) return `<div class="detail-empty">加载失败：${escapeHtml(watchState.detailError)}</div>`;
  if (!watchState.detailVideos.length) return `<div class="detail-empty">这个片单暂时没有视频</div>`;
  return `
    <div class="watch-video-list">
      ${watchState.detailVideos.map((video) => {
        const poster = getVideoPoster(video);
        return `
<article class="watch-video-row">
${poster ? `<img src="${escapeHtml(poster)}" alt="" width="48" height="70" loading="lazy" decoding="async">` : '<span class="media-poster-fallback"><svg class="ico" aria-hidden="true"><use href="#i-film"/></svg></span>'}
            <div>
              <strong>${escapeHtml(video.video_title || "未命名")}</strong>
              <small>${mediaTypeText(video.video_type)} · TMDB ${escapeHtml(video.tmdb_id || "-")} · ${formatDate(video.video_date_air || video.date_air)}</small>
            </div>
          </article>
        `;
      }).join("")}
    </div>
  `;
}

function openWatchForm() {
  $("watch-form-name").value = "";
  $("watch-form-point").value = "0";
  $("watch-form-description").value = "";
  $("watch-form-tags").value = "";
  $("watch-form-image").value = "";
  $("watch-form-public").checked = true;
  $("watch-form-show-empty").checked = true;
  setWatchFormError("");
  $("watch-form-modal").classList.remove("hidden");
  $("watch-form-modal").setAttribute("aria-hidden", "false");
  $("watch-form-name").focus();
}

function closeWatchForm() {
  $("watch-form-modal").classList.add("hidden");
  $("watch-form-modal").setAttribute("aria-hidden", "true");
}

function setWatchFormError(message) {
  $("watch-form-error").textContent = message || "";
  $("watch-form-error").classList.toggle("hidden", !message);
}

async function submitWatchForm() {
  const name = $("watch-form-name").value.trim();
  if (!name) {
    setWatchFormError("请输入片单名称");
    return;
  }
  const body = {
    id: null,
    type: "video",
    name,
    description: $("watch-form-description").value.trim(),
    is_public: $("watch-form-public").checked,
    point: Math.max(0, Math.min(50000, Number($("watch-form-point").value) || 0)),
    tags: normalizeTags($("watch-form-tags").value),
    is_show_empty: $("watch-form-show-empty").checked,
  };
  const imageUrl = $("watch-form-image").value.trim();
  if (imageUrl) body.image_poster_url = imageUrl;

  $("btn-watch-form-submit").disabled = true;
  setWatchFormError("");
  try {
    const { ok, status, data } = await emosApi("/api/watch", { method: "POST", body });
    if (!ok) throw new Error(data?.message || data?.error || "HTTP " + status);
    closeWatchForm();
    toast("片单已保存");
    watchState.page = 1;
    await loadWatchList();
  } catch (e) {
    setWatchFormError(e.message);
  } finally {
    $("btn-watch-form-submit").disabled = false;
  }
}

$("watch-grid").addEventListener("click", (e) => {
  const subscribe = e.target.closest("[data-watch-subscribe]");
  if (subscribe) {
    e.preventDefault();
    e.stopPropagation();
    toggleWatchSubscribe(subscribe.dataset.watchSubscribe);
    return;
  }
  const open = e.target.closest("[data-watch-open]");
  if (open) openWatchDetail(open.dataset.watchOpen);
});
$("btn-watch-back").addEventListener("click", showWatchListView);
$("btn-watch-create").addEventListener("click", openWatchForm);
$("btn-watch-mine").addEventListener("click", () => {
  watchState.filter = "mine";
  watchState.page = 1;
  updateWatchSegments();
  loadWatchList();
});
document.querySelectorAll("[data-watch-filter]").forEach((button) => {
  button.addEventListener("click", () => {
    watchState.filter = button.dataset.watchFilter;
    watchState.page = 1;
    updateWatchSegments();
    loadWatchList();
  });
});
function updateWatchSegments() {
  document.querySelectorAll("[data-watch-filter]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.watchFilter === watchState.filter);
  });
}
$("watch-query").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    watchState.page = 1;
    loadWatchList();
  }
});
$("watch-query").addEventListener("input", () => {
  clearTimeout(watchState.searchTimer);
  watchState.searchTimer = setTimeout(() => {
    watchState.page = 1;
    loadWatchList();
  }, 400);
});
$("btn-watch-prev").addEventListener("click", () => {
  if (watchState.page > 1) {
    watchState.page--;
    loadWatchList();
  }
});
$("btn-watch-next").addEventListener("click", () => {
  if (watchState.page < getWatchTotalPages()) {
    watchState.page++;
    loadWatchList();
  }
});
$("btn-watch-form-close").addEventListener("click", closeWatchForm);
$("btn-watch-form-cancel").addEventListener("click", closeWatchForm);
$("watch-form-modal").addEventListener("click", (e) => {
  if (e.target.id === "watch-form-modal") closeWatchForm();
});
$("btn-watch-form-submit").addEventListener("click", submitWatchForm);

// ---------- Telegram 设置 ----------
let telegramConfigLoading = false;

function setTelegramConfigError(message) {
  $("telegram-config-error").textContent = message || "";
  $("telegram-config-error").classList.toggle("hidden", !message);
}

function renderTelegramConfig(data = {}) {
  $("telegram-token-status").textContent = data.hasBotToken ? "已配置" : "未配置";
  $("telegram-polling-status").textContent = data.pollingRunning ? "运行中" : (data.pollingEnabled ? "待启动" : "未启用");
  $("telegram-allowed-user-ids").value = Array.isArray(data.allowedUserIds) ? data.allowedUserIds.join("\n") : "";
  $("telegram-polling-enabled").checked = Boolean(data.pollingEnabled);
  if (data.lastError) setTelegramConfigError(data.lastError);
}

async function loadTelegramConfig() {
  if (telegramConfigLoading) return;
  telegramConfigLoading = true;
  setTelegramConfigError("");
  try {
    const r = await fetch("/api/telegram/config");
    const data = await r.json();
if (!r.ok) throw new Error(data.error || "读取失败");
    renderTelegramConfig(data);
    telegramConfigLoaded = true;
  } catch (e) {
    setTelegramConfigError(e.message);
  } finally {
    telegramConfigLoading = false;
  }
}

function getTelegramConfigFormBody() {
  return {
    botToken: $("telegram-bot-token").value.trim(),
    allowedUserIds: $("telegram-allowed-user-ids").value,
    pollingEnabled: $("telegram-polling-enabled").checked,
  };
}

async function saveTelegramConfig() {
  setTelegramConfigError("");
  $("btn-telegram-save").disabled = true;
  try {
    const r = await fetch("/api/telegram/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(getTelegramConfigFormBody()),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "保存失败");
    $("telegram-bot-token").value = "";
    renderTelegramConfig(data);
    toast("Telegram 配置已保存");
  } catch (e) {
    setTelegramConfigError(e.message);
  } finally {
    $("btn-telegram-save").disabled = false;
  }
}

async function startTelegramPolling() {
  setTelegramConfigError("");
  $("btn-telegram-start").disabled = true;
  try {
    const r = await fetch("/api/telegram/polling/start", { method: "POST" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "启动失败");
    renderTelegramConfig(data);
    toast("Telegram Bot 已启动");
  } catch (e) {
    setTelegramConfigError(e.message);
  } finally {
    $("btn-telegram-start").disabled = false;
  }
}

async function stopTelegramPolling() {
  setTelegramConfigError("");
  $("btn-telegram-stop").disabled = true;
  try {
    const r = await fetch("/api/telegram/polling/stop", { method: "POST" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "停止失败");
    renderTelegramConfig(data);
    toast("Telegram Bot 已停止");
  } catch (e) {
    setTelegramConfigError(e.message);
  } finally {
    $("btn-telegram-stop").disabled = false;
  }
}

$("btn-telegram-back").addEventListener("click", () => showPage("page-dashboard"));
$("btn-telegram-refresh").addEventListener("click", loadTelegramConfig);
$("btn-telegram-save").addEventListener("click", saveTelegramConfig);
$("btn-telegram-start").addEventListener("click", startTelegramPolling);
$("btn-telegram-stop").addEventListener("click", stopTelegramPolling);

$("btn-pick-files").addEventListener("click", () => $("file-input").click());
$("btn-pick-folder").addEventListener("click", () => $("folder-input").click());
$("file-input").addEventListener("change", (e) => addFilesToQueue(e.target.files));
$("folder-input").addEventListener("change", (e) => addFilesToQueue(e.target.files));

const picker = $("file-picker");
picker.addEventListener("dragover", (e) => { e.preventDefault(); picker.classList.add("is-dragover"); });
picker.addEventListener("dragleave", () => picker.classList.remove("is-dragover"));
picker.addEventListener("drop", (e) => {
  e.preventDefault();
  picker.classList.remove("is-dragover");
  addFilesToQueue(e.dataTransfer.files);
});

// 服务端流水线开关：不再存 localStorage，值来自服务端配置（renderAria2Config 同步），
// 保存时随 aria2 配置一并提交（getAria2FormConfig）。
function initAutoPilot() {
  const box = $("auto-pilot");
  if (!box) return;
  box.checked = pipelineEnabled;
  box.addEventListener("change", () => {
    pipelineEnabled = box.checked;
  });
  // 首屏如果在上传页就直接开始轮询（后续切页由 showPage 接管）
  if (pageIdFromHash() === "page-upload") beginPipelinePolling();
}

// 流水线状态轮询：进上传页时启动，切页时清掉；切后台时降频。
let pipelinePollTimer = null;

function beginPipelinePolling() {
  clearInterval(pipelinePollTimer);
  const interval = document.hidden ? 5000 : 2000;
  pipelinePollTimer = setInterval(loadPipelineStatus, interval);
  loadPipelineStatus();
}

function stopPipelinePolling() {
  clearInterval(pipelinePollTimer);
  pipelinePollTimer = null;
}

document.addEventListener("visibilitychange", () => {
  if (pipelinePollTimer) beginPipelinePolling();
});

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

// 点「登录失效」恢复、点「需人工」进入流水线项的目标选择弹窗。
$("auto-pilot-stats")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-pipeline-resume]")) {
    fetch("/api/pipeline/resume", { method: "POST" })
      .then((r) => readJsonResponse(r, "恢复流水线失败"))
      .then(() => loadPipelineStatus())
      .catch((err) => setQuarkError(err.message));
    return;
  }
  if (e.target.closest("[data-pipeline-manual]")) {
    openPipelineManualModal();
  }
});

// 列出流水线里需要人工指定目标的项，用户选一个后复用目标选择弹窗。
function openPipelineManualModal() {
  const items = pipelineState.items.filter((item) => item.stage === "needs_manual");
  if (!items.length) return;
  if (items.length === 1) {
    openPipelineTargetModal(items[0]);
    return;
  }
  toast("有多项需要人工指定目标，已打开第一个；处理完会自动轮到下一个");
  openPipelineTargetModal(items[0]);
}

$("btn-reidentify").addEventListener("click", () => {
  uploadItems.filter((item) => item.status !== "uploading").forEach((item) => identifyQueueItem(item, { force: true }));
});
$("btn-upload-all").addEventListener("click", uploadReadyItems);
$("btn-clear-successful-uploads").addEventListener("click", clearSuccessfulUploads);
$("upload-queue-body").addEventListener("click", handleQueueAction);
$("btn-quark-save").addEventListener("click", saveQuarkConfig);
$("btn-aria2-test").addEventListener("click", testAria2Connection);
$("btn-quark-parse").addEventListener("click", parseQuarkShare);
$("btn-quark-start").addEventListener("click", startQuarkTask);
$("btn-quark-pause").addEventListener("click", pauseQuarkTask);
$("btn-quark-continue").addEventListener("click", restoreQuarkTask);
$("btn-quark-clear").addEventListener("click", clearQuarkTask);
$("btn-quark-refresh").addEventListener("click", loadQuarkTaskStatus);
$("btn-scan-downloads").addEventListener("click", () => scanDownloadDirectory({ reason: "manual" }));
$("btn-toggle-download-files").addEventListener("click", toggleDownloadFilePanel);
$("download-files-select-all").addEventListener("change", toggleAllDownloadFiles);
$("btn-batch-rename-downloads").addEventListener("click", openBatchRenameModal);
$("btn-add-selected-downloads").addEventListener("click", addSelectedDownloadFilesToQueue);
$("btn-batch-rename-apply").addEventListener("click", applyBatchRename);
$("btn-batch-rename-close").addEventListener("click", closeBatchRenameModal);
$("btn-batch-rename-cancel").addEventListener("click", closeBatchRenameModal);
$("batch-rename-modal").addEventListener("click", (e) => {
  if (e.target.id === "batch-rename-modal") closeBatchRenameModal();
});
$("download-file-list").addEventListener("click", handleDownloadFileListAction);
$("download-file-list").addEventListener("change", handleDownloadFileListAction);
$("quark-download-queue").addEventListener("click", handleDownloadQueueAction);
$("btn-target-modal-close").addEventListener("click", closeTargetModal);
$("btn-target-modal-cancel").addEventListener("click", closeTargetModal);
$("target-modal").addEventListener("click", (e) => {
  if (e.target.id === "target-modal") closeTargetModal();
});
$("btn-aria2-settings").addEventListener("click", openAria2Settings);
$("btn-aria2-settings-close").addEventListener("click", closeAria2Settings);
$("btn-aria2-settings-cancel").addEventListener("click", closeAria2Settings);
$("aria2-settings-modal").addEventListener("click", (e) => {
  if (e.target.id === "aria2-settings-modal") closeAria2Settings();
});
$("btn-detail-upload-close").addEventListener("click", closeDetailUploadModal);
$("btn-detail-upload-cancel").addEventListener("click", closeDetailUploadModal);
$("detail-upload-modal").addEventListener("click", (e) => {
  if (e.target.id === "detail-upload-modal") closeDetailUploadModal();
});
$("btn-detail-upload-pick").addEventListener("click", () => $("detail-upload-file").click());
$("detail-upload-picker").addEventListener("click", (e) => {
  if (e.target.closest("button") || e.target.id === "detail-upload-file") return;
  $("detail-upload-file").click();
});
$("detail-upload-file").addEventListener("change", (e) => handleDetailUploadFile(e.target.files?.[0]));
$("btn-detail-upload-submit").addEventListener("click", submitDetailUpload);
$("btn-direct-target").addEventListener("click", applyDirectTargetFromModal);
$("btn-modal-search").addEventListener("click", runModalSearch);
$("modal-search-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    runModalSearch();
  }
});

function getFileExt(name) {
  return (name.split(".").pop() || "").toLowerCase();
}

function getUploadKind(file) {
  const ext = getFileExt(file.name);
  if (SUBTITLE_EXTS.has(ext)) return "subtitle";
  if (VIDEO_EXTS.has(ext) || file.type.startsWith("video/")) return "video";
  return "";
}

function addFilesToQueue(fileList) {
  const files = Array.from(fileList || []);
  let accepted = 0;
  files.forEach((file) => {
    const kind = getUploadKind(file);
    if (!kind) return;
    const key = [file.webkitRelativePath || file.name, file.size, file.lastModified].join("|");
    const existing = uploadItems.find((item) => item.key === key);
    if (existing) {
      if (existing.needsFile) {
        existing.file = file;
        existing.needsFile = false;
        existing.progress = 0;
        existing.error = "";
        existing.status = existing.target ? "ready" : "queued";
        renderQueue();
        if (!existing.target) identifyQueueItem(existing);
      }
      return;
    }
      uploadItems.push({
        id: ++uploadItemSeq,
        createdAt: Date.now(),
      key,
      file,
      kind,
      parsed: null,
      target: null,
      progress: 0,
      status: "queued",
      error: "",
      searchResults: [],
    });
    accepted++;
  });
  $("file-input").value = "";
  $("folder-input").value = "";
  if (!accepted && files.length) toast("没有发现可上传的视频或字幕文件");
  renderQueue();
  uploadItems.filter((item) => item.status === "queued").forEach((item) => identifyQueueItem(item));
}

function managedVideoMime(name) {
  const ext = getFileExt(name);
  return { mp4: "video/mp4", mkv: "video/x-matroska", mov: "video/quicktime", avi: "video/x-msvideo", webm: "video/webm", m4v: "video/x-m4v", ts: "video/mp2t", m2ts: "video/mp2t", wmv: "video/x-ms-wmv", flv: "video/x-flv" }[ext] || "application/octet-stream";
}

function addManagedFilesToQueue(files) {
  const list = Array.isArray(files) ? files : [];
  let accepted = 0;
  for (const entry of list) {
    const relPath = normalizeManagedPath(entry.relativePath);
    if (removedManagedPaths.has(relPath)) continue;
    if (entry.incomplete) continue; // 未下载完成的文件不入上传队列
    const key = "managed|" + relPath;
    if (uploadItems.some((item) => item.key === key || normalizeManagedPath(item.managedPath) === relPath)) continue;
    const fileLike = { name: entry.name, size: Number(entry.size || 0), lastModified: Number(entry.lastModified || Date.now()), type: managedVideoMime(entry.name), webkitRelativePath: entry.relativePath };
    const item = { id: ++uploadItemSeq, createdAt: Date.now(), key, file: fileLike, kind: "video", parsed: null, target: null, progress: 0, status: "queued", error: entry.renameError || "", searchResults: [], managedPath: entry.relativePath, managedUploadJobId: "", renamed: Boolean(entry.renamed), originalName: entry.originalName || entry.name, localDeleted: false, needsFile: false };
    uploadItems.push(item);
    accepted++;
    identifyQueueItem(item);
  }
  renderQueue();
  return accepted;
}

function getManagedQueueItem(relativePath) {
  const normalized = String(relativePath || "").toLowerCase();
  return uploadItems.find((item) => item.managedPath && item.managedPath.toLowerCase() === normalized) || null;
}

function updateDownloadFileSelectionState() {
  const button = $("btn-add-selected-downloads");
  if (!button) return;
  const selectable = downloadFileState.files.filter((file) => !file.incomplete && !getManagedQueueItem(file.relativePath));
  const selected = selectable.filter((file) => downloadFileState.selected.has(file.relativePath));
  const available = selected.filter((file) => !getManagedQueueItem(file.relativePath) && !file.incomplete);
  button.disabled = !available.length;
  button.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-list-check"/></svg> 加入上传队列' + (available.length ? "（" + available.length + "）" : "");
  const selectAll = $("download-files-select-all");
  if (selectAll) {
    selectAll.disabled = !selectable.length;
    selectAll.checked = selectable.length > 0 && selected.length === selectable.length;
    selectAll.indeterminate = selected.length > 0 && selected.length < selectable.length;
  }
}

function toggleAllDownloadFiles(event) {
  const checked = event.target.checked;
  downloadFileState.files.forEach((file) => {
    if (file.incomplete || getManagedQueueItem(file.relativePath)) return;
    if (checked) downloadFileState.selected.add(file.relativePath);
    else downloadFileState.selected.delete(file.relativePath);
  });
  renderDownloadFileList();
}

function toggleDownloadFilePanel() {
  const list = $("download-file-list");
  const button = $("btn-toggle-download-files");
  if (!list || !button) return;
  const collapsed = list.classList.toggle("hidden");
  button.setAttribute("aria-expanded", collapsed ? "false" : "true");
  button.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-chevron-' + (collapsed ? "down" : "up") + '"/></svg> ' + (collapsed ? "展开" : "折叠");
}

function renderDownloadFileList() {
  const box = $("download-file-list");
  if (!box) return;
  const files = Array.isArray(downloadFileState.files) ? downloadFileState.files : [];
  if (!files.length) {
    box.innerHTML = '<div class="download-file-list__empty">点击“扫描视频文件”读取下载目录</div>';
    updateDownloadFileSelectionState();
    return;
  }
const rows = files.map((file) => {
    const queued = getManagedQueueItem(file.relativePath);
    const selected = downloadFileState.selected.has(file.relativePath);
    const status = file.incomplete ? "下载中" : (queued ? ({ queued: "已加入上传队列", identifying: "识别中", uploading: "上传中", success: "上传成功", failed: "上传失败" }[queued.status] || "已加入上传队列") : "未加入队列");
    const renameDetail = file.renameError ? '<small class="download-file-row__error">' + escapeHtml(file.renameError) + '</small>' : (file.originalName && file.originalName !== file.name ? '<small>原名：' + escapeHtml(file.originalName) + '</small>' : "");
    return [
      '<div class="download-file-row' + (file.incomplete ? " is-downloading" : (queued ? " is-queued" : "")) + '" data-download-file-path="' + escapeHtml(file.relativePath) + '">',
      '<label class="download-file-row__check"><input type="checkbox" data-download-file-action="select" value="' + escapeHtml(file.relativePath) + '"' + (selected ? " checked" : "") + (queued || file.incomplete ? " disabled" : "") + '></label>',
      '<div class="download-file-row__name"><strong title="' + escapeHtml(file.name) + '">' + escapeHtml(file.name) + '</strong><small title="' + escapeHtml(file.relativePath) + '">' + escapeHtml(file.relativePath) + '</small>' + renameDetail + '</div>',
      '<div class="download-file-row__meta"><span>' + escapeHtml(formatBytes(file.size || 0)) + '</span><span>' + escapeHtml(formatDate(file.lastModified)) + '</span></div>',
      '<span class="download-file-row__status ' + (file.incomplete ? "is-downloading" : (queued ? "is-queued" : "")) + '">' + escapeHtml(status) + '</span>',
      '<div class="download-file-row__actions"><button class="btn btn--mini" type="button" data-download-file-action="rename"' + (file.incomplete || (queued && queued.status === "uploading") ? " disabled" : "") + '><svg class="ico" aria-hidden="true"><use href="#i-pen"/></svg> 重命名</button><button class="btn btn--mini btn--danger" type="button" data-download-file-action="delete"' + (file.incomplete || (queued && ["queued", "uploading"].includes(queued.status)) ? " disabled" : "") + '><svg class="ico" aria-hidden="true"><use href="#i-trash-can"/></svg> 删除</button></div>',
      '</div>',
    ].join("");
  }).join("");
  box.innerHTML = rows;
  updateDownloadFileSelectionState();
}

async function renameDownloadFile(file) {
  if (!file?.relativePath) return;
  const nextName = window.prompt("请输入新的文件名（必须保留原视频扩展名）", file.name);
  if (nextName == null) return;
  const trimmed = nextName.trim();
  if (!trimmed || trimmed === file.name) return;
  try {
    const r = await fetch("/api/downloads/rename", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ relativePath: file.relativePath, newName: trimmed }) });
    const data = await readJsonResponse(r, "重命名文件失败");
    const nextFile = data.file;
    const oldPath = file.relativePath;
    const index = downloadFileState.files.findIndex((entry) => entry.relativePath === oldPath);
    if (index >= 0) downloadFileState.files[index] = nextFile;
    if (downloadFileState.selected.delete(oldPath)) downloadFileState.selected.add(nextFile.relativePath);
    const queued = getManagedQueueItem(oldPath);
    if (queued) {
      queued.managedPath = nextFile.relativePath;
      queued.file.name = nextFile.name;
      queued.file.webkitRelativePath = nextFile.relativePath;
      queued.originalName = nextFile.originalName || nextFile.name;
      queued.renamed = true;
      queued.key = "managed|" + nextFile.relativePath.toLowerCase();
    }
    renderDownloadFileList();
    renderQueue();
    toast("文件已重命名");
  } catch (e) {
    setQuarkError(e.message);
    toast("重命名失败：" + e.message);
  }
}

function handleDownloadFileListAction(event) {
  const input = event.target.closest('input[data-download-file-action="select"]');
  if (input) {
    if (input.checked) downloadFileState.selected.add(input.value);
    else downloadFileState.selected.delete(input.value);
    updateDownloadFileSelectionState();
    return;
  }
  const button = event.target.closest('[data-download-file-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.downloadFileAction;
  const row = button.closest("[data-download-file-path]");
  const file = downloadFileState.files.find((entry) => entry.relativePath === row?.dataset.downloadFilePath);
  if (!file) return;
  if (action === "delete") deleteDownloadFile(file);
  else if (action === "rename") renameDownloadFile(file);
}

async function deleteDownloadFile(file) {
  if (!file?.relativePath) return;
  const confirmed = window.confirm("确定删除本地视频文件？\n" + file.name);
  if (!confirmed) return;
  try {
    const r = await fetch("/api/downloads/file/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ relativePath: file.relativePath }) });
    const data = await readJsonResponse(r, "删除本地视频失败");
    downloadFileState.files = downloadFileState.files.filter((entry) => entry.relativePath !== file.relativePath);
    downloadFileState.selected.delete(file.relativePath);
    removedManagedPaths.add(normalizeManagedPath(file.relativePath));
    persistRemovedManagedPaths();
    const norm = normalizeManagedPath(file.relativePath);
    uploadItems = uploadItems.filter((entry) => !(entry.managedPath && normalizeManagedPath(entry.managedPath) === norm));
    renderDownloadFileList();
    renderQueue();
    toast("已删除：" + file.name);
  } catch (e) {
    setQuarkError(e.message);
    toast("删除失败：" + e.message);
  }
}

// ---------- 批量命名 ----------
function openBatchRenameModal() {
  const selected = downloadFileState.files.filter((file) => downloadFileState.selected.has(file.relativePath));
  $("batch-rename-count").textContent = selected.length
    ? "将作用于已勾选的 " + selected.length + " 个文件"
    : "未勾选文件，将作用于下载目录里全部 " + downloadFileState.files.length + " 个文件";
  $("batch-rename-title").value = "";
  $("batch-rename-season").value = "";
  $("batch-rename-modal").classList.remove("hidden");
  $("batch-rename-modal").setAttribute("aria-hidden", "false");
  $("batch-rename-title").focus();
}

function closeBatchRenameModal() {
  $("batch-rename-modal").classList.add("hidden");
  $("batch-rename-modal").setAttribute("aria-hidden", "true");
}

// 从文件名提取集数：优先 S..E.. / EP.. / E..，其次「第X集」，其次纯数字文件名。
function extractEpisodeFromFileName(name) {
  const raw = String(name || "");
  const ext = raw.replace(/\.[^.]+$/, "");
  let m = ext.match(/\bS\d{1,2}\s*E0*(\d{1,4})\b/i) || ext.match(/\b(?:EP|E)0*(\d{1,4})\b/i) || ext.match(/第\s*0*(\d{1,4})\s*[集话話]/);
  if (m) return Number(m[1]);
  m = ext.match(/^0*(\d{1,4})$/);
  if (m) return Number(m[1]);
  // 兜底：文件名里的第一段独立数字（如 "18 4KHQ..." 这种以集数开头的）
  m = ext.match(/(?:^|[^\d])(0*[1-9]\d{0,3})(?:\s|$)/);
  return m ? Number(m[1]) : null;
}

async function applyBatchRename() {
  const title = $("batch-rename-title").value.trim();
  if (!title) {
    toast("请填写剧集名称");
    $("batch-rename-title").focus();
    return;
  }
  const seasonInput = $("batch-rename-season").value.trim();
  let season = 1;
  if (seasonInput) {
    season = Number(seasonInput.replace(/[^\d]/g, ""));
    if (!Number.isFinite(season) || season <= 0) {
      toast("季数无效");
      return;
    }
  }
  const selected = downloadFileState.files.filter((file) => downloadFileState.selected.has(file.relativePath));
  const targets = selected.length ? selected : downloadFileState.files;
  const seasonText = String(season).padStart(2, "0");
  let renamedCount = 0;
  let skippedCount = 0;
  const button = $("btn-batch-rename-apply");
  button.disabled = true;
  try {
    for (const file of targets) {
      if (file.incomplete) { skippedCount++; continue; }
      const episode = extractEpisodeFromFileName(file.name);
      if (episode == null) { skippedCount++; continue; }
      const ext = file.name.replace(/^.*(\.[^.]+)$/, "$1");
      const newName = `${title}-s${seasonText}e${String(episode).padStart(2, "0")}${ext}`;
      if (newName === file.name) continue;
      try {
        const r = await fetch("/api/downloads/rename", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ relativePath: file.relativePath, newName }),
        });
        const data = await readJsonResponse(r, "重命名失败");
        const index = downloadFileState.files.findIndex((entry) => entry.relativePath === file.relativePath);
        if (index >= 0) downloadFileState.files[index] = data.file;
        renamedCount++;
      } catch (e) {
        skippedCount++;
      }
    }
    renderDownloadFileList();
    toast(renamedCount ? `已重命名 ${renamedCount} 个文件` + (skippedCount ? `，跳过 ${skippedCount} 个` : "") : "没有可重命名的文件");
  } finally {
    button.disabled = false;
  }
}

function addSelectedDownloadFilesToQueue() {
  const selected = downloadFileState.files.filter((file) => downloadFileState.selected.has(file.relativePath));
  for (const file of selected) {
    removedManagedPaths.delete(normalizeManagedPath(file.relativePath));
  }
  persistRemovedManagedPaths();
  const added = addManagedFilesToQueue(selected);
  downloadFileState.selected.clear();
  renderDownloadFileList();
  if (added) toast("已加入 " + added + " 个视频到上传队列");
  else toast("所选文件已在上传队列中");
}

async function scanDownloadDirectory({ silent = false, reason = "manual" } = {}) {
  const button = $("btn-scan-downloads");
  if (button) button.disabled = true;
  try {
    const r = await fetch("/api/downloads/scan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason, applyRename: $("download-scan-auto-rename").checked }) });
    const data = await readJsonResponse(r, "扫描下载目录失败");
    downloadFileState.files = Array.isArray(data.files) ? data.files : [];
    downloadFileState.selected.clear();
    renderDownloadFileList();
    const renamed = downloadFileState.files.filter((file) => file.renamed).length;
    $("download-scan-status").textContent = "发现 " + data.total + " 个视频" + (renamed ? "，本次重命名 " + renamed + " 个" : "") + "，勾选后可加入上传队列";
    if (!silent) toast(data.total ? "扫描到 " + data.total + " 个视频文件" : "下载目录中没有视频文件");
    return data;
  } catch (e) {
    setQuarkError(e.message);
    if (!silent) toast("扫描失败：" + e.message);
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

async function loadAria2Config() {
  try {
    const r = await fetch("/api/aria2/config");
    const data = await readJsonResponse(r, "读取 aria2 配置失败");
renderAria2Config(data);
    aria2ConfigLoaded = true;
    renderAria2Task(data.activeTask);
    if (data.activeTask && (data.activeTask.queue || []).some((item) => ["queued", "downloading"].includes(item.status))) {
      beginAria2TaskPolling();
    }
  } catch (e) {
    setQuarkError(e.message);
  }
}

function renderAria2Status(status) {
  const el = $("aria2-status");
  if (!el) return;
  if (status?.connected) {
    el.textContent = "aria2 " + (status.version ? status.version + " · " : "") + "已连接";
    el.className = "status-chip status-chip--ok";
    el.title = "活动 " + (status.active || 0) + "，等待 " + (status.waiting || 0);
    return;
  }
  el.textContent = "aria2 未连接";
  el.className = "status-chip status-chip--muted";
  el.title = status?.error || "请检查 RPC 地址、密钥或 aria2c 路径";
}

function renderAria2Config(data) {
  $("quark-download-dir").value = data.downloadDir || "data/aria2-downloads";
  $("aria2-rpc-url").value = data.aria2RpcUrl || "http://127.0.0.1:6800/jsonrpc";
  $("aria2-rpc-secret").placeholder = data.hasAria2Secret ? "密钥已保存，留空则保留" : "可留空";
  $("aria2-executable").value = data.aria2Executable || "aria2c";
  $("aria2-auto-start").checked = data.aria2AutoStart !== false;
  $("download-scan-auto-rename").checked = data.autoRename !== false;
  $("download-delete-after-upload").checked = data.deleteAfterUpload !== false;
  $("rename-format").value = data.renameFormat || "";
  $("rename-title-case").checked = data.renameTitleCase === true;
  $("rename-subtitle").checked = data.renameSubtitle !== false;
  $("rename-enrich").checked = data.renameEnrich === true;
  $("rename-language").value = data.renameLanguage || "zh-CN";
  $("tmdb-api-key").placeholder = data.hasTmdbKey ? "API Key 已保存，留空则保留" : "可选，联网补全时才需要";
  pipelineEnabled = data.pipelineEnabled !== false;
  const box = $("auto-pilot");
  if (box) box.checked = pipelineEnabled;
  renderAria2Status(data.aria2);
}

function setQuarkError(message) {
  const el = $("quark-error");
  el.textContent = message || "";
  el.classList.toggle("hidden", !message);
}

function getAria2FormConfig() {
  return {
    aria2RpcUrl: $("aria2-rpc-url").value.trim(),
    aria2RpcSecret: $("aria2-rpc-secret").value.trim(),
    aria2AutoStart: $("aria2-auto-start").checked,
    aria2Executable: $("aria2-executable").value.trim(),
    autoRename: $("download-scan-auto-rename").checked,
    renameFormat: $("rename-format").value.trim(),
    renameTitleCase: $("rename-title-case").checked,
    renameSubtitle: $("rename-subtitle").checked,
    renameEnrich: $("rename-enrich").checked,
    renameLanguage: $("rename-language").value.trim() || "zh-CN",
    tmdbApiKey: $("tmdb-api-key").value.trim(),
    deleteAfterUpload: $("download-delete-after-upload").checked,
    pipelineEnabled: $("auto-pilot").checked,
  };
}

async function saveQuarkConfig() {
  setQuarkError("");
  $("btn-quark-save").disabled = true;
  try {
    const r = await fetch("/api/aria2/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        downloadDir: $("quark-download-dir").value.trim(),
        ...getAria2FormConfig(),
      }),
    });
    const data = await readJsonResponse(r, "保存失败");
    $("aria2-rpc-secret").value = "";
    $("tmdb-api-key").value = "";
    renderAria2Config(data);
    toast("aria2 配置已保存");
  } catch (e) {
    setQuarkError(e.message);
  } finally {
    $("btn-quark-save").disabled = false;
  }
}

async function testAria2Connection() {
  setQuarkError("");
  const button = $("btn-aria2-test");
  button.disabled = true;
  try {
    const r = await fetch("/api/aria2/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(getAria2FormConfig()),
    });
    const text = await r.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { throw new Error("aria2 测试接口返回了无效数据"); }
    renderAria2Status(data.aria2);
    if (!r.ok) throw new Error(data.error || "aria2 连接失败");
    toast("aria2 连接正常");
  } catch (e) {
    setQuarkError(e.message);
  } finally {
    button.disabled = false;
  }
}

function getDirectLinkLines() {
  return $("quark-share-url").value
    .split(/\r?\n/)
    .map((url) => url.trim())
    .filter(Boolean);
}

async function parseQuarkShare() {
  const links = getDirectLinkLines();
  if (!links.length) {
    toast("请至少粘贴一个下载直链");
    return;
  }
  setQuarkError("");
  $("btn-quark-parse").disabled = true;
  try {
    const r = await fetch("/api/aria2/links/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ links, alistToken: String($("quark-alist-token")?.value || "").trim() }),
    });
    const data = await readJsonResponse(r, "生成队列失败");
    quarkState.files = Array.isArray(data.links) ? data.links : [];
    quarkState.rawLinks = links; // 保存原始输入，用于判断是否含 alist 目录
    renderAria2SourceSummary(Boolean(data.limited));
    updateQuarkStartState();
    toast("已生成 " + quarkState.files.length + " 项 aria2 顺序下载队列");
    // 下载始终在解析后入队并开始；pipelineEnabled 只控制下载完成后的自动识别/上传。
    if (quarkState.files.length) await startQuarkTask();
  } catch (e) {
    quarkState.files = [];
    setQuarkError(e.message);
    updateQuarkStartState();
  } finally {
    $("btn-quark-parse").disabled = false;
  }
}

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

function renderAria2SourceSummary(limited = false) {
  const box = $("quark-source-summary");
  if (!quarkState.files.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  const hasAlist = quarkState.rawLinks ? quarkState.rawLinks.some(isAlistUrl) : false;
  const label = hasAlist ? "alist 目录（已展开）" : "HTTP/HTTPS 文件直链";
  box.innerHTML = "<span>" + label + "</span><em>" + quarkState.files.length + " 个文件" + (limited ? " · 已达到 2000 项上限" : "") + "</em>";
  box.classList.remove("hidden");
}

function getSelectedAria2Links() {
  return quarkState.files.map((file) => ({ url: file.url, name: file.name, size: file.size || 0, sourcePath: file.sourcePath || "" }));
}

function setQuarkActionButtons({ paused, hasActive, hasQueue, hasContinuable = false }) {
  $("btn-quark-pause").disabled = paused || !hasActive;
  $("btn-quark-continue").disabled = !hasContinuable;
  $("btn-quark-clear").disabled = !hasQueue;
}

function updateQuarkStartState({ paused = false, hasActive = false, hasQueue = false } = {}) {
  $("btn-quark-start").disabled = paused || !getSelectedAria2Links().length;
  const queue = Array.isArray(quarkState.lastQueue) ? quarkState.lastQueue : [];
  const caches = Array.isArray(quarkState.cacheFiles) ? quarkState.cacheFiles : [];
  const hasDownloading = queue.some((item) => item.status === "downloading");
  const hasPending = queue.some((item) => ["queued", "failed"].includes(item.status)) || caches.length > 0;
  setQuarkActionButtons({ paused, hasActive, hasQueue, hasContinuable: !hasDownloading && hasPending && (!hasActive || paused) });
}

async function startQuarkTask() {
  const links = getSelectedAria2Links();
  if (!links.length) return;
  setQuarkError("");
  $("btn-quark-start").disabled = true;
  try {
    const r = await fetch("/api/aria2/task/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ links, alistToken: String($("quark-alist-token")?.value || "").trim() }),
    });
    const data = await readJsonResponse(r, "启动下载任务失败");
    renderAria2Task(data.task);
    beginAria2TaskPolling();
  } catch (e) {
    setQuarkError(e.message);
    updateQuarkStartState();
  }
}
async function pauseQuarkTask() {
  setQuarkError("");
  try {
    const r = await fetch("/api/aria2/task/pause", { method: "POST" });
    const data = await readJsonResponse(r, "暂停下载失败");
    renderAria2Task(data.task);
    toast("下载已暂停");
  } catch (e) {
    setQuarkError(e.message);
  }
}

async function restoreQuarkTask() {
  setQuarkError("");
  $("btn-quark-continue").disabled = true;
  try {
    const r = await fetch("/api/aria2/task/restore", { method: "POST" });
    const data = await readJsonResponse(r, "恢复下载失败");
    renderAria2Task(data.task);
    beginAria2TaskPolling();
    toast(data.retried ? `已恢复下载，重试 ${data.retried} 个失败文件` : "已恢复下载");
  } catch (e) {
    setQuarkError(e.message);
    $("btn-quark-continue").disabled = false;
  }
}

async function clearQuarkTask() {
  setQuarkError("");
  try {
    const r = await fetch("/api/aria2/task/clear", { method: "POST" });
    const data = await readJsonResponse(r, "清空队列失败");
    renderAria2Task(data.task);
    if (data.removed) toast("已清空 " + data.removed + " 个队列项");
  } catch (e) {
    setQuarkError(e.message);
  }
}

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

async function loadQuarkTaskStatus() {
  try {
    const r = await fetch("/api/aria2/task/status");
    const data = await readJsonResponse(r, "读取任务失败");
    renderAria2Task(data.task);
  } catch (e) {
    setQuarkError(e.message);
  }
}

function renderQuarkCurrentDownload(download) {
  const box = $("quark-current-download");
  if (!download) {
    box.classList.add("hidden");
    box.textContent = "";
    return;
  }
  const sizeText = download.totalLength
    ? formatBytes(download.completedLength) + " / " + formatBytes(download.totalLength)
    : formatBytes(download.completedLength || 0);
  const gid = String(download.gid || "");
  box.textContent = (download.file || "当前文件") + " · GID " + (gid.slice(0, 12) || "-") + " · " + sizeText + " · " + formatBytes(download.downloadSpeed || 0) + "/s";
  box.classList.remove("hidden");
}

function buildQuarkDownloadRow(item, status, labels) {
  const cacheDetail = item.cache
    ? "有 aria2 缓存 · 已下载 " + formatBytes(item.cache.fileSize || 0)
    : "";
  const detail = [item.error || "", cacheDetail].filter(Boolean).join(" · ");
  const retry = status === "failed" ? '<button class="btn btn--mini" type="button" data-download-action="retry" data-download-id="' + escapeHtml(item.id) + '"><svg class="ico" aria-hidden="true"><use href="#i-rotate-right"/></svg> 重试</button>' : "";
  const remove = '<button class="btn btn--mini" type="button" data-download-action="remove" data-download-id="' + escapeHtml(item.id) + '"><svg class="ico" aria-hidden="true"><use href="#i-trash-can"/></svg> 删除</button>';
  const progress = item.cache ? formatBytes(item.cache.fileSize || 0) : ((item.progress || 0) + "%");
  const statusLabel = labels[status] + (item.cache ? " · 有缓存" : "");
  return [
    '<div class="quark-download-item is-', status, '" data-download-row="', escapeHtml(item.id), '">',
    '<span class="quark-download-item__order">', escapeHtml(item.order || "-"), '</span>',
    '<span class="quark-download-item__file" title="', escapeHtml(item.url || ""), '"><strong>', escapeHtml(item.name || "未命名"), '</strong>', detail ? '<small>' + escapeHtml(detail) + '</small>' : '', '</span>',
    '<span class="quark-download-item__progress">', escapeHtml(progress), '</span>',
    '<span class="quark-download-item__status">', statusLabel, '</span>',
    '<span class="quark-download-item__actions">', retry, remove, '</span>',
    '</div>',
  ].join("");
}

function renderQuarkDownloadQueue(queue, cacheFiles = []) {
  const box = $("quark-download-queue");
  const items = Array.isArray(queue) ? queue : [];
  const caches = Array.isArray(cacheFiles) ? cacheFiles : [];
  const cacheByName = new Map(caches.map((cache) => [String(cache.name || "").toLowerCase(), cache]));
  const displayItems = items.map((item) => ({
    ...item,
    cache: cacheByName.get(String(item.name || "").toLowerCase()) || null,
  }));
  if (!displayItems.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    quarkState.renderedRows = new Map();
    return;
  }
  const labels = { queued: "等待", downloading: "下载中", success: "完成", failed: "失败" };
  const statusOf = (item) => (Object.prototype.hasOwnProperty.call(labels, item.status) ? item.status : "queued");
  const signatures = new Map();
  displayItems.forEach((item) => {
    signatures.set(String(item.id), [statusOf(item), item.progress || 0, item.name || "", item.error || "", item.order || ""].join(""));
  });

  const cacheSignature = caches.map((cache) => String(cache.name || "") + ":" + String(cache.fileSize || 0)).join("|");
  if (quarkState.cacheSignature !== cacheSignature) {
    quarkState.renderedRows = new Map();
    quarkState.cacheSignature = cacheSignature;
  }
  const prev = quarkState.renderedRows instanceof Map ? quarkState.renderedRows : new Map();
  const sameSet = prev.size === signatures.size && Array.from(signatures.keys()).every((id) => prev.has(id));
  if (!sameSet) {
    // 队列增删：整体重建
    const rows = displayItems.map((item) => buildQuarkDownloadRow(item, statusOf(item), labels)).join("");
    box.innerHTML = '<div class="quark-download-queue__title"><strong>aria2 串行下载队列</strong><span>' + displayItems.length + ' 项</span></div>' + rows;
  } else {
    // 队列不变：只替换签名变化的那几行，保住滚动位置和 hover 态
    displayItems.forEach((item) => {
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

async function handleDownloadQueueAction(event) {
  const button = event.target.closest("[data-download-action]");
  if (!button || button.disabled) return;
  const itemId = button.dataset.downloadId;
  const action = button.dataset.downloadAction;
  if (!itemId || !["retry", "remove"].includes(action)) return;
  button.disabled = true;
  setQuarkError("");
  try {
    const endpoint = "/api/aria2/task/" + encodeURIComponent(itemId) + (action === "retry" ? "/retry" : "");
    const response = await fetch(endpoint, { method: action === "retry" ? "POST" : "DELETE" });
    const data = await readJsonResponse(response, action === "retry" ? "重试下载失败" : "删除下载任务失败");
    renderAria2Task(data.task);
    if (action === "retry") {
      beginAria2TaskPolling();
      toast("已重新加入下载队列");
    } else {
      toast("已从下载队列删除");
    }
  } catch (e) {
    setQuarkError(e.message);
    button.disabled = false;
  }
}

function renderAria2Task(task) {
  if (!task) return;
  const queue = Array.isArray(task.queue) ? task.queue : [];
  quarkState.lastQueue = queue;
  quarkState.cacheFiles = Array.isArray(task.cacheFiles) ? task.cacheFiles : [];
  if (!queue.length && !(Array.isArray(task.cacheFiles) && task.cacheFiles.length)) {
    // 队列为空时任务面板仍常驻，只显示空闲状态。
    $("quark-task").classList.remove("hidden");
    $("quark-task-message").textContent = "暂无下载任务";
    $("quark-task-stage").textContent = "空闲";
    $("quark-progress-bar").style.width = "0%";
    $("quark-progress-text").textContent = "0%";
    renderQuarkCurrentDownload(null);
    renderQuarkDownloadQueue([], []);
    clearInterval(quarkState.taskTimer);
    quarkState.taskTimer = null;
    setQuarkError("");
    updateQuarkStartState({ paused: Boolean(task.paused), hasActive: false, hasQueue: false });
    return;
  }
  $("quark-task").classList.remove("hidden");
  $("quark-task-message").textContent = task.message || task.error || "-";
  const stageLabels = { queued: "等待", download: "aria2 下载", complete: "完成", failed: "失败" };
  $("quark-task-stage").textContent = (stageLabels[task.stage] || task.stage || "-") + " · " + (task.done || 0) + "/" + (task.total || 0);
  const progress = Math.max(0, Math.min(100, Number(task.progress || 0)));
  $("quark-progress-bar").style.width = progress + "%";
  $("quark-progress-text").textContent = progress + "%";
  renderQuarkCurrentDownload(task.currentDownload);
  renderQuarkDownloadQueue(task.queue, task.cacheFiles || []);
  const completedIds = (task.queue || []).filter((item) => item.status === "success").map((item) => String(item.id));
  const hasNewCompleted = completedIds.some((id) => !quarkState.scannedSuccessIds.has(id));
  completedIds.forEach((id) => quarkState.scannedSuccessIds.add(id));
  if (hasNewCompleted) {
    scanDownloadDirectory({ silent: true, reason: "download-complete" });
  }
  if (task.error) setQuarkError(task.error);
  else setQuarkError("");
  const hasQueue = (task.queue || []).length > 0 || (task.cacheFiles || []).length > 0;
  const paused = Boolean(task.paused);
  const hasActive = ["queued", "running", "paused"].includes(task.status) && (task.queue || []).some((item) => ["queued", "downloading"].includes(item.status));
  if (task.status === "cache") {
    clearInterval(quarkState.taskTimer);
    quarkState.taskTimer = null;
    updateQuarkStartState({ paused: false, hasActive: false, hasQueue });
  } else if (["success", "partial", "failed"].includes(task.status)) {
    clearInterval(quarkState.taskTimer);
    quarkState.taskTimer = null;
    updateQuarkStartState({ paused, hasActive, hasQueue });
    if (task.status === "success") toast("aria2 顺序下载完成");
    else if (task.status === "partial") toast(task.message || "队列完成，部分文件失败");
  } else if (paused) {
    clearInterval(quarkState.taskTimer);
    quarkState.taskTimer = null;
    updateQuarkStartState({ paused, hasActive, hasQueue });
  } else if (task.status === "running") {
    $("btn-quark-start").disabled = true;
    updateQuarkStartState({ paused, hasActive, hasQueue });
  }
}

function parsePlainId(value) {
  if (value == null) return null;
  const m = String(value).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

function normalizeForCompare(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function parseUploadFileName(fileName) {
  const normalizedPath = String(fileName || "").replace(/\\/g, "/");
  const parts = normalizedPath.split("/").filter(Boolean);
  const filePart = parts.at(-1) || normalizedPath;
  const parentPart = parts.length > 1 ? parts.at(-2) : "";
  const base = filePart.replace(/\.[^.]+$/, "");
  const source = parentPart ? `${parentPart} ${base}` : base;
  const direct = source.match(/\b(vl|ve|vp)[-_ ]?(\d+)\b/i);
  const parsed = {
    fileBase: base,
    searchTitle: "",
    season: null,
    episode: null,
    directTarget: direct ? { itemType: direct[1].toLowerCase(), itemId: Number(direct[2]) } : null,
  };

  const seasonEpisodePatterns = [
    /\bS0*(\d{1,2})\s*E0*(\d{1,3})\b/i,
    /\b0*(\d{1,2})x0*(\d{1,3})\b/i,
    /第\s*0*(\d{1,2})\s*[季部]\s*第?\s*0*(\d{1,3})\s*[集话話]/,
  ];
  const seasonOnly = source.match(/\bS0*(\d{1,2})\b/i) || source.match(/第\s*0*(\d{1,2})\s*[季部]/);
  const episodeOnly = source.match(/\bE(?:P)?0*(\d{1,3})\b/i) || source.match(/第?\s*0*(\d{1,3})\s*[集话話]/);

  for (const pattern of seasonEpisodePatterns) {
    const match = source.match(pattern);
    if (match) {
      parsed.season = Number(match[1]);
      parsed.episode = Number(match[2]);
      break;
    }
  }
  if (parsed.season == null && seasonOnly) parsed.season = Number(seasonOnly[1]);
  if (parsed.episode == null && episodeOnly) parsed.episode = Number(episodeOnly[1]);

  let title = source
    .replace(/\b(vl|ve|vp)[-_ ]?\d+\b/ig, " ")
    .replace(/【[^】]*】|\[[^\]]*]|\([^)]+\)/g, " ")
    .replace(/\bS\d{1,2}\s*E\d{1,3}\b/ig, " ")
    .replace(/\b\d{1,2}x\d{1,3}\b/ig, " ")
    .replace(/第\s*\d{1,2}\s*[季部]\s*第?\s*\d{1,3}\s*[集话話]/g, " ")
    .replace(/第\s*\d{1,2}\s*[季部]/g, " ")
    .replace(/\bE(?:P)?\d{1,3}\b/ig, " ");

  const technical = title.search(/\b(2160p|1080p|720p|480p|web|webrip|web-dl|bluray|bdrip|hdrip|hdtv|remux|x264|x265|h264|h265|hevc|avc|aac|dts|atmos|hdr|dovi|dv|10bit|8bit|chs|cht|gb|big5|nf|amzn|dsnp|hmax)\b/i);
  if (technical > 1) title = title.slice(0, technical);

  const year = title.match(/(?:^|[ ._\-])((?:19|20)\d{2})(?:[ ._\-]|$)/);
  if (year && year.index > 1) title = title.slice(0, year.index);

  title = title
    .replace(/[._]+/g, " ")
    .replace(/\s*-\s*/g, " ")
    .replace(/\b(中字|内封|简体|繁体|双语|官方|字幕|高清|蓝光)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!title && parentPart) title = parentPart;
  parsed.searchTitle = title;
  return parsed;
}

function setItemTarget(item, itemType, itemId, label, details = {}) {
  item.target = { itemType, itemId, label, ...details };
  item.status = "ready";
  item.error = "";
  renderQueue();
}

async function identifyQueueItem(item, { force = false } = {}) {
  if (!force && item.target) return;
  item.status = "recognizing";
  item.error = "";
  item.progress = item.status === "success" ? item.progress : 0;
  item.parsed = parseUploadFileName(item.file.webkitRelativePath || item.file.name);
  item.target = null;
  renderQueue();

  if (item.parsed.directTarget) {
    const { itemType, itemId } = item.parsed.directTarget;
    setItemTarget(item, itemType, itemId, "文件名中的目标编号", { confidence: "high" });
    return;
  }

  if (!item.parsed.searchTitle) {
    item.status = "needs";
    item.error = "未识别片名";
    renderQueue();
    return;
  }

  try {
    const videos = await searchVideos(item.parsed.searchTitle, "", 8);
    item.searchResults = videos;
    const matched = await autoMatchQueueItem(item, videos);
    if (!matched) {
      item.status = "needs";
      item.error = videos.length ? "请选择目标" : "未找到候选";
      renderQueue();
    }
  } catch (e) {
    item.status = "failed";
    item.error = "识别失败：" + e.message;
    renderQueue();
  }
}

async function searchVideos(query, type = "", pageSize = 12) {
  const params = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_media: "" });
  if (type) params.set("type", type);
  const list = await emosApi("/api/video/list?" + params.toString());
  if (list.ok) {
    const items = Array.isArray(list.data?.items) ? list.data.items : (Array.isArray(list.data) ? list.data : []);
    if (items.length) return items;
  }

  const fallbackParams = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_genre: "1" });
  if (type) fallbackParams.set("type", type);
  const fallback = await emosApi("/api/video/search?" + fallbackParams.toString());
  if (!fallback.ok) throw new Error(fallback.data?.message || list.data?.message || "HTTP " + fallback.status);
  return Array.isArray(fallback.data?.items) ? fallback.data.items : (Array.isArray(fallback.data) ? fallback.data : []);
}

function getVideoPoster(video) {
  return video.video_image_poster || video.image_poster_url || video.poster_url || video.image_poster || "";
}

async function autoMatchQueueItem(item, videos) {
  const parsed = item.parsed || {};
  const normalizedQuery = normalizeForCompare(parsed.searchTitle);
  const exact = videos.find((v) => normalizeForCompare(v.video_title) === normalizedQuery);

  if (parsed.episode) {
    const tv = (exact?.video_type === "tv" ? exact : null) || videos.find((v) => v.video_type === "tv");
    if (!tv) return false;
    const episodes = await fetchEpisodes(tv.video_id);
    const match = findEpisodeMatch(episodes, parsed);
    if (!match) return false;
    setEpisodeTarget(item, tv, match, "文件名匹配");
    return true;
  }

  const candidate = exact || (videos.length === 1 ? videos[0] : null);
  if (candidate?.video_type === "movie") {
    const itemId = parsePlainId(candidate.item_id) || parsePlainId(candidate.video_id);
    if (!itemId) return false;
    setItemTarget(item, "vl", itemId, candidate.video_title || "电影", {
      video: candidate,
      confidence: exact ? "high" : "medium",
    });
    return true;
  }

  return false;
}

async function fetchEpisodes(videoId) {
  const id = parsePlainId(videoId);
  if (!id) return [];
  if (episodeCache.has(id)) return episodeCache.get(id);
  const { ok, status, data } = await emosApi(`/api/video/${encodeURIComponent(id)}/episode?season_number`);
  if (!ok) throw new Error(data?.message || "HTTP " + status);
  const episodes = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
  episodeCache.set(id, episodes);
  return episodes;
}

function findEpisodeMatch(episodes, parsed) {
  if (!parsed?.episode) return null;
  const episode = Number(parsed.episode);
  const season = parsed.season == null ? null : Number(parsed.season);
  const matches = episodes.filter((item) => {
    const sameEpisode = Number(item.episode_number) === episode;
    const sameSeason = season == null || Number(item.season_number) === season;
    return sameEpisode && sameSeason;
  });
  return matches.length === 1 ? matches[0] : null;
}

function setEpisodeTarget(item, video, episode, label = "手动选择") {
  const itemId = parsePlainId(episode.item_id) || parsePlainId(episode.episode_id);
  if (!itemId) return false;
  setItemTarget(item, "ve", itemId, video.video_title || "电视剧", {
    video,
    episode,
    confidence: label === "文件名匹配" ? "high" : "manual",
  });
  return true;
}

function getQueueStats() {
  return uploadItems.reduce((acc, item) => {
    acc.total++;
    if (item.status === "success") acc.success++;
    if (item.status === "failed") acc.failed++;
    if (item.target && !item.needsFile && !["success", "uploading"].includes(item.status)) acc.ready++;
    if (!item.target && item.status !== "success") acc.needs++;
    return acc;
  }, { total: 0, ready: 0, needs: 0, success: 0, failed: 0 });
}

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

let lastManagedSignature = "";

function renderQueue() {
  const body = $("upload-queue-body");
  const stats = getQueueStats();
  $("stat-total").textContent = stats.total;
  $("stat-ready").textContent = stats.ready;
  $("stat-needs").textContent = stats.needs;
  $("stat-success").textContent = stats.success;
  $("stat-failed").textContent = stats.failed;
  $("btn-clear-successful-uploads").disabled = stats.success === 0;
  $("btn-upload-all").disabled = !stats.ready || uploadItems.some((item) => item.status === "uploading");

  body.innerHTML = "";
  if (!uploadItems.length) {
    body.innerHTML = '<tr class="queue-empty-row"><td colspan="6">选择文件后会自动识别上传目标</td></tr>';
    lastManagedSignature = "";
    scheduleQueuePersist();
    renderDownloadFileList();
    return;
  }

  const visibleItems = [...uploadItems].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  visibleItems.forEach((item) => {
    const tr = document.createElement("tr");
    tr.dataset.id = item.id;
    tr.innerHTML = `
      <td>${renderFileCell(item)}</td>
      <td>${renderParseCell(item)}</td>
      <td>${renderTargetCell(item)}</td>
      <td>${renderStatusCell(item)}</td>
      <td>${renderProgressCell(item)}</td>
      <td>${renderActionCell(item)}</td>
    `;
body.appendChild(tr);
  });
  // 下载目录列表只在「哪些文件在队列里 / 状态变了」时才需要重绘，进度变化不影响它
  const managedSignature = uploadItems.map((entry) => (entry.managedPath || "") + ":" + entry.status).join("|");
  if (managedSignature !== lastManagedSignature) {
    lastManagedSignature = managedSignature;
    renderDownloadFileList();
  }
  scheduleQueuePersist();
}

function clearSuccessfulUploads() {
  const successful = uploadItems.filter((item) => item.status === "success");
  if (!successful.length) {
    toast("没有可清除的成功任务");
    return;
  }
  successful.forEach((item) => {
    if (item.managedPath) {
      removedManagedPaths.add(normalizeManagedPath(item.managedPath));
    }
  });
  persistRemovedManagedPaths();
  uploadItems = uploadItems.filter((item) => item.status !== "success");
  renderQueue();
  toast("已清除 " + successful.length + " 个上传成功任务");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function renderFileCell(item) {
  const kind = item.kind === "subtitle" ? "字幕" : "视频";
  const source = item.managedPath ? "下载目录" : kind;
  const renameText = item.renamed && item.originalName && item.originalName !== item.file.name
    ? `<small>已重命名：${escapeHtml(item.originalName)} → ${escapeHtml(item.file.name)}</small>`
    : "";
  const pathText = item.managedPath ? `<small>${escapeHtml(item.managedPath)}</small>` : "";
  const deletedText = item.localDeleted ? `<small>上传成功，本地视频已删除</small>` : "";
  const lostText = item.needsFile ? `<small class="queue-error">刷新后文件已失效，请点击“重新选择”</small>` : "";
  return `<div class="queue-file"><strong>${escapeHtml(item.file.name)}</strong><span>${source} · ${formatBytes(item.file.size)}</span>${pathText}${renameText}${deletedText}${lostText}</div>`;
}

function renderParseCell(item) {
  const parsed = item.parsed;
  if (!parsed) return '<span class="queue-muted">等待解析</span>';
  const ep = parsed.episode ? `S${parsed.season || "?"} E${parsed.episode}` : "未知集数";
  const confidence = item.target ? "高置信" : "低置信";
  return `<div class="queue-parse"><strong>${escapeHtml(parsed.searchTitle || parsed.fileBase || "-")}</strong><span>${ep} · ${confidence}</span></div>`;
}

function renderTargetCell(item) {
  if (!item.target) return '<span class="queue-muted">-</span>';
  const targetId = `${item.target.itemType}-${item.target.itemId}`;
  const episode = item.target.episode ? `S${item.target.episode.season_number} E${item.target.episode.episode_number}` : "";
  return `<div class="queue-target"><strong>${escapeHtml(item.target.label)}</strong><span>${targetId}${episode ? " · " + episode : ""}</span></div>`;
}

function renderStatusCell(item) {
  const map = {
    queued: ["待识别", "muted"],
    recognizing: ["识别中", "busy"],
    ready: ["已匹配", "ok"],
    needs: ["需处理", "warn"],
    uploading: ["上传中", "busy"],
    success: ["成功", "ok"],
    failed: ["失败", "bad"],
  };
  const [text, kind] = map[item.status] || ["未知", "muted"];
  const error = item.error ? `<div class="queue-error">${escapeHtml(item.error)}</div>` : "";
  return `<span class="status-chip status-chip--${kind}">${text}</span>${error}`;
}

function renderProgressCell(item) {
  if (item.status !== "uploading" && item.status !== "success") return '<span class="queue-muted">-</span>';
  return `<div class="queue-progress"><div class="queue-progress__bar" style="width:${item.progress}%"></div></div><span class="queue-progress__text">${item.progress}%</span>`;
}

function renderActionCell(item) {
  const disabled = item.status === "uploading" ? "disabled" : "";
  const uploadDisabled = !item.target || item.status === "success" || item.status === "uploading" ? "disabled" : "";
  const cancelBtn = ["uploading", "queued"].includes(item.status)
    ? '<button class="btn btn--mini btn--danger" data-action="cancel"><svg class="ico" aria-hidden="true"><use href="#i-xmark"/></svg> 取消</button>'
    : "";
  if (item.needsFile) {
    return `
      <div class="queue-actions">
        <button class="btn btn--mini btn--dark" data-action="pickfile" ${disabled}><svg class="ico" aria-hidden="true"><use href="#i-folder-open"/></svg> 重新选择</button>
        <button class="btn btn--mini" data-action="edit" ${disabled}><svg class="ico" aria-hidden="true"><use href="#i-pen"/></svg> 修改</button>
        <button class="btn btn--mini" data-action="remove" ${disabled}><svg class="ico" aria-hidden="true"><use href="#i-trash-can"/></svg> 移除</button>
      </div>
    `;
  }
  return `
    <div class="queue-actions">
      <button class="btn btn--mini btn--dark" data-action="upload" ${uploadDisabled}><svg class="ico" aria-hidden="true"><use href="#i-arrow-up-from-bracket"/></svg> 上传</button>
      <button class="btn btn--mini" data-action="edit" ${disabled}><svg class="ico" aria-hidden="true"><use href="#i-pen"/></svg> 修改</button>
      <button class="btn btn--mini" data-action="remove" ${disabled}><svg class="ico" aria-hidden="true"><use href="#i-trash-can"/></svg> 移除</button>
      ${cancelBtn}
    </div>
  `;
}

function handleQueueAction(e) {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const row = btn.closest("tr");
  const item = uploadItems.find((entry) => entry.id === Number(row?.dataset.id));
  if (!item) return;
  const action = btn.dataset.action;
  if (action === "remove") {
    if (item.managedPath) {
      removedManagedPaths.add(normalizeManagedPath(item.managedPath));
      persistRemovedManagedPaths();
    }
    uploadItems = uploadItems.filter((entry) => entry.id !== item.id);
    renderQueue();
  } else if (action === "cancel") {
    cancelUploadItem(item);
  } else if (action === "edit") {
    openTargetModal(item.id);
  } else if (action === "upload") {
    uploadSingleItem(item);
  } else if (action === "pickfile") {
    pickFileForItem(item);
  }
}

// 取消上传：managed 任务调服务端取消端点；浏览器文件直接标记中断。
// 取消成功后从 uploadItems 移除该项，下载目录里即可重新勾选加入。
async function cancelUploadItem(item) {
  if (item.status !== "uploading" && item.status !== "queued") return;
  item.cancelled = true;
  item.error = "";
  if (item.managedUploadJobId) {
    try {
      const r = await fetch(`/api/downloads/upload/${encodeURIComponent(item.managedUploadJobId)}/cancel`, { method: "POST" });
      await readJsonResponse(r, "取消上传失败");
    } catch (e) {
      setQuarkError(e.message);
    }
  }
  const timer = managedUploadTimers.get(item.id);
  if (timer) { clearTimeout(timer); managedUploadTimers.delete(item.id); }
  uploadItems = uploadItems.filter((entry) => entry.id !== item.id);
  renderQueue();
  renderDownloadFileList();
}

function getCurrentModalItem() {
  if (pipelineTargetItem) return pipelineTargetItem;
  return uploadItems.find((item) => item.id === currentTargetItemId) || null;
}

function openTargetModal(itemId) {
  pipelineTargetItem = null;
  currentTargetItemId = itemId;
  const item = getCurrentModalItem();
  if (!item) return;
  $("target-modal-file").textContent = item.file.name;
  $("direct-target-input").value = item.target ? `${item.target.itemType}-${item.target.itemId}` : "";
  $("modal-search-input").value = item.parsed?.searchTitle || item.file.name.replace(/\.[^.]+$/, "");
  $("modal-type-filter").value = item.target?.video?.video_type || "";
  $("target-video-list").innerHTML = '<div class="modal-empty">输入片名后搜索</div>';
  $("target-season-list").innerHTML = '<div class="modal-empty">选择 TV 结果后显示季集</div>';
  $("target-modal").classList.remove("hidden");
  $("target-modal").setAttribute("aria-hidden", "false");
  $("modal-search-input").focus();
}

// 为流水线里需要人工指定的项打开同一个目标选择弹窗（流水线模式分支）。
function openPipelineTargetModal(item) {
  pipelineTargetItem = item;
  currentTargetItemId = null;
  $("target-modal-file").textContent = item.name || item.relativePath || "-";
  $("direct-target-input").value = "";
  $("modal-search-input").value = (item.name || item.relativePath || "").replace(/\.[^.]+$/, "");
  $("modal-type-filter").value = "";
  $("target-video-list").innerHTML = '<div class="modal-empty">输入片名后搜索</div>';
  $("target-season-list").innerHTML = '<div class="modal-empty">选择 TV 结果后显示季集</div>';
  $("target-modal").classList.remove("hidden");
  $("target-modal").setAttribute("aria-hidden", "false");
  $("modal-search-input").focus();
}

// 流水线模式：选中目标后 POST /api/pipeline/:id/target，而不是 setItemTarget()。
async function commitPipelineTarget(itemType, itemId, label) {
  if (!pipelineTargetItem) return false;
  try {
    const r = await fetch(`/api/pipeline/${encodeURIComponent(pipelineTargetItem.id)}/target`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemType, itemId, label }),
    });
    await readJsonResponse(r, "指定上传目标失败");
    closeTargetModal();
    loadPipelineStatus();
    toast("已为流水线项指定目标");
    return true;
  } catch (e) {
    setQuarkError(e.message);
    return false;
  }
}

function closeTargetModal() {
  currentTargetItemId = null;
  pipelineTargetItem = null;
  modalSearchSeq++;
  $("target-modal").classList.add("hidden");
  $("target-modal").setAttribute("aria-hidden", "true");
}

function openAria2Settings() {
  const modal = $("aria2-settings-modal");
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
}

function closeAria2Settings() {
  const modal = $("aria2-settings-modal");
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
}

function applyDirectTargetFromModal() {
  const item = getCurrentModalItem();
  if (!item) return;
  const raw = $("direct-target-input").value.trim();
  const match = raw.match(/^(vl|ve|vp)[-_ ]?(\d+)$/i);
  if (!match) {
    toast("请输入类似 vl-123 或 ve-456 的目标编号");
    return;
  }
  commitModalTarget(match[1].toLowerCase(), Number(match[2]), "手动输入", { confidence: "manual" });
}

// 弹窗里选中目标后的统一提交：流水线模式走 /api/pipeline/:id/target，否则走 setItemTarget。
function commitModalTarget(itemType, itemId, label, details = {}) {
  if (pipelineTargetItem) {
    commitPipelineTarget(itemType, itemId, label);
    return;
  }
  const item = getCurrentModalItem();
  if (!item) return;
  setItemTarget(item, itemType, itemId, label, details);
  closeTargetModal();
}

async function runModalSearch() {
  const item = getCurrentModalItem();
  if (!item) return;
  const query = $("modal-search-input").value.trim();
  if (!query) {
    toast("请输入片名");
    return;
  }
  const type = $("modal-type-filter").value;
  const seq = ++modalSearchSeq;
  $("target-video-list").innerHTML = '<div class="modal-empty">搜索中...</div>';
  $("target-season-list").innerHTML = '<div class="modal-empty">选择 TV 结果后显示季集</div>';
  try {
    const videos = await searchVideos(query, type, 20);
    if (seq !== modalSearchSeq) return;
    renderModalVideoList(videos);
  } catch (e) {
    if (seq === modalSearchSeq) $("target-video-list").innerHTML = `<div class="modal-empty">搜索失败：${escapeHtml(e.message)}</div>`;
  }
}

function renderModalVideoList(videos) {
  const box = $("target-video-list");
  if (!videos.length) {
    box.innerHTML = '<div class="modal-empty">没有搜索结果</div>';
    return;
  }
  box.innerHTML = "";
  videos.forEach((video) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "modal-video-card";
    const poster = getVideoPoster(video);
    item.innerHTML = `
      ${poster ? `<img src="${escapeHtml(poster)}" alt="" width="68" height="100" loading="lazy" decoding="async">` : '<span class="modal-video-card__poster"><svg class="ico" aria-hidden="true"><use href="#i-film"/></svg></span>'}
      <span class="modal-video-card__body">
        <strong>${escapeHtml(video.video_title || "未命名")}</strong>
        <small>${video.video_type || "-"} · TMDB ${video.tmdb_id || "-"} · ${video.video_date_air || video.date_air || ""}</small>
        <small>${video.medias_count ?? 0} 资源</small>
      </span>
    `;
    item.addEventListener("click", () => chooseModalVideo(video));
    box.appendChild(item);
  });
}

async function chooseModalVideo(video) {
  const item = getCurrentModalItem();
  if (!item) return;
  if (video.video_type === "movie") {
    const itemId = parsePlainId(video.item_id) || parsePlainId(video.video_id);
    if (!itemId) {
      toast("这个电影结果缺少 vl 编号");
      return;
    }
    commitModalTarget("vl", itemId, video.video_title || "电影", { video, confidence: "manual" });
    return;
  }
  $("target-season-list").innerHTML = '<div class="modal-empty">正在加载季集...</div>';
  try {
    const episodes = await fetchEpisodes(video.video_id);
    renderModalEpisodeList(video, episodes);
  } catch (e) {
    $("target-season-list").innerHTML = `<div class="modal-empty">加载失败：${escapeHtml(e.message)}</div>`;
  }
}

function renderModalEpisodeList(video, episodes) {
  const box = $("target-season-list");
  if (!episodes.length) {
    box.innerHTML = '<div class="modal-empty">没有集数数据</div>';
    return;
  }
  const groups = new Map();
  episodes.forEach((episode) => {
    const key = Number(episode.season_number) || 0;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(episode);
  });
  const parsedSeason = getCurrentModalItem()?.parsed?.season;
  box.innerHTML = "";
  Array.from(groups.keys()).sort((a, b) => a - b).forEach((season) => {
    const section = document.createElement("section");
    section.className = "season-card";
    section.dataset.seasonNumber = String(season);
    const open = parsedSeason == null ? season === Array.from(groups.keys()).sort((a, b) => a - b)[0] : season === parsedSeason;
    section.innerHTML = `
      <button class="season-card__head" type="button">
        <span>第 ${season} 季</span>
        <svg class="ico" aria-hidden="true"><use href="#i-chevron-${open ? "up" : "down"}"/></svg>
      </button>
      <div class="season-card__episodes ${open ? "" : "hidden"}"></div>
    `;
    const list = section.querySelector(".season-card__episodes");
    groups.get(season).forEach((episode) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "episode-row";
      const itemId = parsePlainId(episode.item_id) || parsePlainId(episode.episode_id);
      row.innerHTML = `<strong>E${episode.episode_number}</strong><span>${escapeHtml(episode.episode_title || "第 " + episode.episode_number + " 集")}</span><small>ve-${itemId}</small>`;
      row.addEventListener("click", () => {
        const item = getCurrentModalItem();
        if (!item) return;
        commitModalTarget("ve", itemId, video.video_title || "电视剧", { video, episode, confidence: "manual" });
      });
      list.appendChild(row);
    });
    section.querySelector(".season-card__head").addEventListener("click", () => {
      list.classList.toggle("hidden");
const icon = section.querySelector("svg.ico");
      icon.querySelector("use")?.setAttribute("href", list.classList.contains("hidden") ? "#i-chevron-down" : "#i-chevron-up");
    });
    box.appendChild(section);
  });
  scrollModalSeasonHead(parsedSeason);
}

function scrollModalSeasonHead(seasonNumber) {
  if (!window.matchMedia("(max-width: 899px)").matches) return;
  const list = $("target-season-list");
  if (!list) return;
  const sections = Array.from(list.querySelectorAll(".season-card"));
  if (!sections.length) return;
  const target = sections.find((section) => String(section.dataset.seasonNumber) === String(seasonNumber)) || sections[0];
  requestAnimationFrame(() => {
    list.scrollIntoView({ behavior: "smooth", block: "start" });
    setTimeout(() => {
      list.scrollTo({ top: Math.max(0, target.offsetTop - 8), behavior: "smooth" });
      target.querySelector(".season-card__head")?.focus({ preventScroll: true });
    }, 180);
  });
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

function uploadDirectFile(file, uploadUrl, uploadType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    if (uploadType === "onedrive") {
      const lastByte = Math.max(0, file.size - 1);
      xhr.setRequestHeader("Content-Range", `bytes 0-${lastByte}/${file.size}`);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, file.size);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(file.size, file.size);
        resolve();
        return;
      }
      let message = xhr.responseText || `HTTP ${xhr.status}`;
      try {
        const data = JSON.parse(xhr.responseText);
        message = getEmosError(data, message);
      } catch { /* non-JSON error response */ }
      reject(new Error(`${uploadType} \u76f4\u4f20\u5931\u8d25\uff1a${message}`));
    };
    xhr.onerror = () => reject(new Error(`${uploadType} \u76f4\u4f20\u7f51\u7edc\u9519\u8bef`));
    xhr.onabort = () => reject(new Error("\u4e0a\u4f20\u5df2\u53d6\u6d88"));
    xhr.send(file);
  });
}

function tusUpload(file, uploadUrl, fileId, onProgress, shouldCancel) {
  const CHUNK = 8 * 1024 * 1024;
  let offset = 0;
  return new Promise((resolve, reject) => {
    function nextChunk() {
      if (shouldCancel?.()) { reject(new Error("上传已取消")); return; }
      if (offset >= file.size) { resolve(); return; }
      const end = Math.min(offset + CHUNK, file.size);
      const chunk = file.slice(offset, end);
      const xhr = new XMLHttpRequest();
      xhr.open("PATCH", "/api/upload/tus");
      xhr.setRequestHeader("X-Upload-Url", uploadUrl);
      xhr.setRequestHeader("X-File-Id", fileId);
      xhr.setRequestHeader("X-Upload-Offset", String(offset));
      xhr.setRequestHeader("Content-Type", "application/offset+octet-stream");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(offset + e.loaded, file.size);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          offset = end;
          onProgress(offset, file.size);
          nextChunk();
        } else {
          let message = `HTTP ${xhr.status}`;
          try {
            const data = JSON.parse(xhr.responseText);
            message = data.error || data.message || message;
          } catch { if (xhr.responseText) message = xhr.responseText; }
          reject(new Error("\u5206\u7247\u4e0a\u4f20\u5931\u8d25\uff1a" + message));
        }
      };
      xhr.onerror = () => reject(new Error("\u7f51\u7edc\u9519\u8bef"));
      xhr.onabort = () => reject(new Error("\u4e0a\u4f20\u5df2\u53d6\u6d88"));
      xhr.send(chunk);
    }
    nextChunk();
  });
}

async function uploadByProvider(file, token, onProgress, shouldCancel) {
  const uploadType = token.uploadType;
  if (uploadType === "multipart") {
    await uploadMultipartFile(file, token, onProgress, shouldCancel);
  } else if (uploadType === "onedrive" || uploadType === "r2") {
    await uploadDirectFile(file, token.uploadUrl, uploadType, onProgress);
  } else {
    await tusUpload(file, token.uploadUrl, token.fileId, onProgress, shouldCancel);
  }
}

const MULTIPART_CHUNK_MB = 50;

function pickMultipartPartSize(raw) {
  const fallback = MULTIPART_CHUNK_MB * 1024 * 1024;
  if (raw && typeof raw === "object") {
    const min = Number(raw.min) || 0;
    const max = Number(raw.max) || Infinity;
    return Math.max(min, Math.min(fallback, max));
  }
  const n = Number(raw);
  return n > 0 ? n : fallback;
}

function proxyUploadHeaders() {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(getToken() ? { "X-Emos-Token": getToken() } : {}),
  };
}

async function requestMultipartPresigns(fileId, number) {
  const response = await fetch("/api/upload/multipart/presign", {
    method: "POST",
    headers: proxyUploadHeaders(),
    body: JSON.stringify({ file_id: fileId, number }),
  });
  const data = await readJsonResponse(response, "\u83b7\u53d6\u5206\u7247\u4e0a\u4f20\u5730\u5740\u5931\u8d25");
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : []);
  if (!list.length) throw new Error("\u83b7\u53d6\u5206\u7247\u4e0a\u4f20\u5730\u5740\u5931\u8d25\uff1a\u8fd4\u56de\u4e3a\u7a7a");
  return list;
}

function uploadMultipartPart(uploadUrl, partNumber, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload/multipart/part");
    xhr.setRequestHeader("X-Upload-Url", uploadUrl);
    xhr.setRequestHeader("X-Part-Number", String(partNumber));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } catch { resolve({ ok: true, etag: "" }); }
        return;
      }
      let message = `HTTP ${xhr.status}`;
      try {
        const d = JSON.parse(xhr.responseText);
        message = d.error || d.message || message;
      } catch { if (xhr.responseText) message = xhr.responseText; }
      reject(new Error("\u5206\u7247\u4e0a\u4f20\u5931\u8d25\uff1a" + message));
    };
    xhr.onerror = () => reject(new Error("\u5206\u7247\u4e0a\u4f20\u7f51\u7edc\u9519\u8bef"));
    xhr.onabort = () => reject(new Error("\u4e0a\u4f20\u5df2\u53d6\u6d88"));
    xhr.send(blob);
  });
}

async function uploadMultipartFile(file, token, onProgress, shouldCancel) {
  const fileId = token.fileId;
  const partSize = pickMultipartPartSize(token.multipartSize);
  const totalChunks = Math.max(1, Math.ceil(file.size / partSize));
  const presigns = await requestMultipartPresigns(fileId, totalChunks);
  const parts = [];
  let uploaded = 0;
  for (let i = 0; i < presigns.length; i++) {
    if (shouldCancel?.()) throw new Error("上传已取消");
    const item = presigns[i];
    const number = Number(item.number) || i + 1;
    const start = (number - 1) * partSize;
    const end = Math.min(start + partSize, file.size);
    if (end <= start) continue;
    const blob = file.slice(start, end);
    const url = item.upload_url || item.url || "";
    if (!url) throw new Error("\u5206\u7247\u7f3a\u5c11\u4e0a\u4f20\u5730\u5740");
    let lastError = null;
    let done = false;
    for (let attempt = 0; attempt < 5 && !done; attempt++) {
      try {
        const result = await uploadMultipartPart(url, number, blob, (loaded) => {
          onProgress?.(Math.min(file.size, start + loaded), file.size);
        });
        if (!result.etag) throw new Error("\u5206\u7247\u4e0a\u4f20\u672a\u8fd4\u56de ETag");
        parts.push({ number, etag: result.etag });
        done = true;
      } catch (error) {
        lastError = error;
        if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    if (!done) throw lastError || new Error("\u5206\u7247\u4e0a\u4f20\u5931\u8d25");
    uploaded += end - start;
    onProgress?.(uploaded, file.size);
  }
  const response = await fetch("/api/upload/multipart/complete", {
    method: "POST",
    headers: proxyUploadHeaders(),
    body: JSON.stringify({ file_id: fileId, parts }),
  });
  await readJsonResponse(response, "\u5408\u5e76\u5206\u7247\u5931\u8d25");
}

function waitForManagedUpload(jobId, item) {
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const response = await fetch("/api/downloads/upload/" + encodeURIComponent(jobId));
        const data = await readJsonResponse(response, "读取本地上传任务失败");
        const job = data.job || {};
item.progress = Math.max(0, Math.min(100, Number(job.progress || 0)));
        updateQueueItemProgress(item);
        if (job.status === "success") {
          managedUploadTimers.delete(item.id);
          resolve(job);
          return;
        }
        if (job.status === "failed") {
          managedUploadTimers.delete(item.id);
          reject(new Error(job.error || "上传失败"));
          return;
        }
        if (job.status === "cancelled" || job.cancelled) {
          managedUploadTimers.delete(item.id);
          reject(new Error("上传已取消"));
          return;
        }
        const timer = setTimeout(poll, 1000);
        managedUploadTimers.set(item.id, timer);
      } catch (e) {
        managedUploadTimers.delete(item.id);
        reject(e);
      }
    };
    poll();
  });
}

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

async function uploadManagedQueueItem(item, { resume = false } = {}) {
  if (!item?.managedPath) throw new Error("\u672c\u5730\u89c6\u9891\u8def\u5f84\u4e3a\u7a7a");
  const file = {
    ...(item.file || {}),
    name: item.file?.name || item.managedPath.split("/").pop(),
    type: item.file?.type || managedVideoMime(item.managedPath),
    size: Number(item.file?.size || 0),
  };
  const body = {
    relativePath: item.managedPath,
    itemType: item.target.itemType,
    itemId: item.target.itemId,
    storage: $("bulk-storage").value,
    uploadOnly: true,
    deleteAfterSuccess: false,
  };
  if (!resume) {
    body.uploadToken = await requestUploadToken({
      file,
      kind: "video",
      storage: $("bulk-storage").value,
    });
  }
  const response = await fetch("/api/downloads/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await readJsonResponse(response, "\u542f\u52a8\u672c\u5730\u4e0a\u4f20\u4efb\u52a1\u5931\u8d25");
  item.managedUploadJobId = data.job.id;
  const job = await waitForManagedUpload(data.job.id, item);
  return await finalizeManagedUpload({
    managedPath: item.managedPath,
    itemType: item.target.itemType,
    itemId: item.target.itemId,
    fileId: job.fileId,
  });
}

async function uploadSingleItem(item, { resume = false } = {}) {
  if (!item?.target || item.status === "uploading") return;
  if (!item.managedPath && item.needsFile) {
    toast("该任务文件已失效，请点击“重新选择”");
    return;
  }
  item.status = "uploading";
  item.progress = 0;
  item.error = "";
  renderQueue();
  try {
    if (item.managedPath) {
      const job = await uploadManagedQueueItem(item, { resume });
      item.error = "";
      item.localDeleted = Boolean(job.deleted);
    } else {
      await uploadBoundFile({
        file: item.file,
        kind: item.kind,
        storage: $("bulk-storage").value,
        itemType: item.target.itemType,
        itemId: item.target.itemId,
onProgress: (progress) => {
          item.progress = progress;
          updateQueueItemProgress(item);
        },
        shouldCancel: () => item.cancelled,
      });
    }
    item.status = "success";
    item.progress = 100;
    item.cancelled = false;
    renderQueue();
  } catch (e) {
    item.cancelled = false;
    item.status = "failed";
    item.error = e.message;
    renderQueue();
  }
}
async function requestUploadToken({ file, kind, storage }) {
  const requestedStorage = storage || "auto";
  const storageCandidates = requestedStorage === "auto" ? AUTO_UPLOAD_STORAGES : [requestedStorage];
  let lastStorageError = null;
  for (const candidate of storageCandidates) {
    const body = {
      type: kind,
      file_type: file.type || "application/octet-stream",
      file_name: file.name,
      file_size: Number(file.size || 0),
      file_storage: candidate,
    };
    let result;
    try {
      const response = await fetch("/api/upload/token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(getToken() ? { "X-Emos-Token": getToken() } : {}),
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
      result = { ok: response.ok, status: response.status, data };
    } catch (error) {
      throw new Error("\u83b7\u53d6\u4e0a\u4f20\u51ed\u8bc1\u5931\u8d25\uff1a" + (error.message || "\u672c\u5730\u670d\u52a1\u4e0d\u53ef\u7528\uff0c\u8bf7\u91cd\u542f\u672c\u5730\u670d\u52a1"));
    }
    const fields = result.ok ? getUploadTokenFields(result.data) : null;
    if (fields?.fileId && (fields?.uploadUrl || fields?.uploadType === "multipart")) return { ...fields, raw: result.data };
    const message = getEmosError(result.data, "\u83b7\u53d6\u4e0a\u4f20\u51ed\u8bc1\u5931\u8d25");
    if (/\u6b64\u8d44\u6e90\u60a8.*\u4e0a\u4f20\u8fc7/i.test(message)) {
      throw new Error("\u8be5\u6587\u4ef6\u4e4b\u524d\u5df2\u4e0a\u4f20\u8fc7\uff0c\u5df2\u8df3\u8fc7\u672c\u6b21\u4e0a\u4f20");
    }
    if (/\u6682\u65e0.*(?:\u50a8\u5b58|\u5b58\u50a8)\u7a7a\u95f4|(?:\u50a8\u5b58|\u5b58\u50a8).*\u7a7a\u95f4.*\u53ef\u7528|no available storage|storage.*unavailable/i.test(message)) {
      lastStorageError = message;
      continue;
    }
    throw new Error(message);
  }
  throw new Error(lastStorageError || "\u6682\u65e0\u53ef\u7528\u5b58\u50a8\u7a7a\u95f4\uff0c\u8bf7\u68c0\u67e5 EMOS \u5b58\u50a8\u914d\u7f6e\u540e\u91cd\u8bd5");
}

async function saveUploadedFile({ kind, itemType, itemId, fileId }) {
  const response = await fetch("/api/upload/save", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(getToken() ? { "X-Emos-Token": getToken() } : {}),
    },
    body: JSON.stringify({ kind, item_type: itemType, item_id: itemId, file_id: fileId }),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
  if (!response.ok) throw new Error(getEmosError(data, "\u4fdd\u5b58\u4e0a\u4f20\u6587\u4ef6\u5931\u8d25"));
}

async function uploadBoundFile({ file, kind, storage, itemType, itemId, onProgress, shouldCancel }) {
  const token = await requestUploadToken({ file, kind, storage });
  await uploadByProvider(file, token, (loaded, total) => {
    onProgress?.(total > 0 ? Math.round((loaded / total) * 100) : 0);
  }, shouldCancel);
  await saveUploadedFile({ kind, itemType, itemId, fileId: token.fileId });
}

async function uploadReadyItems() {
  const ready = uploadItems.filter((item) => item.target && !item.needsFile && !["success", "uploading"].includes(item.status));
  if (!ready.length) return;
  const concurrency = Math.max(1, Math.min(6, Number($("bulk-concurrency").value) || 2));
  let index = 0;
  async function worker() {
    while (index < ready.length) {
      const item = ready[index++];
      await uploadSingleItem(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ready.length) }, worker));
  const failed = uploadItems.filter((item) => item.status === "failed").length;
  toast(failed ? `上传完成，${failed} 个失败` : "全部上传完成");
}

// 刷新后从服务端恢复上传队列（服务端任务在刷新后仍在运行）
async function resumeRestoredQueue() {
  let serverJobs = [];
  try {
    const response = await fetch("/api/downloads/uploads");
    const data = await readJsonResponse(response, "读取上传任务失败");
    serverJobs = Array.isArray(data.jobs) ? data.jobs : [];
  } catch (e) {
    serverJobs = [];
  }

  const pathIndex = new Map();
  uploadItems.forEach((item) => {
    if (item.managedPath) pathIndex.set(item.managedPath.toLowerCase(), item);
  });
  const serverJobIds = new Set(serverJobs.map((job) => job.id).filter(Boolean));

  for (const job of serverJobs) {
    const key = normalizeManagedPath(job.relativePath);
    if (!key) continue;
    if (removedManagedPaths.has(key)) continue;
    // 已取消的任务不恢复，避免刷新后又以 uploading 状态冒出来
    if (job.status === "cancelled" || job.cancelled) continue;
    let item = pathIndex.get(key);
    if (!item) {
      item = {
        id: ++uploadItemSeq,
        key: "managed|" + key,
        file: { name: job.name || "", size: 0, type: managedVideoMime(job.name || ""), lastModified: 0, webkitRelativePath: job.relativePath },
        kind: "video",
        parsed: null,
        target: null,
        progress: Number(job.progress || 0),
        status: "queued",
        error: "",
        searchResults: [],
        managedPath: job.relativePath,
        managedUploadJobId: job.id,
        renamed: false,
        originalName: "",
        localDeleted: false,
        needsFile: false,
      };
      uploadItems.push(item);
      pathIndex.set(key, item);
    }
    item.managedUploadJobId = job.id;
    if (!item.target && job.itemType && job.itemId) {
      item.target = { itemType: job.itemType, itemId: job.itemId, label: "", confidence: "restored" };
    }
    if (job.status === "success") {
      item.status = "success";
      item.progress = 100;
      item.error = "";
      if (job.fileId && item.target) {
        finalizeManagedUpload({ managedPath: item.managedPath, itemType: item.target.itemType, itemId: item.target.itemId, fileId: job.fileId })
          .then((result) => { item.localDeleted = Boolean(result.deleted); renderQueue(); })
          .catch(() => {});
      }
    } else if (job.status === "failed") {
      item.status = "failed";
      item.progress = Number(job.progress || 0);
      item.error = job.error || "上传失败";
    } else {
      item.status = "uploading";
      item.progress = Number(job.progress || 0);
      item.error = "";
      waitForManagedUpload(job.id, item).then((completed) => {
        item.status = "success";
        item.progress = 100;
        item.error = "";
        renderQueue();
        if (completed.fileId && item.target) {
          finalizeManagedUpload({ managedPath: item.managedPath, itemType: item.target.itemType, itemId: item.target.itemId, fileId: completed.fileId })
            .then((result) => { item.localDeleted = Boolean(result.deleted); renderQueue(); })
            .catch(() => {});
        }
      }).catch((e) => {
        item.status = "failed";
        item.error = e.message;
        renderQueue();
      });
    }
  }

  for (const item of uploadItems) {
    if (item.managedUploadJobId && !serverJobIds.has(item.managedUploadJobId)) {
      item.managedUploadJobId = "";
      item.error = "";
    }
    if (item.managedUploadJobId) continue;
    if (item.status === "success") continue;
    if (item.managedPath) {
      if (item.target) {
        uploadSingleItem(item, { resume: true });
      } else {
        identifyQueueItem(item);
      }
    } else if (!item.target) {
      identifyQueueItem(item);
    }
  }
  renderQueue();
}

// ---------- 启动 ----------
(async function init() {
  // 先同步按本地 token 决定导航显隐，避免未登录时刷新闪现工具栏
  document.querySelector(".tabbar")?.classList.toggle("hidden", !getToken());
  if (!getToken()) {
    $("sheet")?.setAttribute("aria-hidden", "true");
    $("sheet-overlay")?.setAttribute("hidden", "");
  }
  // 本地状态先就位，不依赖任何网络请求
  loadRemovedManagedPaths();
  restoreUploadQueue();
  renderQueue();
  initAutoPilot();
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


