import { createReadStream, existsSync, statSync, unlinkSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { AUTO_UPLOAD_STORAGES, FIXED_UPLOAD_STORAGE } from "./config.mjs";
import { emosJson } from "./emos.mjs";

const MULTIPART_CHUNK_MB = 50;
const MULTIPART_MAX_ATTEMPTS = 5;
const TUS_CHUNK_BYTES = 8 * 1024 * 1024;
const TUS_MAX_ATTEMPTS = 3;
const PART_TIMEOUT_MS = 5 * 60 * 1000;
const DIRECT_TIMEOUT_MS = 60 * 60 * 1000;

const VIDEO_MIME_TYPES = {
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  webm: "video/webm",
  m4v: "video/x-m4v",
  ts: "video/mp2t",
  m2ts: "video/mp2t",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
};

function combineSignal(timeoutMs, externalSignal) {
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  if (timeoutSignal && externalSignal) return AbortSignal.any([timeoutSignal, externalSignal]);
  return externalSignal || timeoutSignal || undefined;
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    const err = new Error("上传已取消");
    err.cancelled = true;
    throw err;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function sleepWithSignal(ms, signal) {
  if (signal?.aborted) assertNotAborted(signal);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("上传已取消");
      err.cancelled = true;
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isStorageUnavailableMessage(message) {
  return /暂无.*(?:储存|存储)空间|(?:储存|存储).*空间.*可用|no available storage|storage.*unavailable/i.test(
    String(message || "")
  );
}

export function getUploadTokenFields(raw) {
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

export function pickMultipartPartSize(rawSize, fallback = MULTIPART_CHUNK_MB * 1024 * 1024) {
  if (rawSize && typeof rawSize === "object") {
    const min = Number(rawSize.min) || 0;
    const max = Number(rawSize.max) || Infinity;
    return Math.max(min, Math.min(fallback, max));
  }
  const n = Number(rawSize);
  return n > 0 ? n : fallback;
}

async function getUploadToken(cfg, { storage = FIXED_UPLOAD_STORAGE, fileName, fileSize, fileType, signal }) {
  const requested = String(storage || "auto").toLowerCase();
  const candidates = requested === "auto" ? AUTO_UPLOAD_STORAGES : [requested];
  let lastError = null;
  for (const candidate of candidates) {
    assertNotAborted(signal);
    try {
      const raw = await emosJson(cfg, "/api/upload/getUploadToken", {
        method: "POST",
        baseUrl: cfg.uploadApiBaseUrl || cfg.apiBaseUrl || "https://api.emos.best",
        body: {
          type: "video",
          file_type: fileType,
          file_name: fileName,
          file_size: fileSize,
          file_storage: candidate,
        },
        signal,
      });
      const fields = getUploadTokenFields(raw);
      if (fields.fileId && (fields.uploadType === "multipart" || fields.uploadUrl)) return fields;
      lastError = new Error("上传凭证响应不完整");
    } catch (error) {
      lastError = error;
      if (!isStorageUnavailableMessage(error.message)) throw error;
    }
  }
  throw lastError || new Error("暂无可用存储空间");
}

async function uploadDirect({ fullPath, stat, uploadUrl, uploadType, fileType, onProgress, signal }) {
  assertNotAborted(signal);
  const headers = {
    "Content-Type": fileType || "application/octet-stream",
    "Content-Length": String(stat.size),
  };
  if (uploadType === "onedrive") {
    headers["Content-Range"] = `bytes 0-${Math.max(0, stat.size - 1)}/${stat.size}`;
  }
  const stream = createReadStream(fullPath);
  const onAbort = () => stream.destroy(new Error("上传已取消"));
  signal?.addEventListener("abort", onAbort, { once: true });
  let sent = 0;
  stream.on("data", (chunk) => {
    sent += chunk.length;
    onProgress?.(stat.size ? Math.round((sent / stat.size) * 100) : 100);
  });
  try {
    const response = await fetch(uploadUrl, {
      method: "PUT",
      headers,
      body: stream,
      duplex: "half",
      signal: combineSignal(DIRECT_TIMEOUT_MS, signal),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(text || `${uploadType} 直传失败: HTTP ${response.status}`);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stream.destroy();
  }
}

async function uploadMultipart(cfg, { fullPath, stat, token, onProgress, signal }) {
  const fileId = token.fileId;
  const partSize = pickMultipartPartSize(token.multipartSize);
  const numChunks = Math.max(1, Math.ceil(stat.size / partSize));
  const apiBase = cfg.uploadApiBaseUrl || cfg.apiBaseUrl || "https://api.emos.best";
  const rawPresigns = await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/presign`, {
    method: "POST",
    baseUrl: apiBase,
    body: { number: numChunks },
    signal,
  });
  const presigns = Array.isArray(rawPresigns)
    ? rawPresigns
    : rawPresigns?.data && Array.isArray(rawPresigns.data)
      ? rawPresigns.data
      : [];
  if (!presigns.length) throw new Error("获取分片预签名地址失败");

  const handle = await openFile(fullPath, "r");
  const parts = [];
  let sent = 0;
  try {
    for (let i = 0; i < presigns.length; i++) {
      assertNotAborted(signal);
      const item = presigns[i];
      const number = Number(item.number) || i + 1;
      const start = (number - 1) * partSize;
      const size = Math.min(partSize, stat.size - start);
      if (size <= 0) continue;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, start);
      if (!bytesRead) throw new Error(`读取分片 ${number} 失败`);
      const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      const url = item.upload_url || item.url || "";
      if (!url) throw new Error(`分片 ${number} 缺少上传地址`);

      let etag = "";
      let lastError = null;
      for (let attempt = 1; attempt <= MULTIPART_MAX_ATTEMPTS; attempt++) {
        assertNotAborted(signal);
        try {
          const response = await fetch(url, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: chunk,
            signal: combineSignal(PART_TIMEOUT_MS, signal),
          });
          if (!response.ok) {
            const text = await response.text().catch(() => "");
            const err = new Error(text || `分片 ${number} 上传失败: HTTP ${response.status}`);
            if (!isRetryableStatus(response.status)) throw err;
            lastError = err;
          } else {
            etag = (response.headers.get("etag") || "").replace(/^"|"$/g, "");
            if (!etag) throw new Error(`分片 ${number} 未返回 ETag`);
            lastError = null;
            break;
          }
        } catch (err) {
          if (signal?.aborted || err?.cancelled) throw err;
          lastError = err;
        }
        if (attempt < MULTIPART_MAX_ATTEMPTS) {
          await sleepWithSignal(1000 * Math.pow(2, attempt - 1), signal);
        }
      }
      if (lastError) throw lastError;

      parts.push({ number, etag });
      sent += chunk.length;
      onProgress?.(stat.size ? Math.round((sent / stat.size) * 100) : 100);
    }
  } finally {
    await handle.close();
  }

  assertNotAborted(signal);
  await emosJson(cfg, `/api/upload/multipart/${encodeURIComponent(fileId)}/complete`, {
    method: "POST",
    baseUrl: apiBase,
    body: { parts },
    signal,
  });
  return fileId;
}

async function uploadTus({ fullPath, stat, token, onProgress, signal }) {
  const target = token.uploadUrl.replace(/\/+$/, "") + "/" + token.fileId;
  const handle = await openFile(fullPath, "r");
  let offset = 0;
  try {
    while (offset < stat.size) {
      assertNotAborted(signal);
      const size = Math.min(TUS_CHUNK_BYTES, stat.size - offset);
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, offset);
      if (!bytesRead) throw new Error("读取本地视频文件失败");
      const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);

      let lastError = null;
      for (let attempt = 1; attempt <= TUS_MAX_ATTEMPTS; attempt++) {
        assertNotAborted(signal);
        try {
          const response = await fetch(target, {
            method: "PATCH",
            headers: {
              "Upload-Offset": String(offset),
              "Content-Type": "application/offset+octet-stream",
              "Tus-Resumable": "1.0.0",
            },
            body: chunk,
            signal: combineSignal(PART_TIMEOUT_MS, signal),
          });
          if (!response.ok) {
            const text = await response.text().catch(() => "");
            const err = new Error(text || `TUS 分片上传失败: HTTP ${response.status}`);
            if (!isRetryableStatus(response.status)) throw err;
            lastError = err;
          } else {
            lastError = null;
            break;
          }
        } catch (err) {
          if (signal?.aborted || err?.cancelled) throw err;
          lastError = err;
        }
        if (attempt < TUS_MAX_ATTEMPTS) {
          await sleepWithSignal(1000 * attempt, signal);
        }
      }
      if (lastError) throw lastError;

      offset += bytesRead;
      onProgress?.(stat.size ? Math.round((offset / stat.size) * 100) : 100);
    }
  } finally {
    await handle.close();
  }
}

export async function uploadManagedFile(
  cfg,
  { fullPath, itemType, itemId, storage, deleteAfterSuccess = true, onProgress, signal }
) {
  assertNotAborted(signal);
  const stat = statSync(fullPath);
  const fileName = basename(fullPath);
  const extension = extname(fileName).slice(1).toLowerCase();
  const fileType = VIDEO_MIME_TYPES[extension] || "application/octet-stream";

  const token = await getUploadToken(cfg, {
    storage: storage || cfg.uploadStorage || cfg.pipelineStorage || FIXED_UPLOAD_STORAGE,
    fileName,
    fileSize: stat.size,
    fileType,
    signal,
  });

  if (token.uploadType === "multipart") {
    await uploadMultipart(cfg, { fullPath, stat, token, onProgress, signal });
  } else if (token.uploadType === "onedrive" || token.uploadType === "r2") {
    await uploadDirect({ fullPath, stat, uploadUrl: token.uploadUrl, uploadType: token.uploadType, fileType, onProgress, signal });
  } else {
    await uploadTus({ fullPath, stat, token, onProgress, signal });
  }

  assertNotAborted(signal);
  try {
    await emosJson(cfg, "/api/upload/video/save", {
      method: "POST",
      baseUrl: cfg.uploadApiBaseUrl || cfg.apiBaseUrl || "https://api.emos.best",
      body: { item_type: itemType, item_id: itemId, file_id: token.fileId },
      signal,
    });
  } catch (saveError) {
    if (!/已存在|已上传|之前上传|重复/i.test(String(saveError?.message || ""))) {
      throw saveError;
    }
  }

  let deleted = false;
  if (deleteAfterSuccess && existsSync(fullPath)) {
    try {
      unlinkSync(fullPath);
      deleted = true;
    } catch {
      /* 删除失败不影响已完成的上传记录 */
    }
  }

  onProgress?.(100);
  return { fileId: token.fileId, deleted };
}
