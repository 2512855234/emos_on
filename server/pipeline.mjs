import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";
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
import { readFileSync } from "node:fs";

const PIPELINE_FILE = join(DATA_DIR, "pipeline.json");
const PIPELINE_ITEMS_MAX = 1000;

export const identifier = createIdentifier(emosJson);

let pipeline = { status: "idle", items: [] };
let pipelineRunning = false;
let activeUploadController = null;
let currentUploadProgress = { itemId: "", progress: 0 };
let notifyFn = null;

export function setPipelineNotifier(fn) {
  notifyFn = typeof fn === "function" ? fn : null;
}

function emitNotify(payload) {
  if (!notifyFn) return;
  Promise.resolve(notifyFn(payload)).catch(() => {});
}

export function savePipeline() {
  try {
    if (pipeline.items.length > PIPELINE_ITEMS_MAX) {
      const done = pipeline.items.filter((i) => i.stage === "done");
      const rest = pipeline.items.filter((i) => i.stage !== "done");
      const keepDone = Math.max(0, PIPELINE_ITEMS_MAX - rest.length);
      pipeline.items = [...done.slice(-keepDone), ...rest];
    }
    writeJsonAtomic(PIPELINE_FILE, pipeline);
  } catch (e) {
    console.error("保存流水线失败:", e.message);
  }
}

export function restorePipeline() {
  try {
    if (!existsSync(PIPELINE_FILE)) return;
    const raw = JSON.parse(readFileSync(PIPELINE_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || !Array.isArray(raw.items)) return;
    for (const item of raw.items) {
      if (item.stage === "uploading") item.stage = "identified";
    }
    pipeline = {
      status: raw.status === "auth_required" ? "auth_required" : "idle",
      items: raw.items,
    };
    savePipeline();
    if (pipeline.status !== "auth_required") runPipeline();
  } catch (e) {
    console.error("恢复流水线失败:", e.message);
  }
}

export function addPipelineItem(relativePath, name) {
  const normalized = String(relativePath || "").replace(/\\/g, "/");
  const key = normalized.toLowerCase();
  if (!key) return null;
  const existing = pipeline.items.find((i) => i.relativePath.toLowerCase() === key && i.stage !== "done");
  if (existing) return existing;
  const item = {
    id: randomUUID(),
    relativePath: normalized,
    name: name || basename(normalized),
    stage: "pending_identify",
    target: null,
    error: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  pipeline.items.push(item);
  savePipeline();
  return item;
}

function setPipelineItemStage(item, stage, patch = {}) {
  Object.assign(item, patch, { stage, updatedAt: new Date().toISOString() });
  savePipeline();
}

export function getPipelinePublic() {
  const counts = { pending_identify: 0, identified: 0, uploading: 0, done: 0, needs_manual: 0, failed: 0 };
  for (const item of pipeline.items) {
    if (counts[item.stage] !== undefined) counts[item.stage]++;
  }
  const activeItem = pipeline.items.find((i) => i.stage === "uploading") || null;
  return {
    status: pipeline.status,
    counts,
    currentUpload: activeItem
      ? {
          id: activeItem.id,
          name: activeItem.name,
          progress: currentUploadProgress.itemId === activeItem.id ? currentUploadProgress.progress : 0,
        }
      : null,
    items: pipeline.items.map(({ id, relativePath, name, stage, target, error, updatedAt }) => ({
      id,
      relativePath,
      name,
      stage,
      target,
      error,
      updatedAt,
    })),
  };
}

export function getPipelineItemById(id) {
  return pipeline.items.find((i) => i.id === id) || null;
}

export function getManualPipelineItems() {
  return pipeline.items.filter((i) => i.stage === "needs_manual" || i.stage === "failed");
}

export function setManualTarget(id, { itemType, itemId, label = "手动指定" }) {
  const item = getPipelineItemById(id);
  if (!item) throw new Error("流水线项不存在");
  const type = String(itemType || "").toLowerCase();
  const numId = Number(itemId);
  if (!/^(?:vl|ve|vp)$/.test(type) || !Number.isFinite(numId) || numId <= 0) {
    throw new Error("上传目标无效（需为 vl-xxx / ve-xxx / vp-xxx）");
  }
  setPipelineItemStage(item, "identified", {
    target: { itemType: type, itemId: numId, label: String(label || "手动指定"), confidence: "manual" },
    error: "",
  });
  runPipeline();
  return item;
}

export function retryPipelineItem(id) {
  const item = getPipelineItemById(id);
  if (!item) throw new Error("流水线项不存在");
  if (item.stage === "uploading") throw new Error("该文件正在上传中");
  const nextStage = item.target ? "identified" : "pending_identify";
  setPipelineItemStage(item, nextStage, { error: "" });
  runPipeline();
  return item;
}

export function retryAllFailedPipelineItems() {
  let count = 0;
  for (const item of pipeline.items) {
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
    savePipeline();
    runPipeline();
  }
  return count;
}

export function renamePipelineItem(id, newName) {
  const item = getPipelineItemById(id);
  if (!item) throw new Error("流水线项不存在");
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

  const cfg = loadConfig();
  const { rootDir, fullPath } = resolveManagedDownloadFile(cfg, item.relativePath);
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
  setPipelineItemStage(item, "pending_identify", {
    relativePath: nextRel,
    name: basename(nextPath),
    target: null,
    error: "",
  });
  runPipeline();
  return item;
}

export function deletePipelineItem(id, { deleteFile = false } = {}) {
  const index = pipeline.items.findIndex((i) => i.id === id);
  if (index < 0) throw new Error("流水线项不存在");
  const item = pipeline.items[index];
  if (item.stage === "uploading") throw new Error("文件正在上传中，暂不能删除");
  let fileDeleted = false;
  if (deleteFile) {
    try {
      const cfg = loadConfig();
      const { fullPath } = resolveManagedDownloadFile(cfg, item.relativePath);
      if (existsSync(fullPath)) {
        unlinkSync(fullPath);
        fileDeleted = true;
      }
    } catch {
      /* 文件可能已不存在 */
    }
  }
  pipeline.items.splice(index, 1);
  savePipeline();
  return { item, fileDeleted };
}

export function clearDonePipelineItems() {
  const before = pipeline.items.length;
  pipeline.items = pipeline.items.filter((i) => i.stage !== "done");
  const removed = before - pipeline.items.length;
  if (removed) savePipeline();
  return removed;
}

function haltPipelineForAuth(message, uploadingItem = null) {
  // 认证失败时把当前 uploading 退回 identified，重新登录后即可自动续传，不卡死
  if (uploadingItem && uploadingItem.stage === "uploading") {
    Object.assign(uploadingItem, {
      stage: "identified",
      error: "等待重新登录后继续上传",
      updatedAt: new Date().toISOString(),
    });
  }
  pipeline.status = "auth_required";
  savePipeline();
  emitNotify({
    type: "auth_required",
    message: String(message || "认证已失效").slice(0, 200),
  });
}

export async function resumePipelineAfterAuth() {
  const cfg = loadConfig();
  const check = await runEmosSelfTest(cfg);
  if (!check.ok) return { ok: false, check };
  for (const item of pipeline.items) {
    if (item.stage === "uploading") item.stage = "identified";
  }
  pipeline.status = "idle";
  savePipeline();
  runPipeline();
  return { ok: true, check };
}

export function isPathUploadingInPipeline(relativePath) {
  const key = String(relativePath || "").replace(/\\/g, "/").toLowerCase();
  return pipeline.items.some((i) => i.stage === "uploading" && i.relativePath.toLowerCase() === key);
}

export async function runPipeline() {
  if (pipelineRunning) return;
  if (loadConfig().pipelineEnabled === false) return;
  if (pipeline.status === "auth_required") return;

  pipelineRunning = true;
  pipeline.status = "running";
  const batch = { success: 0, manual: 0, failed: 0 };

  try {
    while (true) {
      const cfg = loadConfig();
      if (cfg.pipelineEnabled === false) break;
      if (pipeline.status === "auth_required") break;

      const toIdentify = pipeline.items.find((i) => i.stage === "pending_identify");
      if (toIdentify) {
        try {
          const target = await identifier.identifyFile(cfg, toIdentify.relativePath || toIdentify.name);
          if (target) {
            setPipelineItemStage(toIdentify, "identified", { target, error: "" });
          } else {
            setPipelineItemStage(toIdentify, "needs_manual", { error: "未能自动识别上传目标" });
            batch.manual++;
          }
        } catch (e) {
          if (e?.authFailed) {
            haltPipelineForAuth(e.message);
            break;
          }
          setPipelineItemStage(toIdentify, "needs_manual", { error: e.message });
          batch.manual++;
        }
        continue;
      }

      const toUpload = pipeline.items.find((i) => i.stage === "identified");
      if (!toUpload) break;

      setPipelineItemStage(toUpload, "uploading", { error: "" });
      currentUploadProgress = { itemId: toUpload.id, progress: 0 };
      activeUploadController = new AbortController();

      try {
        const { fullPath } = resolveManagedDownloadFile(cfg, toUpload.relativePath);
        await uploadManagedFile(cfg, {
          fullPath,
          itemType: toUpload.target.itemType,
          itemId: toUpload.target.itemId,
          storage: cfg.pipelineStorage || FIXED_UPLOAD_STORAGE,
          deleteAfterSuccess: cfg.aria2DeleteAfterUpload !== false,
          signal: activeUploadController.signal,
          onProgress: (p) => {
            currentUploadProgress = { itemId: toUpload.id, progress: p };
          },
        });
        setPipelineItemStage(toUpload, "done", { error: "" });
        batch.success++;
      } catch (e) {
        if (e?.cancelled || activeUploadController?.signal?.aborted) {
          setPipelineItemStage(toUpload, "identified", { error: "服务退出，已退回队列" });
          break;
        }
        const message = String(e?.message || "上传失败");
        if (e?.authFailed || /401|403|登录|token/i.test(message)) {
          haltPipelineForAuth(message, toUpload);
          break;
        }
        setPipelineItemStage(toUpload, "failed", { error: message });
        batch.failed++;
      } finally {
        activeUploadController = null;
        currentUploadProgress = { itemId: "", progress: 0 };
      }
    }
  } finally {
    pipelineRunning = false;
    if (pipeline.status === "running") pipeline.status = "idle";
    savePipeline();
    if (batch.success || batch.manual || batch.failed) {
      emitNotify({ type: "batch_done", batch });
    }
  }
}

export function shutdownPipeline() {
  if (activeUploadController) {
    try {
      activeUploadController.abort();
    } catch {
      /* ignore */
    }
  }
  for (const item of pipeline.items) {
    if (item.stage === "uploading") item.stage = "identified";
  }
  if (pipeline.status === "running") pipeline.status = "idle";
  savePipeline();
}
