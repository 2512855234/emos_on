import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import {
  DATA_DIR,
  DOWNLOAD_VIDEO_EXTS,
  FIXED_UPLOAD_STORAGE,
  isInsideDirectory,
  loadConfig,
  resolveManagedDownloadFile,
  writeJsonAtomic,
} from "./config.mjs";
import { emosJson, runEmosSelfTest } from "./emos.mjs";
import { createIdentifier } from "./identify.mjs";
import { subtitleCompanionMoves } from "./rename.mjs";
import { uploadManagedFile } from "./upload.mjs";

const UPLOAD_QUEUE_FILE = join(DATA_DIR, "upload-queue.json");
const LEGACY_PIPELINE_FILE = join(DATA_DIR, "pipeline.json");
const UPLOAD_QUEUE_MAX = 1000;

export function createUploadQueueManager({
  queueFile = UPLOAD_QUEUE_FILE,
  legacyFile = LEGACY_PIPELINE_FILE,
  loadConfigFn = loadConfig,
  resolveFileFn = resolveManagedDownloadFile,
  identifierInstance = createIdentifier(emosJson),
  uploadFileFn = uploadManagedFile,
  selfTestFn = runEmosSelfTest,
} = {}) {
  const identifier = identifierInstance;
  let uploadQueue = { status: "idle", items: [] };
  let uploadQueueRunning = false;
  let activeUploadController = null;
  let currentUploadProgress = { itemId: "", progress: 0 };
  let notifyFn = null;

  function setUploadQueueNotifier(fn) {
    notifyFn = typeof fn === "function" ? fn : null;
  }

  function emitNotify(payload) {
    if (!notifyFn) return;
    Promise.resolve(notifyFn(payload)).catch(() => {});
  }

  function saveUploadQueue() {
    if (!queueFile) return;
    try {
      if (uploadQueue.items.length > UPLOAD_QUEUE_MAX) {
        const done = uploadQueue.items.filter((i) => i.stage === "done");
        const rest = uploadQueue.items.filter((i) => i.stage !== "done");
        const keepDone = Math.max(0, UPLOAD_QUEUE_MAX - rest.length);
        uploadQueue.items = [...done.slice(-keepDone), ...rest];
      }
      writeJsonAtomic(queueFile, uploadQueue);
    } catch (e) {
      console.error("保存自动上传队列失败:", e.message);
    }
  }

  function restoreUploadQueue() {
    try {
      const sourceFile =
        queueFile && existsSync(queueFile)
          ? queueFile
          : legacyFile && existsSync(legacyFile)
            ? legacyFile
            : "";
      if (!sourceFile) return;
      const raw = JSON.parse(readFileSync(sourceFile, "utf8").replace(/^\uFEFF/, ""));
      if (!raw || !Array.isArray(raw.items)) return;
      for (const item of raw.items) {
        if (item.stage === "uploading") item.stage = "identified";
      }
      uploadQueue = {
        status: raw.status === "auth_required" ? "auth_required" : "idle",
        items: raw.items,
      };
      saveUploadQueue();
      if (uploadQueue.status !== "auth_required") runUploadQueue();
    } catch (e) {
      console.error("恢复自动上传队列失败:", e.message);
    }
  }

  function addUploadQueueItem(relativePath, name, meta = {}) {
    const normalized = String(relativePath || "").replace(/\\/g, "/");
    const key = normalized.toLowerCase();
    if (!key) return null;
    const existing = uploadQueue.items.find((i) => i.relativePath.toLowerCase() === key && i.stage !== "done");
    if (existing) {
      if (meta && typeof meta === "object") {
        if (meta.sourcePath && !existing.sourcePath) existing.sourcePath = String(meta.sourcePath);
        if (meta.originalName && !existing.originalName) existing.originalName = String(meta.originalName);
        if (meta.quarkTitle && !existing.quarkTitle) existing.quarkTitle = String(meta.quarkTitle);
        if (Number(meta.tmdbId) > 0 && !existing.tmdbId) existing.tmdbId = Number(meta.tmdbId);
        if (meta.mediaType && !existing.mediaType) existing.mediaType = String(meta.mediaType);
        saveUploadQueue();
      }
      return existing;
    }
    const item = {
      id: randomUUID(),
      relativePath: normalized,
      name: name || basename(normalized),
      sourcePath: String(meta?.sourcePath || ""),
      originalName: String(meta?.originalName || ""),
      quarkTitle: String(meta?.quarkTitle || ""),
      tmdbId: Number(meta?.tmdbId) > 0 ? Number(meta.tmdbId) : null,
      mediaType: String(meta?.mediaType || ""),
      stage: "pending_identify",
      target: null,
      error: "",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    uploadQueue.items.push(item);
    saveUploadQueue();
    return item;
  }

  function setItemStage(item, stage, patch = {}) {
    Object.assign(item, patch, { stage, updatedAt: new Date().toISOString() });
    saveUploadQueue();
  }

  function getUploadQueuePublic() {
    const counts = { pending_identify: 0, identified: 0, uploading: 0, done: 0, needs_manual: 0, failed: 0 };
    for (const item of uploadQueue.items) {
      if (counts[item.stage] !== undefined) counts[item.stage]++;
    }
    const activeItem = uploadQueue.items.find((i) => i.stage === "uploading") || null;
    return {
      status: uploadQueue.status,
      counts,
      currentUpload: activeItem
        ? {
            id: activeItem.id,
            name: activeItem.name,
            progress: currentUploadProgress.itemId === activeItem.id ? currentUploadProgress.progress : 0,
          }
        : null,
      items: uploadQueue.items.map(({ id, relativePath, name, sourcePath, stage, target, error, updatedAt }) => ({
        id,
        relativePath,
        name,
        sourcePath: sourcePath || "",
        stage,
        target,
        error,
        updatedAt,
      })),
    };
  }

  function getUploadQueueItemById(id) {
    return uploadQueue.items.find((i) => i.id === id) || null;
  }

  function getManualUploadItems() {
    return uploadQueue.items.filter((i) => i.stage === "needs_manual" || i.stage === "failed");
  }

  function setManualUploadTarget(id, { itemType, itemId, label = "手动指定" }) {
    const item = getUploadQueueItemById(id);
    if (!item) throw new Error("队列项不存在");
    const type = String(itemType || "").toLowerCase();
    const numId = Number(itemId);
    if (!/^(?:vl|ve|vp)$/.test(type) || !Number.isFinite(numId) || numId <= 0) {
      throw new Error("上传目标无效（需为 vl-xxx / ve-xxx / vp-xxx）");
    }
    setItemStage(item, "identified", {
      target: { itemType: type, itemId: numId, label: String(label || "手动指定"), confidence: "manual" },
      error: "",
    });
    runUploadQueue();
    return item;
  }

  function retryUploadQueueItem(id) {
    const item = getUploadQueueItemById(id);
    if (!item) throw new Error("队列项不存在");
    if (item.stage === "uploading") throw new Error("该文件正在上传中");
    const nextStage = item.target ? "identified" : "pending_identify";
    setItemStage(item, nextStage, { error: "" });
    runUploadQueue();
    return item;
  }

  function retryAllFailedUploadItems() {
    let count = 0;
    for (const item of uploadQueue.items) {
      if (item.stage === "failed") {
        Object.assign(item, {
          stage: item.target ? "identified" : "pending_identify",
          error: "",
          updatedAt: new Date().toISOString(),
        });
        count++;
      }
    }
    if (count) {
      saveUploadQueue();
      runUploadQueue();
    }
    return count;
  }

  function renameUploadQueueItem(id, newName) {
    const item = getUploadQueueItemById(id);
    if (!item) throw new Error("队列项不存在");
    if (item.stage === "uploading") throw new Error("文件正在上传中，无法重命名");
    const cleanName = String(newName || "").trim();
    if (
      !cleanName ||
      cleanName === "." ||
      cleanName === ".." ||
      /[<>:"/\\|?*\x00-\x1F]/.test(cleanName) ||
      /[. ]$/.test(cleanName) ||
      cleanName.includes("..") ||
      basename(cleanName) !== cleanName
    ) {
      throw new Error("新文件名无效，只能填写纯文件名");
    }

    const cfg = loadConfigFn();
    const { rootDir, fullPath } = resolveFileFn(cfg, item.relativePath);
    const oldExt = extname(fullPath).toLowerCase();
    const finalName = extname(cleanName) ? cleanName : `${cleanName}${oldExt}`;
    if (!DOWNLOAD_VIDEO_EXTS.has(extname(finalName).toLowerCase()) || extname(finalName).toLowerCase() !== oldExt) {
      throw new Error(`必须保留原视频扩展名（${oldExt}）`);
    }

    const nextPath = resolve(dirname(fullPath), finalName);
    if (!isInsideDirectory(rootDir, nextPath)) throw new Error("目标路径无效");
    if (resolve(nextPath).toLowerCase() !== resolve(fullPath).toLowerCase()) {
      if (existsSync(nextPath)) throw new Error("目标文件名已存在");
      renameSync(fullPath, nextPath);
      if (cfg.aria2RenameSubtitle !== false) {
        try {
          const siblings = readdirSync(dirname(fullPath));
          for (const move of subtitleCompanionMoves(basename(fullPath), basename(nextPath), siblings)) {
            const src = join(dirname(fullPath), move.name);
            const dst = join(dirname(fullPath), move.next);
            if (!existsSync(dst)) renameSync(src, dst);
          }
        } catch {
          /* 字幕伴随改名失败不阻塞 */
        }
      }
    }

    const nextRel = relative(rootDir, nextPath).replace(/\\/g, "/");
    setItemStage(item, "pending_identify", {
      relativePath: nextRel,
      name: basename(nextPath),
      tmdbId: null,
      mediaType: "",
      target: null,
      error: "",
    });
    runUploadQueue();
    return item;
  }

  function deleteUploadQueueItem(id, { deleteFile = false } = {}) {
    const index = uploadQueue.items.findIndex((i) => i.id === id);
    if (index < 0) throw new Error("队列项不存在");
    const item = uploadQueue.items[index];
    if (item.stage === "uploading") throw new Error("文件正在上传中，暂不能删除");
    let fileDeleted = false;
    if (deleteFile) {
      try {
        const cfg = loadConfigFn();
        const { fullPath } = resolveFileFn(cfg, item.relativePath);
        if (existsSync(fullPath)) {
          unlinkSync(fullPath);
          fileDeleted = true;
        }
      } catch {
        /* 文件可能已不存在 */
      }
    }
    uploadQueue.items.splice(index, 1);
    saveUploadQueue();
    return { item, fileDeleted };
  }

  function clearDoneUploadItems() {
    const before = uploadQueue.items.length;
    uploadQueue.items = uploadQueue.items.filter((i) => i.stage !== "done");
    const removed = before - uploadQueue.items.length;
    if (removed) saveUploadQueue();
    return removed;
  }

  function haltUploadQueueForAuth(message, uploadingItem = null) {
    // 认证失败时把当前 uploading 退回 identified，重新登录后即可自动续传
    if (uploadingItem && uploadingItem.stage === "uploading") {
      Object.assign(uploadingItem, {
        stage: "identified",
        error: "等待重新登录后继续上传",
        updatedAt: new Date().toISOString(),
      });
    }
    uploadQueue.status = "auth_required";
    saveUploadQueue();
    emitNotify({
      type: "auth_required",
      message: String(message || "认证已失效").slice(0, 200),
    });
  }

  async function resumeUploadQueueAfterAuth() {
    const cfg = loadConfigFn();
    const check = await selfTestFn(cfg);
    if (!check.ok) return { ok: false, check };
    for (const item of uploadQueue.items) {
      if (item.stage === "uploading") item.stage = "identified";
    }
    uploadQueue.status = "idle";
    saveUploadQueue();
    runUploadQueue();
    return { ok: true, check };
  }

  async function runUploadQueue() {
    if (uploadQueueRunning) return;
    if (uploadQueue.status === "auth_required") return;

    uploadQueueRunning = true;
    uploadQueue.status = "running";
    const batch = { success: 0, manual: 0, failed: 0 };

    try {
      while (true) {
        const cfg = loadConfigFn();
        if (uploadQueue.status === "auth_required") break;

        const toIdentify = uploadQueue.items.find((i) => i.stage === "pending_identify");
        if (toIdentify) {
          try {
            const context = {
              sourcePath: toIdentify.sourcePath || "",
              originalName: toIdentify.originalName || "",
              quarkTitle: toIdentify.quarkTitle || "",
              tmdbId: toIdentify.tmdbId || null,
              mediaType: toIdentify.mediaType || "",
            };
            const { target, reason } = await identifier.identifyFileDetailed(
              cfg,
              toIdentify.relativePath || toIdentify.name,
              context
            );
            if (target) {
              setItemStage(toIdentify, "identified", { target, error: "" });
            } else {
              setItemStage(toIdentify, "needs_manual", { error: reason || "未能自动识别上传目标" });
              batch.manual++;
            }
          } catch (e) {
            if (e?.authFailed) {
              haltUploadQueueForAuth(e.message);
              break;
            }
            setItemStage(toIdentify, "needs_manual", { error: e.message });
            batch.manual++;
          }
          continue;
        }

        const toUpload = uploadQueue.items.find((i) => i.stage === "identified");
        if (!toUpload) break;

        setItemStage(toUpload, "uploading", { error: "" });
        currentUploadProgress = { itemId: toUpload.id, progress: 0 };
        activeUploadController = new AbortController();

        try {
          const { fullPath } = resolveFileFn(cfg, toUpload.relativePath);
          await uploadFileFn(cfg, {
            fullPath,
            itemType: toUpload.target.itemType,
            itemId: toUpload.target.itemId,
            storage: cfg.uploadStorage || cfg.pipelineStorage || FIXED_UPLOAD_STORAGE,
            deleteAfterSuccess: cfg.aria2DeleteAfterUpload !== false,
            signal: activeUploadController.signal,
            onProgress: (p) => {
              currentUploadProgress = { itemId: toUpload.id, progress: p };
            },
          });
          setItemStage(toUpload, "done", { error: "" });
          batch.success++;
        } catch (e) {
          if (e?.cancelled || activeUploadController?.signal?.aborted) {
            setItemStage(toUpload, "identified", { error: "服务退出，已退回队列" });
            break;
          }
          const message = String(e?.message || "上传失败");
          if (e?.authFailed || /401|403|登录|token/i.test(message)) {
            haltUploadQueueForAuth(message, toUpload);
            break;
          }
          setItemStage(toUpload, "failed", { error: message });
          batch.failed++;
        } finally {
          activeUploadController = null;
          currentUploadProgress = { itemId: "", progress: 0 };
        }
      }
    } finally {
      uploadQueueRunning = false;
      if (uploadQueue.status === "running") uploadQueue.status = "idle";
      saveUploadQueue();
      if (batch.success || batch.manual || batch.failed) {
        emitNotify({ type: "batch_done", batch });
      }
    }
  }

  function shutdownUploadQueue() {
    if (activeUploadController) {
      try {
        activeUploadController.abort();
      } catch {
        /* ignore */
      }
    }
    for (const item of uploadQueue.items) {
      if (item.stage === "uploading") item.stage = "identified";
    }
    if (uploadQueue.status === "running") uploadQueue.status = "idle";
    saveUploadQueue();
  }

  return {
    identifier,
    setUploadQueueNotifier,
    saveUploadQueue,
    restoreUploadQueue,
    addUploadQueueItem,
    getUploadQueuePublic,
    getUploadQueueItemById,
    getManualUploadItems,
    setManualUploadTarget,
    retryUploadQueueItem,
    retryAllFailedUploadItems,
    renameUploadQueueItem,
    deleteUploadQueueItem,
    clearDoneUploadItems,
    resumeUploadQueueAfterAuth,
    runUploadQueue,
    shutdownUploadQueue,
  };
}

const defaultManager = createUploadQueueManager();

export const identifier = defaultManager.identifier;
export const setUploadQueueNotifier = defaultManager.setUploadQueueNotifier;
export const saveUploadQueue = defaultManager.saveUploadQueue;
export const restoreUploadQueue = defaultManager.restoreUploadQueue;
export const addUploadQueueItem = defaultManager.addUploadQueueItem;
export const getUploadQueuePublic = defaultManager.getUploadQueuePublic;
export const getUploadQueueItemById = defaultManager.getUploadQueueItemById;
export const getManualUploadItems = defaultManager.getManualUploadItems;
export const setManualUploadTarget = defaultManager.setManualUploadTarget;
export const retryUploadQueueItem = defaultManager.retryUploadQueueItem;
export const retryAllFailedUploadItems = defaultManager.retryAllFailedUploadItems;
export const renameUploadQueueItem = defaultManager.renameUploadQueueItem;
export const deleteUploadQueueItem = defaultManager.deleteUploadQueueItem;
export const clearDoneUploadItems = defaultManager.clearDoneUploadItems;
export const resumeUploadQueueAfterAuth = defaultManager.resumeUploadQueueAfterAuth;
export const runUploadQueue = defaultManager.runUploadQueue;
export const shutdownUploadQueue = defaultManager.shutdownUploadQueue;
