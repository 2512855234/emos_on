import { createIdentifier, findEpisodeMatch, parseUploadFileName, pickBestVideoMatch } from "../server/identify.mjs";

const cases = [
  { file: "真相捕捉-s02e01.mkv", expect: { season: 2, episode: 1, searchTitle: "真相捕捉" } },
  { file: "真相捕捉-s02e12.mkv", expect: { season: 2, episode: 12, searchTitle: "真相捕捉" } },
  { file: "The.Capture.S02E03.1080p.WEB-DL.mkv", expect: { season: 2, episode: 3, searchTitle: "The Capture" } },
  { file: "ve-12345.mkv", expectDirect: { itemType: "ve", itemId: 12345 } },
  { file: "真相捕捉/第二季/第03集.mkv", expect: { season: 2, episode: 3, searchTitle: "真相捕捉" } },
  { file: "海贼王-s01e1100.mkv", expect: { season: 1, episode: 1100, searchTitle: "海贼王" } },
  { file: "真相捕捉 - S02E03 - 迷雾.mkv", expect: { season: 2, episode: 3, searchTitle: "真相捕捉" } },
  { file: "可能的爱 (2026) - 1080p.mkv", expect: { season: null, episode: null, year: 2026, searchTitle: "可能的爱" } },
  { file: "Possible.Love.2026.{tmdb-1483525}.mkv", expect: { season: null, episode: null, year: 2026, tmdbId: 1483525, searchTitle: "Possible Love" } },
  {
    file: "Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv",
    context: { sourcePath: "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv" },
    expect: { season: null, episode: null, year: 2026, searchTitle: "可能的爱" },
  },
  {
    file: "S01E02_Hide and Seek.mp4",
    context: { sourcePath: "/夸克/鹰眼 (2021)/S01E02_Hide and Seek.mp4" },
    expect: { season: 1, episode: 2, year: 2021, searchTitle: "鹰眼" },
  },
  {
    file: "2021.S01E03.Echoes.1080p.V3.mp4",
    context: { sourcePath: "/夸克/鹰眼 Hawkeye (2021)/2021.S01E03.Echoes.1080p.V3.mp4" },
    expect: { season: 1, episode: 3, year: 2021, searchTitle: "鹰眼" },
  },
  {
    file: "01.mp4",
    context: { sourcePath: "/夸克/收件箱/中央情报局 S02/01.mp4", originalName: "01.mp4", quarkTitle: "中央情报局 S02" },
    expect: { season: 2, episode: 1, searchTitle: "中央情报局" },
  },
  {
    file: "01.mp4",
    context: { sourcePath: "/夸克/收件箱/中央情报局 S02 全10集/01.mp4", quarkTitle: "中央情报局 S02 全10集" },
    expect: { season: 2, episode: 1, searchTitle: "中央情报局" },
  },
  {
    file: "01 (2).mp4",
    context: { sourcePath: "/夸克/收件箱/中央情报局/S02/01.mp4", originalName: "01 (2).mp4" },
    expect: { season: 2, episode: 1, searchTitle: "中央情报局" },
  },
  {
    file: "01 - 序幕.mp4",
    context: { sourcePath: "/夸克/收件箱/中央情报局 S02/01 - 序幕.mp4" },
    expect: { season: 2, episode: 1, searchTitle: "中央情报局" },
  },
];

let failed = 0;
function check(title, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + title + "\n      得到: " + JSON.stringify(actual) + "\n      期望: " + JSON.stringify(expected));
}

for (const c of cases) {
  const r = parseUploadFileName(c.file, c.context);
  let ok = true;
  if (c.expectDirect) {
    ok = r.directTarget?.itemType === c.expectDirect.itemType && r.directTarget?.itemId === c.expectDirect.itemId;
  } else {
    for (const [k, v] of Object.entries(c.expect)) if (r[k] !== v) ok = false;
  }
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + c.file + "\n      " + JSON.stringify({ season: r.season, episode: r.episode, year: r.year, tmdbId: r.tmdbId, searchTitle: r.searchTitle, directTarget: r.directTarget }));
}

// ---------- 候选视频打分与消歧 ----------
const duneCandidates = [
  { item_id: "vl-6660", video_id: 6660, video_type: "movie", video_title: "沙丘", video_origin_title: "Dune", video_date_air: "2021-09-15", tmdb_id: 438631 },
  { item_id: "vl-49046", video_id: 49046, video_type: "movie", video_title: "沙丘", video_origin_title: "Dune", video_date_air: "1984-12-14", tmdb_id: 841 },
  { item_id: "vl-49040", video_id: 49040, video_type: "movie", video_title: "沙丘", video_origin_title: "The Dunes", video_date_air: "2019-11-01", tmdb_id: 641213 },
];

const dune1984 = pickBestVideoMatch(duneCandidates, parseUploadFileName("沙丘 (1984) - 1080p.mkv"));
check("同名电影按年份精确消歧：沙丘 (1984)", dune1984.match?.item_id, "vl-49046");

const duneNoYear = pickBestVideoMatch(duneCandidates, parseUploadFileName("沙丘.mkv"));
check("同名电影无年份拒绝盲猜并标记 ambiguous", duneNoYear.match === null && duneNoYear.ambiguous === true, true);

const duneByOrigin = pickBestVideoMatch(duneCandidates, parseUploadFileName("沙丘 The Dunes.mkv"));
check("同名电影按原名消歧：沙丘 The Dunes", duneByOrigin.match?.item_id, "vl-49040");

const hawkeyeWrong = pickBestVideoMatch(
  [
    { video_id: 194551, video_type: "tv", video_title: "Hawkeye (The First Frontier)", video_origin_title: "Hawkeye (The First Frontier)", video_date_air: "1994-09-18" },
    { video_id: 182490, video_type: "tv", video_title: "Hawkeye and the Last of the Mohicans", video_origin_title: "Hawkeye and the Last of the Mohicans", video_date_air: "1957-04-03" },
  ],
  parseUploadFileName("Hawkeye.2021.S01E01.1080p.mp4")
);
check("剧集防误匹配：2021 Hawkeye 不误配 1994 老剧", hawkeyeWrong.match, null);

const billionsMultiSeason = pickBestVideoMatch(
  [{ video_id: 1001, video_type: "tv", video_title: "亿万", video_origin_title: "Billions", video_date_air: "2016-01-17" }],
  parseUploadFileName("Billions.2023.S07E01.mp4", { sourcePath: "/夸克/亿万/Billions.2023.S07E01.mp4" })
);
check("多季剧集允许当季年份晚于首播年：亿万 S07 (2023 vs 2016)", billionsMultiSeason.match?.video_id, 1001);

const epWithSpecial = findEpisodeMatch(
  [
    { item_id: "ve-100", season_number: 0, episode_number: 1 },
    { item_id: "ve-200", season_number: 1, episode_number: 1 },
  ],
  { season: null, episode: 1 }
);
check("未指定季号时优先正片 S01 而非特典 S00", epWithSpecial?.item_id, "ve-200");

// ---------- createIdentifier 端到端 Mock（上下文多候选 / tmdb_id 直查 / TMDb 回退） ----------
const mockEmos = async (_cfg, path) => {
  const url = new URL(path, "https://api.emos.best");
  if (url.pathname === "/api/video/list") {
    const tmdbId = url.searchParams.get("tmdb_id");
    const title = url.searchParams.get("title") || "";
    const type = url.searchParams.get("type") || "";
    if (tmdbId === "1483525" && (!type || type === "movie")) {
      return {
        items: [
          {
            item_id: "vl-201892",
            video_id: 201892,
            video_type: "movie",
            video_title: "可能的爱",
            video_origin_title: "가능한 사랑",
            video_date_air: "2026-09-23",
            tmdb_id: 1483525,
          },
        ],
      };
    }
    if (title === "可能的爱" && (!type || type === "movie")) {
      return {
        items: [
          {
            item_id: "vl-201892",
            video_id: 201892,
            video_type: "movie",
            video_title: "可能的爱",
            video_origin_title: "가능한 사랑",
            video_date_air: "2026-09-23",
            tmdb_id: 1483525,
          },
          {
            item_id: "vl-143633",
            video_id: 143633,
            video_type: "movie",
            video_title: "不可能的爱",
            video_origin_title: "Pyaar Impossible!",
            video_date_air: "2010-01-08",
            tmdb_id: 29538,
          },
        ],
      };
    }
    if (title === "鹰眼" && (!type || type === "tv")) {
      return {
        items: [
          {
            video_id: 38664,
            video_type: "tv",
            video_title: "鹰眼",
            video_origin_title: "Hawkeye",
            video_date_air: "2021-11-24",
            tmdb_id: 88329,
          },
        ],
      };
    }
    return { items: [] };
  }
  if (url.pathname === "/api/video/38664/episode") {
    return [
      { item_id: "ve-513103", season_number: 1, episode_number: 1 },
      { item_id: "ve-513104", season_number: 1, episode_number: 2 },
    ];
  }
  return { items: [] };
};

const id = createIdentifier(mockEmos);

const stuckMovieMatch = await id.identifyFileDetailed(
  {},
  "Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv",
  { sourcePath: "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv" }
);
check("端到端：yuusei 卡住的电影通过 sourcePath 匹配 vl-201892", `${stuckMovieMatch.target?.itemType}-${stuckMovieMatch.target?.itemId}`, "vl-201892");

const renamedMovieMatch = await id.identifyFileDetailed({}, "可能的爱 (2026) - 2160p.mkv");
check("端到端：重命名后的电影直接匹配 vl-201892", `${renamedMovieMatch.target?.itemType}-${renamedMovieMatch.target?.itemId}`, "vl-201892");

const tmdbDirectMatch = await id.identifyFileDetailed({}, "Possible.Love.2026.mkv", { tmdbId: 1483525, mediaType: "movie" });
check("端到端：tmdbId 直查精确命中 vl-201892", `${tmdbDirectMatch.target?.itemType}-${tmdbDirectMatch.target?.itemId}`, "vl-201892");

const stuckTvMatch = await id.identifyFileDetailed(
  {},
  "S01E02_Hide and Seek.mp4",
  { sourcePath: "/夸克/鹰眼 (2021)/S01E02_Hide and Seek.mp4" }
);
check("端到端：下划线剧集通过 sourcePath 匹配 ve-513104", `${stuckTvMatch.target?.itemType}-${stuckTvMatch.target?.itemId}`, "ve-513104");

// TMDb 回退：纯英文无中文目录时借 tmdbApiKey 换 tmdbId 再查 EMOS
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname === "api.themoviedb.org") {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: 1483525, title: "可能的爱", original_title: "가능한 사랑", release_date: "2026-09-23", vote_count: 5 }],
      }),
    };
  }
  throw new Error("unexpected fetch " + url);
};
try {
  const tmdbFallbackMatch = await id.identifyFileDetailed(
    { tmdbApiKey: "dummy-key", aria2RenameLanguage: "zh-CN" },
    "Possible.Love.2026.1080p.mkv"
  );
  check("端到端：纯英文文件名借 TMDb 回退命中 vl-201892", `${tmdbFallbackMatch.target?.itemType}-${tmdbFallbackMatch.target?.itemId}`, "vl-201892");
} finally {
  globalThis.fetch = origFetch;
}

const noCjkFail = await id.identifyFileDetailed({}, "Possible.Love.2026.1080p.mkv");
check("未命中时返回具体诊断原因（含英文索引提示）", noCjkFail.target === null && noCjkFail.reason.includes("Possible Love"), true);

// ---------- 多集连续识别 + 搜索/剧集缓存命中测试（模拟夸克 10 集分享「中央情报局 S02」） ----------
let ciaSearchCalls = 0;
let ciaEpisodeCalls = 0;
const ciaMockEmos = async (_cfg, path) => {
  const url = new URL(path, "https://api.emos.best");
  if (url.pathname === "/api/video/list") {
    ciaSearchCalls++;
    if (url.searchParams.get("title") === "中央情报局" && url.searchParams.get("type") === "tv") {
      return {
        items: [
          {
            video_id: 90200,
            video_type: "tv",
            video_title: "中央情报局",
            video_origin_title: "The Agency",
            video_date_air: "2024-11-29",
            tmdb_id: 250001,
          },
        ],
      };
    }
    return { items: [] };
  }
  if (url.pathname === "/api/video/90200/episode") {
    ciaEpisodeCalls++;
    return Array.from({ length: 10 }, (_, idx) => ({
      item_id: `ve-${60001 + idx}`,
      season_number: 2,
      episode_number: idx + 1,
    }));
  }
  return { items: [] };
};
const ciaId = createIdentifier(ciaMockEmos);
const ciaMatched = [];
for (let ep = 1; ep <= 10; ep++) {
  const num = String(ep).padStart(2, "0");
  const res = await ciaId.identifyFileDetailed({}, `中央情报局-s02e${num}.mp4`, {
    sourcePath: `/夸克/收件箱/中央情报局 S02/${num}.mp4`,
    originalName: `${num}.mp4`,
    quarkTitle: "中央情报局 S02",
  });
  ciaMatched.push(res.target ? `${res.target.itemType}-${res.target.itemId}` : null);
}
check(
  "端到端：10 集「中央情报局 S02」全部准确匹配 ve-60001..ve-60010",
  ciaMatched.every((v, idx) => v === `ve-${60001 + idx}`),
  true
);
check("多集连续识别命中搜索缓存（10 集仅搜索 EMOS 1 次）", ciaSearchCalls, 1);
check("多集连续识别命中单集列表缓存（10 集仅拉取剧集列表 1 次）", ciaEpisodeCalls, 1);

// EMOS 后台刚补全最新剧集时，单集缓存未命中目标集可自动刷新一次
let syncEpCalls = 0;
const syncId = createIdentifier(
  async (_cfg, path) => {
    const url = new URL(path, "https://api.emos.best");
    if (url.pathname === "/api/video/list") {
      return { items: [{ video_id: 131016, video_type: "tv", video_title: "中央情报局", video_date_air: "2026-02-23" }] };
    }
    if (url.pathname === "/api/video/131016/episode") {
      syncEpCalls++;
      return syncEpCalls === 1
        ? [{ item_id: "ve-3159551", season_number: 2, episode_number: 1 }]
        : [
            { item_id: "ve-3159551", season_number: 2, episode_number: 1 },
            { item_id: "ve-3265794", season_number: 2, episode_number: 2 },
          ];
    }
    return { items: [] };
  },
  { episodeMissRefreshCooldownMs: 0 }
);
const firstSync = await syncId.identifyFileDetailed({}, "中央情报局-s02e01.mp4");
const secondSync = await syncId.identifyFileDetailed({}, "中央情报局-s02e02.mp4");
check("单集缓存未命中新剧集时自动强制刷新并命中 S02E02", `${firstSync.target?.itemId}:${secondSync.target?.itemId}:${syncEpCalls}`, "3159551:3265794:2");

console.log(failed ? `\n${failed} 个失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
