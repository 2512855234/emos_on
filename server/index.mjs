import { startCallbackServer, stopCallbackServer } from "./callback.mjs";
import { loadConfig, migrateLegacyToken } from "./config.mjs";
import {
  restoreDownloadQueue,
  setOnDownloadedFilesHook,
  setOnInboxSyncedHook,
  shutdownDownloader,
  startAlistInboxPoller,
} from "./downloader.mjs";
import { runEmosSelfTest } from "./emos.mjs";
import {
  notifyInboxSynced,
  notifyTelegram,
  notifyUploadQueueEvent,
  startTelegramPolling,
  stopTelegramPolling,
} from "./telegram.mjs";
import {
  addUploadQueueItem,
  restoreUploadQueue,
  resumeUploadQueueAfterAuth,
  runUploadQueue,
  setUploadQueueNotifier,
  shutdownUploadQueue,
} from "./upload-queue.mjs";

migrateLegacyToken();

// 下载完成后自动加入上传队列（重命名/补全已在下载完成后执行 → 自动识别 → 串行上传 → 清理）
setOnDownloadedFilesHook((files) => {
  for (const file of files) {
    addUploadQueueItem(file.relativePath, file.name, file);
  }
  runUploadQueue();
});

// 队列事件（批次完成 / 认证失效）与收件箱同步推送到 Telegram 白名单用户
setUploadQueueNotifier(notifyUploadQueueEvent);
setOnInboxSyncedHook(notifyInboxSynced);

const cfg = loadConfig();

const { host, port } = await startCallbackServer({
  onTokenSaved: async () => {
    const res = await resumeUploadQueueAfterAuth();
    const freshCfg = loadConfig();
    if (res.ok) {
      await notifyTelegram(freshCfg, `✅ 快捷登录成功，EMOS 连通自检通过（${res.check.host}），自动队列已恢复。`);
    } else {
      await notifyTelegram(freshCfg, `⚠️ 快捷登录已保存 Token，但自检未通过：${res.check.message}`);
    }
  },
});

console.log(`EMOS 服务端已启动（仅登录回调 HTTP）：http://${host}:${port}/callback`);
if (!cfg.baseUrl || cfg.baseUrl.includes("你的emos地址")) {
  console.log("⚠ 请先编辑 server/config.json 填入 baseUrl");
}

restoreDownloadQueue();
restoreUploadQueue();
startAlistInboxPoller();

if (cfg.telegramPollingEnabled && cfg.telegramBotToken) {
  startTelegramPolling();
  console.log("Telegram Bot 长轮询已启动");
} else {
  console.log("⚠ Telegram Bot 未启用或未配置 telegramBotToken（请在 server/config.json 中配置）");
}

runEmosSelfTest(cfg).then((r) => {
  console.log("EMOS 自检:", r.ok ? `通过 · ${r.host}` : `失败 · ${r.message}`);
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在优雅退出…`);
  stopTelegramPolling();
  shutdownUploadQueue();
  shutdownDownloader();
  await stopCallbackServer().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
