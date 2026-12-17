import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandOpenListPath, isAlistShareUrl, isQbittorrentLink, normalizeAlistHeaders, normalizeDirectLinks } from "../server/alist.mjs";
import { createLoginSession, renderCallbackPage, startCallbackServer, stopCallbackServer } from "../server/callback.mjs";
import { buildAria2DownloadOptions, findDownloadedVideoPaths } from "../server/downloader.mjs";
import { enrichMediaMetadata } from "../server/enrich.mjs";
import { createIdentifier } from "../server/identify.mjs";
import { isQuarkShareUrl, parseQuarkShareUrl, preprocessDownloadInput } from "../server/quark.mjs";
import { suggestMediaRename } from "../server/rename.mjs";
import { createUploadQueueManager, getUploadQueuePublic } from "../server/upload-queue.mjs";
import { notifyUploadQueueEvent } from "../server/telegram.mjs";

let failed = 0;
function check(title, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + title + "\n      得到: " + JSON.stringify(actual) + "\n      期望: " + JSON.stringify(expected));
}

// 1. 链接路由判断（aria2 / AList / qBittorrent）
check("qBittorrent 识别 magnet", isQbittorrentLink("magnet:?xt=urn:btih:1234567890abcdef&dn=Show"), true);
check("qBittorrent 识别 .torrent", isQbittorrentLink("https://pt.example.com/dl/123.torrent"), true);
check("qBittorrent 识别 passkey 链接", isQbittorrentLink("https://pt.example.com/download.php?id=1&passkey=abc"), true);
check("普通 mp4 直链不走 qBittorrent", isQbittorrentLink("https://cdn.example.com/video/s01e01.mp4"), false);
check("AList /s/ 分享识别", isAlistShareUrl("https://alist.example.com/s/abc123"), true);
check("夸克 /s/ 分享不误判为 AList", isAlistShareUrl("https://pan.quark.cn/s/dce28008c90b"), false);
check("夸克 /s/ 分享识别", isQuarkShareUrl("https://pan.quark.cn/s/dce28008c90b"), true);
check("夸克分享文案提取链接与提取码", preprocessDownloadInput("我用夸克网盘给你分享了「测试」，链接：https://pan.quark.cn/s/dce28008c90b 提取码：ab12"), "https://pan.quark.cn/s/dce28008c90b?pwd=ab12");
const parsedQuark = parseQuarkShareUrl("https://pan.quark.cn/s/dce28008c90b?pwd=xy89");
check("夸克链接解析 pwdId 与提取码", `${parsedQuark?.pwdId}:${parsedQuark?.passcode}`, "dce28008c90b:xy89");
const quarkExpanded = await normalizeDirectLinks("https://pan.quark.cn/s/dce28008c90b", {
  resolveQuarkShare: async () => [
    {
      url: "http://127.0.0.1:5244/d/%E5%A4%B8%E5%85%8B/test.mkv",
      name: "test.mkv",
      size: 12345,
      sourcePath: "/夸克/test.mkv",
      alistBase: "http://127.0.0.1:5244",
      alistPath: "/夸克/test.mkv",
      fromInbox: true,
    },
  ],
});
check("夸克分享经 normalizeDirectLinks 展开并标记 fromInbox", quarkExpanded.length === 1 && quarkExpanded[0].fromInbox === true, true);
check("AList 多级目录识别", isAlistShareUrl("https://alist.example.com/quark_DL/剧集/第一季"), true);
check("直链 .mp4 不识别为 AList 目录", isAlistShareUrl("https://alist.example.com/d/剧集/01.mp4"), false);
check("PT .torrent 不识别为 AList 目录", isAlistShareUrl("https://pt.example.com/files/test.torrent"), false);

// 2. 回调页 XSS 防护 + 会话生成
const xssHtml = renderCallbackPage({ token: "</script><script>alert(1)</script>" }, "test-uuid</script>");
check("回调页转义 </script> 防止 XSS", xssHtml.includes("</script><script>alert(1)"), false);
const sess = createLoginSession({ baseUrl: "https://emos.best", loginName: "EMOS" }, "https://cb.example.com");
check("快捷登录回调地址含 /callback/<uuid>", sess.callbackUrl.startsWith("https://cb.example.com/callback/"), true);

// 3. qBittorrent 整季多视频扫描（过滤小体积 sample）
const tmpDir = mkdtempSync(join(tmpdir(), "emos-check-"));
try {
  writeFileSync(join(tmpDir, "S01E01.mkv"), Buffer.alloc(6 * 1024 * 1024));
  writeFileSync(join(tmpDir, "S01E02.mkv"), Buffer.alloc(6 * 1024 * 1024));
  writeFileSync(join(tmpDir, "sample.mp4"), Buffer.alloc(1024));
  const found = findDownloadedVideoPaths(tmpDir);
  check("整季种子扫描返回 2 个正片并过滤 sample", found.length, 2);
  check("整季扫描按集号升序", found[0].endsWith("S01E01.mkv") && found[1].endsWith("S01E02.mkv"), true);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 4. TMDb 语言读取 aria2RenameLanguage 与 tmdbId/年份返回（拦截 global.fetch 验证请求参数）
const origFetch = globalThis.fetch;
let capturedLang = "";
let capturedYear = "";
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  capturedLang = u.searchParams.get("language") || "";
  if (u.pathname.endsWith("/search/movie")) {
    capturedYear = u.searchParams.get("year") || "";
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          { id: 1483525, title: "可能的爱", original_title: "가능한 사랑", release_date: "2026-09-23", vote_count: 0 },
          { id: 999, title: "Other Love", original_title: "Other Love", release_date: "2010-01-01", vote_count: 200 },
        ],
      }),
    };
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({ results: [{ id: 1, name: "Show EN", first_air_date: "2024-01-01", vote_count: 10 }] }),
  };
};
try {
  const tvEnriched = await enrichMediaMetadata(
    { tmdbApiKey: "dummy-key", aria2RenameLanguage: "en-US" },
    { searchTitle: "Show EN", season: 1, episode: 1 }
  );
  check("TMDb 补全正确读取 aria2RenameLanguage", capturedLang, "en-US");
  check("TMDb 剧集补全返回 tmdbId 与 mediaType", `${tvEnriched?.mediaType}:${tvEnriched?.tmdbId}`, "tv:1");

  const movieEnriched = await enrichMediaMetadata(
    { tmdbApiKey: "dummy-key", aria2RenameLanguage: "zh-CN" },
    { searchTitle: "Possible Love", year: 2026 }
  );
  check("TMDb 电影补全透传 year 并优先命中同年影片", `${capturedYear}:${movieEnriched?.tmdbId}:${movieEnriched?.name}`, "2026:1483525:可能的爱");
} finally {
  globalThis.fetch = origFetch;
}

// 5. 极简回调 HTTP 服务冒烟（仅监听 127.0.0.1 随机高位端口）
process.env.HOST = "127.0.0.1";
process.env.EMOS_PORT = "38912";
try {
  const { host, port } = await startCallbackServer();
  const base = `http://${host}:${port}`;
  const health = await fetch(`${base}/healthz`);
  check("回调服务 /healthz 返回 200", health.status, 200);
  const root404 = await fetch(`${base}/`);
  check("回调服务根路径 / 返回 404（无 WebUI）", root404.status, 404);
  const badToken = await fetch(`${base}/callback/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "abc", uuid: "invalid-uuid" }),
  });
  check("无效 uuid 提交 token 返回 403", badToken.status, 403);
  const crossOrigin = await fetch(`${base}/callback/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
    body: JSON.stringify({ token: "abc", uuid: "invalid-uuid" }),
  });
  check("跨站提交 token 返回 403", crossOrigin.status, 403);
} finally {
  await stopCallbackServer();
}

// 6. AList Header 透传 & 夸克并发保护
const normHeaders = normalizeAlistHeaders({ Referer: ["https://pan.quark.cn/"], Cookie: "__puus=test" });
check("AList Header 规整化数组与字符串", normHeaders.length, 2);
const quarkOpts = buildAria2DownloadOptions("/downloads/01.mkv", "https://dl-c-zb-u.drive.quark.cn/file", ["Cookie: __puus=abc"], { aria2QuarkSplit: 6 });
check("夸克直链自动应用 aria2QuarkSplit", quarkOpts.split, "6");
check("夸克直链自动补全 Referer 且保留 Cookie", quarkOpts.header.some((h) => h.startsWith("Referer:")) && quarkOpts.header.some((h) => h.startsWith("Cookie:")), true);
const proxyQuarkOpts = buildAria2DownloadOptions("/downloads/01.mkv", "http://127.0.0.1:5244/p/quark/01.mkv", [], { aria2QuarkSplit: 6 }, { isQuark: true });
check("OpenList 代理的夸克直链同样应用 aria2QuarkSplit", proxyQuarkOpts.split, "6");
const normalOpts = buildAria2DownloadOptions("/downloads/01.mkv", "https://cdn.example.com/01.mkv", [], {});
check("普通直链保持 16 并发", normalOpts.split, "16");

// 7. 自动上传队列与 Telegram 模块导出检查
check("getUploadQueuePublic 返回标准状态结构", typeof getUploadQueuePublic()?.counts?.uploading, "number");
check("notifyUploadQueueEvent 可调用", typeof notifyUploadQueueEvent, "function");

// 8. OpenList 多集目录自然数字排序（防止 10.mp4 排在 2.mp4 之前）
const origFetchSort = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === "/api/fs/list") {
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          code: 200,
          data: {
            total: 3,
            content: [
              { name: "10.mp4", is_dir: false, size: 100 },
              { name: "2.mp4", is_dir: false, size: 100 },
              { name: "1.mp4", is_dir: false, size: 100 },
            ],
          },
        }),
    };
  }
  throw new Error("unexpected fetch " + url);
};
try {
  const sorted = await expandOpenListPath("http://openlist.local", "/收件箱/中央情报局 S02", { token: "tok" });
  check("OpenList 多集展开按自然数字升序", sorted.map((f) => f.name).join(","), "1.mp4,2.mp4,10.mp4");
} finally {
  globalThis.fetch = origFetchSort;
}

// 9. 多集自动上传队列全流程状态机测试（隔离临时目录，不污染真实队列文件）
const qTmpDir = mkdtempSync(join(tmpdir(), "emos-queue-check-"));
try {
  const qFile = join(qTmpDir, "upload-queue.json");
  const dlDir = join(qTmpDir, "downloads");
  let authBroken = false;
  const uploadedTargets = [];
  const events = [];

  const mockEmosQueue = async (_cfg, path) => {
    if (authBroken) {
      const err = new Error("HTTP 401");
      err.authFailed = true;
      throw err;
    }
    const u = new URL(path, "https://api.emos.best");
    if (u.pathname === "/api/video/list" && u.searchParams.get("title") === "中央情报局") {
      return {
        items: [{ video_id: 90200, video_type: "tv", video_title: "中央情报局", video_date_air: "2024-11-29" }],
      };
    }
    if (u.pathname === "/api/video/90200/episode") {
      // 模拟 EMOS 仅收录 S02E01..E09，缺第 10 集，验证缺集进入 needs_manual 且不阻塞其余 9 集
      return Array.from({ length: 9 }, (_, i) => ({
        item_id: `ve-${70001 + i}`,
        season_number: 2,
        episode_number: i + 1,
      }));
    }
    return { items: [] };
  };

  const qm = createUploadQueueManager({
    queueFile: qFile,
    legacyFile: "",
    loadConfigFn: () => ({ aria2DeleteAfterUpload: true, uploadStorage: "zn_r2_upload" }),
    resolveFileFn: (_cfg, rel) => ({ rootDir: dlDir, fullPath: join(dlDir, rel) }),
    identifierInstance: createIdentifier(mockEmosQueue),
    uploadFileFn: async (_cfg, opts) => {
      opts.onProgress?.(50);
      opts.onProgress?.(100);
      uploadedTargets.push(`${opts.itemType}-${opts.itemId}`);
    },
    selfTestFn: async () => ({ ok: !authBroken, host: "https://api.emos.best", message: authBroken ? "401" : "连通正常" }),
  });
  qm.setUploadQueueNotifier((ev) => events.push(ev));

  // 模拟夸克 10 集分享「中央情报局 S02/01.mp4..10.mp4」重命名后入队
  for (let ep = 1; ep <= 10; ep++) {
    const num = String(ep).padStart(2, "0");
    const sourcePath = `/夸克/收件箱/中央情报局 S02/${num}.mp4`;
    const renamed = suggestMediaRename(join(dlDir, `${num}.mp4`), dlDir, sourcePath, "compact", {
      extraHints: ["中央情报局 S02"],
    }).suggestedName;
    qm.addUploadQueueItem(renamed, renamed, {
      sourcePath,
      originalName: `${num}.mp4`,
      quarkTitle: "中央情报局 S02",
    });
  }

  // 先模拟 401 认证失效：队列应立刻暂停为 auth_required，且所有 10 集安全保留在 pending_identify
  authBroken = true;
  await qm.runUploadQueue();
  const pausedState = qm.getUploadQueuePublic();
  check("多集上传队列遇 401 暂停为 auth_required", pausedState.status, "auth_required");
  check("认证暂停时全部 10 集保留在 pending_identify 不误标失败", pausedState.counts.pending_identify, 10);

  // 恢复 Token 并自动续跑（resumeUploadQueueAfterAuth 内部异步启动 runUploadQueue）
  authBroken = false;
  const resumeRes = await qm.resumeUploadQueueAfterAuth();
  check("重新认证后 resumeUploadQueueAfterAuth 返回 ok", resumeRes.ok, true);
  for (let i = 0; i < 50 && qm.getUploadQueuePublic().status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const finalState = qm.getUploadQueuePublic();
  check("多集队列续跑完成：9 集上传成功", finalState.counts.done, 9);
  check("多集队列缺集 E10 标记 needs_manual 且不阻塞前 9 集", finalState.counts.needs_manual, 1);
  check("多集队列严格按 S02E01..E09 顺序串行上传", uploadedTargets.join(","), "ve-70001,ve-70002,ve-70003,ve-70004,ve-70005,ve-70006,ve-70007,ve-70008,ve-70009");
  check("多集队列持久化落盘存在", existsSync(qFile), true);
  const batchEv = events.find((e) => e.type === "batch_done");
  check("批次完成通知统计准确（成功 9 / 人工 1 / 失败 0）", `${batchEv?.batch?.success}:${batchEv?.batch?.manual}:${batchEv?.batch?.failed}`, "9:1:0");

  // 验证重启恢复：落盘中若有 uploading 状态项，恢复后自动退回 identified 并上传完成
  writeFileSync(
    qFile,
    JSON.stringify({
      status: "running",
      items: [
        {
          id: "recover-1",
          relativePath: "中央情报局-s02e01.mp4",
          name: "中央情报局-s02e01.mp4",
          stage: "uploading",
          target: { itemType: "ve", itemId: 70001, label: "中央情报局 S02E01", confidence: "high" },
          error: "",
        },
      ],
    })
  );
  const recoveredUploads = [];
  const qmRecover = createUploadQueueManager({
    queueFile: qFile,
    legacyFile: "",
    loadConfigFn: () => ({ aria2DeleteAfterUpload: true }),
    resolveFileFn: (_cfg, rel) => ({ rootDir: dlDir, fullPath: join(dlDir, rel) }),
    identifierInstance: createIdentifier(mockEmosQueue),
    uploadFileFn: async (_cfg, opts) => {
      recoveredUploads.push(`${opts.itemType}-${opts.itemId}`);
    },
  });
  qmRecover.restoreUploadQueue();
  for (let i = 0; i < 50 && qmRecover.getUploadQueuePublic().status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  check("重启恢复将 uploading 退回 identified 并完成续传", `${qmRecover.getUploadQueuePublic().counts.done}:${recoveredUploads[0]}`, "1:ve-70001");
} finally {
  rmSync(qTmpDir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 个用例失败` : "\n全部通过");
if (failed) process.exitCode = 1;
