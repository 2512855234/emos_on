import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  getBindHost,
  getListenPort,
  getPublicCallbackBaseUrl,
  loadConfig,
  saveAuthToken,
} from "./config.mjs";

const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const TOKEN_FIELD_NAMES = new Set(["token", "access_token", "auth", "authorization", "t", "session"]);

const sessions = new Map();
let httpServer = null;

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isSameOrigin(req) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (!raw) return {};
  if (ct.includes("application/json")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("无效 JSON 请求体");
    }
  }
  if (ct.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  return {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(html);
}

export function createLoginSession(cfg = loadConfig(), callbackBaseOverride = "") {
  if (!cfg.baseUrl || cfg.baseUrl.includes("你的emos地址")) {
    throw new Error("未配置 baseUrl，请先编辑 server/config.json");
  }
  const uuid = randomUUID();
  const timer = setTimeout(() => sessions.delete(uuid), SESSION_TTL_MS);
  timer.unref?.();
  sessions.set(uuid, { createdAt: Date.now(), timer });

  const callbackBase = String(callbackBaseOverride || getPublicCallbackBaseUrl(cfg)).replace(/\/+$/, "");
  const callbackUrl = `${callbackBase}/callback/${encodeURIComponent(uuid)}`;
  const loginUrl = new URL("/link", cfg.baseUrl);
  loginUrl.searchParams.set("uuid", uuid);
  loginUrl.searchParams.set("name", cfg.loginName || "EMOS工具");
  loginUrl.searchParams.set("url", callbackUrl);
  return { uuid, loginUrl: loginUrl.toString(), callbackUrl };
}

function consumeSession(uuid) {
  const entry = sessions.get(uuid);
  if (!entry) return false;
  clearTimeout(entry.timer);
  sessions.delete(uuid);
  return true;
}

export function renderCallbackPage(queryParams, uuidParam) {
  if (!uuidParam) {
    return `<!doctype html><meta charset="utf-8"><title>EMOS 登录回调</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#222}h2{color:#dc2626}</style>
<h2>缺少登录会话</h2>
<p>回调地址缺少 uuid，请回到 Telegram 重新发送 /login 获取新链接。</p>`;
  }
  const q = queryParams && typeof queryParams === "object" ? queryParams : {};
  const qKeys = Object.keys(q);
  const qTokenKey = qKeys.find((k) => TOKEN_FIELD_NAMES.has(k.toLowerCase()));
  const qToken = qTokenKey ? String(q[qTokenKey] || "") : "";
  return `<!doctype html><meta charset="utf-8"><title>EMOS 登录回调</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;color:#222}
  h2{color:#16a34a}.err{color:#dc2626}pre{background:#f4f4f5;padding:12px;border-radius:6px;white-space:pre-wrap;word-break:break-all;font-size:12px}
  .hidden{display:none}
</style>
<h2 id="t">正在处理登录…</h2>
<p id="m" class="hidden"></p>
<pre id="dbg" class="hidden"></pre>
<script>
  function extractToken(hash, search){
    const combined = (hash||"") + " " + (search||"");
    const m = combined.match(/[?&#]?token=([^&\\s]+)/);
    if (m) return m[1];
    const m2 = combined.match(/[?&#]?access_token=([^&\\s]+)/);
    return m2 ? m2[1] : "";
  }
  (async function(){
    const fromServer = ${safeJsonForScript(qToken)};
    const fromHash = extractToken(location.hash, location.search);
    const token = fromServer || fromHash;
    const uuid = ${safeJsonForScript(String(uuidParam))};
    const dbg = document.getElementById("dbg");
    const t = document.getElementById("t");
    const m = document.getElementById("m");
    if(!token){
      t.textContent = "未识别到 token";
      t.className = "err";
      dbg.classList.remove("hidden");
      dbg.textContent = "location:\\n" + location.href + "\\n\\nserver keys: " + ${safeJsonForScript(qKeys)};
      return;
    }
    try{
      const r = await fetch("/callback/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, uuid })
      });
      const d = await r.json();
      if(d.ok){
        history.replaceState(null, "", "/callback/done");
        t.textContent = "登录成功";
        m.textContent = "Token 已保存到服务端，可关闭此页面并返回 Telegram。";
        m.classList.remove("hidden");
        setTimeout(() => window.close(), 1500);
      } else {
        t.textContent = "保存失败";
        t.className = "err";
        m.textContent = d.error || "登录会话已失效，请在 Telegram 重新发送 /login";
        m.classList.remove("hidden");
      }
    } catch(e) {
      t.textContent = "网络错误: " + e;
      t.className = "err";
    }
  })();
</script>`;
}

export function startCallbackServer({ onTokenSaved } = {}) {
  const cfg = loadConfig();
  const host = getBindHost(cfg);
  const port = getListenPort(cfg);

  httpServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && pathname === "/healthz") {
        return sendJson(res, 200, { ok: true });
      }

      if (method === "GET" && pathname === "/callback/done") {
        return sendHtml(
          res,
          200,
          `<!doctype html><meta charset="utf-8"><title>EMOS 登录完成</title><body style="font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px"><h2 style="color:#16a34a">登录已完成</h2><p>Token 已保存，可以关闭此页面并返回 Telegram。</p></body>`
        );
      }

      if ((method === "GET" || method === "POST") && (pathname === "/callback" || pathname.startsWith("/callback/"))) {
        if (method === "POST" && pathname === "/callback/token") {
          if (!isSameOrigin(req)) return sendJson(res, 403, { ok: false, error: "跨站请求被拒绝" });
          const body = await readBody(req);
          const token = String(body.token || "").trim();
          const uuid = String(body.uuid || "").trim();
          if (!token) return sendJson(res, 400, { ok: false, error: "token 为空" });
          if (!uuid || !consumeSession(uuid)) {
            return sendJson(res, 403, { ok: false, error: "登录会话已失效或不存在，请重新发送 /login" });
          }
          saveAuthToken(token);
          Promise.resolve(onTokenSaved?.("callback")).catch(() => {});
          return sendJson(res, 200, { ok: true });
        }

        const uuidFromPath = pathname.startsWith("/callback/") ? decodeURIComponent(pathname.slice("/callback/".length)) : "";
        const body = method === "POST" ? await readBody(req).catch(() => ({})) : {};
        const queryObj = Object.fromEntries(url.searchParams.entries());
        const merged = { ...queryObj, ...body };
        const uuid = uuidFromPath || String(merged.uuid || "");
        return sendHtml(res, 200, renderCallbackPage(merged, uuid));
      }

      return sendJson(res, 404, { error: "Not Found" });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message || "Bad Request" });
    }
  });

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener("error", reject);
      resolve({ host, port });
    });
  });
}

export function stopCallbackServer() {
  for (const { timer } of sessions.values()) clearTimeout(timer);
  sessions.clear();
  if (!httpServer) return Promise.resolve();
  const srv = httpServer;
  httpServer = null;
  return new Promise((resolve) => {
    srv.close(() => resolve());
    srv.closeAllConnections?.();
  });
}
