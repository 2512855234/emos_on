import { extname } from "node:path";
import {
  buildPublicFileUrl,
  expandOpenListPath,
  getAlistAuthOptions,
  openListGet,
  openListList,
  parseOpenListDirUrl,
} from "./alist.mjs";
import { DOWNLOAD_VIDEO_EXTS, getAlistInboxUrl, getQuarkCookie, getQuarkSaveFolderId } from "./config.mjs";

const QUARK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const QUARK_SHARE_BASE = "https://drive-h.quark.cn/1/clouddrive";
const QUARK_DRIVE_BASE = "https://drive-pc.quark.cn/1/clouddrive";
const QUARK_TASK_POLL_INTERVAL_MS = 800;
const QUARK_TASK_POLL_MAX = 30;

export function isQuarkShareUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return /(?:^|\.)pan\.quark\.cn$/i.test(url.hostname) && /^\/s\/[a-zA-Z0-9]+/i.test(url.pathname);
  } catch {
    return false;
  }
}

export function extractQuarkPasscode(text) {
  const raw = String(text || "");
  const queryMatch = raw.match(/[?&#](?:pwd|passcode)=([a-zA-Z0-9]{4})\b/i);
  if (queryMatch) return queryMatch[1];
  const labelMatch = raw.match(/(?:提取码|密码|访问码|口令|pwd)\s*[:：=]?\s*([a-zA-Z0-9]{4})\b/i);
  return labelMatch ? labelMatch[1] : "";
}

export function parseQuarkShareUrl(rawUrl, fallbackPasscode = "") {
  const text = String(rawUrl || "").trim();
  const urlMatch = text.match(/https?:\/\/(?:[\w.-]+\.)?pan\.quark\.cn\/s\/([a-zA-Z0-9]+)[^\s]*/i);
  if (!urlMatch) return null;
  const fullUrl = urlMatch[0].replace(/[，。；、》」】'"）)]+$/, "");
  const pwdId = urlMatch[1];
  const passcode = extractQuarkPasscode(fullUrl) || extractQuarkPasscode(text) || String(fallbackPasscode || "").trim();
  return { url: fullUrl, pwdId, passcode };
}

// 从整段文本（包括夸克 App 分享文案）提取可投递的链接行，并保留随附的提取码
export function extractQuarkShareInputsFromText(text) {
  const raw = String(text || "");
  const matches = [...raw.matchAll(/https?:\/\/(?:[\w.-]+\.)?pan\.quark\.cn\/s\/([a-zA-Z0-9]+)[^\s]*/gi)];
  if (!matches.length) return [];
  const globalPasscode = extractQuarkPasscode(raw);
  const out = [];
  const seen = new Set();
  for (const m of matches) {
    const url = m[0].replace(/[，。；、》」】'"）)]+$/, "");
    const pwdId = m[1];
    if (seen.has(pwdId)) continue;
    seen.add(pwdId);
    const tail = raw.slice(m.index, m.index + m[0].length + 40);
    const passcode = extractQuarkPasscode(url) || extractQuarkPasscode(tail) || (matches.length === 1 ? globalPasscode : "");
    const normalizedUrl = passcode && !/[?&](?:pwd|passcode)=/i.test(url) ? `${url}${url.includes("?") ? "&" : "?"}pwd=${encodeURIComponent(passcode)}` : url;
    out.push({ url: normalizedUrl, pwdId, passcode });
  }
  return out;
}

// 预处理用户输入：若包含夸克分享文案（如「我用夸克网盘给你分享了… 链接：https://pan.quark.cn/s/xxx 提取码：1234」），
// 自动提取出干净的夸克链接（附带 ?pwd=）以及其他正常链接行，避免被 URL 校验拦截。
export function preprocessDownloadInput(rawText) {
  const text = String(rawText || "");
  if (!/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(text)) return text;
  const quarkLinks = extractQuarkShareInputsFromText(text).map((item) => item.url);
  const otherLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:https?:\/\/|magnet:\?)/i.test(line) && !/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(line));
  return [...quarkLinks, ...otherLines].join("\n");
}

function getQuarkHeaders(cookie) {
  const headers = {
    "User-Agent": QUARK_UA,
    Referer: "https://pan.quark.cn/",
    Origin: "https://pan.quark.cn",
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function quarkRequest(url, { method = "GET", body = null, cookie = "" } = {}) {
  const r = await fetch(url, {
    method,
    headers: getQuarkHeaders(cookie),
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  if (!r.ok) {
    const msg = data?.message || `HTTP ${r.status}`;
    throw new Error(`夸克 API 请求失败：${msg}`);
  }
  if (data && data.code !== 0 && data.status !== 200) {
    throw new Error(formatQuarkApiError(data));
  }
  if (data && typeof data.code === "number" && data.code !== 0) {
    throw new Error(formatQuarkApiError(data));
  }
  return data;
}

function formatQuarkApiError(data) {
  const code = Number(data?.code);
  const msg = String(data?.message || "未知错误");
  if (code === 41008 || /passcode|提取码/i.test(msg)) return "夸克分享提取码错误或缺失，请在链接后附带提取码";
  if (code === 41010 || code === 41011 || /失效|取消|not found/i.test(msg)) return "夸克分享链接已失效或被取消";
  if (code === 41004 || /login|登录|cookie|unauthorized/i.test(msg)) return "夸克 Cookie 已失效，请更新 quarkCookie";
  if (code === 32003 || /容量|space|quota/i.test(msg)) return "夸克网盘空间不足，无法转存";
  return `夸克接口错误 (${code || "unknown"}): ${msg}`;
}

async function fetchQuarkShareToken(pwdId, passcode, cookie) {
  const res = await quarkRequest(`${QUARK_SHARE_BASE}/share/sharepage/token?pr=ucpro&fr=pc`, {
    method: "POST",
    body: { pwd_id: pwdId, passcode: passcode || "" },
    cookie,
  });
  const stoken = String(res?.data?.stoken || "");
  if (!stoken) throw new Error("未能获取夸克分享 stoken，请检查链接或提取码");
  return { stoken, title: String(res?.data?.title || "") };
}

async function fetchQuarkShareTopItems(pwdId, stoken, cookie) {
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const qs = new URLSearchParams({
      pr: "ucpro",
      fr: "pc",
      pwd_id: pwdId,
      stoken,
      pdir_fid: "0",
      _page: String(page),
      _size: "100",
      _fetch_share: "1",
      _sort: "file_type:asc,updated_at:desc",
    });
    const res = await quarkRequest(`${QUARK_SHARE_BASE}/share/sharepage/detail?${qs.toString()}`, { cookie });
    const list = Array.isArray(res?.data?.list) ? res.data.list : [];
    items.push(...list);
    if (list.length < 100) break;
  }
  return items;
}

async function pollQuarkTask(taskId, cookie) {
  for (let retry = 0; retry < QUARK_TASK_POLL_MAX; retry++) {
    const qs = new URLSearchParams({
      pr: "ucpro",
      fr: "pc",
      task_id: taskId,
      retry_index: String(retry),
    });
    const res = await quarkRequest(`${QUARK_SHARE_BASE}/task?${qs.toString()}`, { cookie });
    const status = Number(res?.data?.status);
    if (status === 2) return res.data;
    if (status === 3) throw new Error(`夸克转存任务失败：${res?.data?.message || "未知原因"}`);
    await new Promise((done) => setTimeout(done, QUARK_TASK_POLL_INTERVAL_MS));
  }
  throw new Error("夸克转存任务等待超时");
}

async function listQuarkFolderItems(folderId, cookie) {
  const qs = new URLSearchParams({
    pr: "ucpro",
    fr: "pc",
    pdir_fid: String(folderId || "0"),
    _page: "1",
    _size: "200",
    _fetch_total: "1",
    _sort: "updated_at:desc",
  });
  const res = await quarkRequest(`${QUARK_DRIVE_BASE}/file/sort?${qs.toString()}`, { cookie });
  return Array.isArray(res?.data?.list) ? res.data.list : [];
}

// 自动把夸克分享转存到 OpenList 收件箱对应的夸克目录，再刷新 OpenList 展开其中的视频文件
export async function resolveQuarkShareToAlistItems(rawUrl, cfg = {}, { passcode = "" } = {}) {
  const parsed = parseQuarkShareUrl(rawUrl, passcode);
  if (!parsed) throw new Error("无效的夸克分享链接");

  const cookie = getQuarkCookie(cfg);
  if (!cookie) {
    throw new Error("未配置 quarkCookie，无法自动转存夸克分享链接（请在 server/config.json 填写 quarkCookie）");
  }
  const inboxUrl = getAlistInboxUrl(cfg);
  if (!inboxUrl) {
    throw new Error("未配置 alistInboxUrl，无法通过 OpenList 获取夸克转存后的下载链接");
  }

  const saveFolderId = getQuarkSaveFolderId(cfg) || "0";
  const { stoken, title } = await fetchQuarkShareToken(parsed.pwdId, parsed.passcode, cookie);
  const shareItems = await fetchQuarkShareTopItems(parsed.pwdId, stoken, cookie);
  if (!shareItems.length) throw new Error("夸克分享链接中没有可转存的文件");

  const fidList = shareItems.map((it) => it.fid).filter(Boolean);
  const fidTokenList = shareItems.map((it) => it.share_fid_token || "");

  const saveRes = await quarkRequest(`${QUARK_SHARE_BASE}/share/sharepage/save?pr=ucpro&fr=pc`, {
    method: "POST",
    body: {
      fid_list: fidList,
      fid_token_list: fidTokenList,
      to_pdir_fid: saveFolderId,
      pwd_id: parsed.pwdId,
      stoken,
      pdir_fid: "0",
      scene: "link",
    },
    cookie,
  });

  let taskData = saveRes?.data || {};
  if (taskData.task_id && !taskData.finish) {
    taskData = await pollQuarkTask(taskData.task_id, cookie);
  }

  const savedTopFids = Array.isArray(taskData?.save_as?.save_as_top_fids) ? taskData.save_as.save_as_top_fids : [];
  const driveItems = await listQuarkFolderItems(saveFolderId, cookie).catch(() => []);
  const byFid = new Map(driveItems.map((it) => [String(it.fid), it]));

  const savedTargets = [];
  if (savedTopFids.length) {
    for (const fid of savedTopFids) {
      const found = byFid.get(String(fid));
      if (found?.file_name) {
        savedTargets.push({ name: found.file_name, isDir: Boolean(found.dir), size: Number(found.size) || 0 });
      }
    }
  }
  if (!savedTargets.length) {
    for (const it of shareItems) {
      if (it?.file_name) {
        savedTargets.push({ name: it.file_name, isDir: Boolean(it.dir), size: Number(it.size) || 0 });
      }
    }
  }
  if (!savedTargets.length) throw new Error("夸克转存已完成，但未能定位转存后的目录或文件名");

  // 强制刷新 OpenList 收件箱根目录，让刚转存的目录/文件立即可见
  const authOpts = getAlistAuthOptions(cfg);
  const { base, path: inboxPath } = parseOpenListDirUrl(inboxUrl);
  const prefix = inboxPath === "/" ? "" : inboxPath.replace(/\/+$/, "");
  await openListList(base, inboxPath, authOpts, { refresh: true });

  const resolvedVideos = [];
  for (const target of savedTargets) {
    const targetPath = `${prefix}/${target.name}`;
    if (target.isDir) {
      const files = await expandOpenListPath(base, targetPath, authOpts, 0, [], { refresh: true });
      for (const f of files) {
        if (!DOWNLOAD_VIDEO_EXTS.has(extname(f.name || "").toLowerCase())) continue;
        resolvedVideos.push({
          url: buildPublicFileUrl(base, f.path, f.sign),
          name: f.name,
          size: f.size,
          sourcePath: f.path,
          alistBase: base,
          alistPath: f.path,
          fromInbox: true,
          quarkTitle: title,
        });
      }
    } else if (DOWNLOAD_VIDEO_EXTS.has(extname(target.name || "").toLowerCase())) {
      const info = await openListGet(base, targetPath, authOpts).catch(() => null);
      resolvedVideos.push({
        url: buildPublicFileUrl(base, targetPath, info?.sign || ""),
        name: target.name,
        size: Number(info?.size || target.size) || 0,
        sourcePath: targetPath,
        alistBase: base,
        alistPath: targetPath,
        fromInbox: true,
        quarkTitle: title,
      });
    }
  }

  if (!resolvedVideos.length) {
    throw new Error(`夸克分享「${title || parsed.pwdId}」已转存到网盘，但未发现支持的视频文件`);
  }
  return resolvedVideos;
}
