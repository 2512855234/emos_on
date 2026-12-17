import {
  DEFAULT_REPLACEMENTS,
  RENAME_FULL_TEMPLATE,
  analyzeMediaFile,
  extractTitleCandidates,
  formatMediaName,
  strTitleCase,
  subtitleCompanionMoves,
  suggestMediaRename,
} from "../server/rename.mjs";

const ROOT = "/downloads";
let failed = 0;
function check(title, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + title + "\n      得到: " + JSON.stringify(actual) + "\n      期望: " + JSON.stringify(expected));
}

// ---------- suggestMediaRename 既有行为（回归） ----------
const cases = [
  {
    title: "OpenList 目录 + 纯数字文件名",
    file: "/downloads/01.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/01.mkv",
    expect: "真相捕捉-s02e01.mkv",
  },
  {
    title: "同目录第 12 集",
    file: "/downloads/12.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/12.mkv",
    expect: "真相捕捉-s02e12.mkv",
  },
  {
    title: "完整 URL 形式的来源提示",
    file: "/downloads/03.mkv",
    hint: "http://47.131.139.25:5244/quark_DL/真相捕捉/第二季%201080P/03.mkv",
    expect: "真相捕捉-s02e03.mkv",
  },
  {
    title: "英文 S/E 目录结构",
    file: "/downloads/E05.mp4",
    hint: "/dir/SomeShow/S01/E05.mp4",
    expect: "SomeShow-s01e05.mp4",
  },
  {
    title: "幂等：已规范化的文件不应再改名",
    file: "/downloads/真相捕捉-s02e01.mkv",
    hint: "/quark_DL/真相捕捉/第二季 1080P/01.mkv",
    expectUnchanged: true,
  },
];

for (const c of cases) {
  const r = suggestMediaRename(c.file, ROOT, c.hint, "compact");
  if (c.expectUnchanged) check(c.title + "（不变）", r.changed, false);
  else check(c.title, r.suggestedName, c.expect);
}

// ---------- 模板引擎 ----------
check("模板：compact 默认模板", formatMediaName("{series}-s{season:02}e{episode:02}{extension}", {
  series: "真相捕捉", season: 2, episode: 1, extension: ".mkv",
}), "真相捕捉-s02e01.mkv");

check("模板：full 默认模板", formatMediaName(RENAME_FULL_TEMPLATE, {
  series: "Some Show", season: 2, episode: 3, quality: "1080p", group: "GROUP", extension: ".mkv",
}), "Some Show - S02E03.1080p-GROUP.mkv");

check("模板：空字段折叠分隔符", formatMediaName("S{season:02}E{episode:02}.{quality}-{group}{extension}", {
  season: 2, episode: 3, quality: "", group: "", extension: ".mkv",
}), "S02E03.mkv");

check("模板：Title Case", formatMediaName("{series} - S{season:02}E{episode:02} - {title}{extension}", {
  series: "game of thrones", season: 1, episode: 2, title: "the kingsroad", extension: ".mkv",
}, { titleCase: true }), "Game of Thrones - S01E02 - The Kingsroad.mkv");

check("模板：替换 &→and", formatMediaName("{series}{extension}", {
  series: "Tom & Jerry", extension: ".mkv",
}, { replacements: DEFAULT_REPLACEMENTS }), "Tom and Jerry.mkv");

check("模板：年份补零", formatMediaName("{name} ({year:04}){extension}", {
  name: "Inception", year: "2010", extension: ".mkv",
}), "Inception (2010).mkv");

// ---------- strTitleCase ----------
check("strTitleCase：常规标题", strTitleCase("the lord of the rings the return of the king"), "The Lord of the Rings the Return of the King");
check("strTitleCase：连续 the", strTitleCase("a tale of a tub and a bag"), "A Tale of a Tub and a Bag");

// ---------- 字幕伴随重命名 ----------
const moves = subtitleCompanionMoves("真相捕捉-s02e01.mkv", "真相捕捉-s02e03.mkv", [
  "真相捕捉-s02e01.zh.srt",
  "真相捕捉-s02e01.en.srt",
  "真相捕捉-s02e01.ass",
  "other.mkv",
  "other.srt",
]);
check("字幕伴随：跟随改名的数量", moves.length, 3);
check("字幕伴随：中文语音", moves[0].next, "真相捕捉-s02e03.zh.srt");
check("字幕伴随：英文语音", moves[1].next, "真相捕捉-s02e03.en.srt");
check("字幕伴随：无语言后缀", moves[2].next, "真相捕捉-s02e03.ass");

// ---------- 自定义模板 & TMDb overrides（含已有 SxxExx 场景修复回归） ----------
const custom = suggestMediaRename("/downloads/03.mkv", ROOT, "/quark_DL/真相捕捉/第二季 1080P/03.mkv", "compact", {
  format: "{series} - S{season:02}E{episode:02} - {title}{extension}",
  overrides: { series: "真相捕捉", title: "迷雾" },
});
check("suggestMediaRename 自定义模板 + 补全覆盖", custom.suggestedName, "真相捕捉 - S02E03 - 迷雾.mkv");

const enrichedStandard = suggestMediaRename("/downloads/Game.of.Thrones.S01E02.1080p.mkv", ROOT, "", "compact", {
  format: "{series} - S{season:02}E{episode:02} - {title}{extension}",
  titleCase: true,
  overrides: { series: "game of thrones", title: "the kingsroad" },
});
check("已有 SxxExx 仍应用 TMDb 补全与自定义模板", enrichedStandard.suggestedName, "Game of Thrones - S01E02 - The Kingsroad.mkv");
check("已有 SxxExx 应用补全后标记 changed", enrichedStandard.changed, true);

const enrichedIdempotent = suggestMediaRename("/downloads/Game of Thrones - S01E02 - The Kingsroad.mkv", ROOT, "", "compact", {
  format: "{series} - S{season:02}E{episode:02} - {title}{extension}",
  titleCase: true,
  overrides: { series: "game of thrones", title: "the kingsroad" },
});
check("自定义模板 + 补全二次运行保持幂等", enrichedIdempotent.changed, false);

// ---------- 电影重命名 + 双语目录 + 防误判 + 剧集下划线/前缀修复 ----------
const movie1080 = suggestMediaRename(
  "/downloads/Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv",
  ROOT,
  "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv",
  "compact"
);
check("电影 compact：英文文件名 + 中韩双语父目录 → 中文片名+年份+分辨率", movie1080.suggestedName, "可能的爱 (2026) - 1080p.mkv");

const movie2160 = suggestMediaRename(
  "/downloads/Possible.Love.2026.2160p.NF.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv",
  ROOT,
  "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.2160p.NF.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv",
  "compact"
);
check("电影 compact：同影片 2160p 版本不与 1080p 冲突", movie2160.suggestedName, "可能的爱 (2026) - 2160p.mkv");

const movieIdempotent = suggestMediaRename(
  "/downloads/可能的爱 (2026) - 1080p.mkv",
  ROOT,
  "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.1080p.NF.WEB-DL.DDP5.1.DUAL.Atmos.H.264.mkv",
  "compact"
);
check("电影 compact：二次运行保持幂等", movieIdempotent.changed, false);

const moviePlain = suggestMediaRename("/downloads/流浪地球.mkv", ROOT, "", "compact");
check("电影 compact：无年份无分辨率无多余空格且幂等", moviePlain.suggestedName === "流浪地球.mkv" && moviePlain.changed === false, true);

const movieFull = suggestMediaRename(
  "/downloads/Possible.Love.2026.2160p.NF.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv",
  ROOT,
  "/夸克/可能的爱 가능한 사랑 (2026)/Possible.Love.2026.2160p.NF.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv",
  "full"
);
check("电影 full：保留完整技术标签", movieFull.suggestedName, "可能的爱 (2026).2160p.NF.WEB-DL.H.265.HDR.DDP5.1.Atmos.mkv");

const movieCustomTvFormat = suggestMediaRename(
  "/downloads/Possible.Love.2026.1080p.mkv",
  ROOT,
  "/夸克/可能的爱 (2026)/Possible.Love.2026.1080p.mkv",
  "compact",
  { format: "{series} - S{season:02}E{episode:02}{extension}" }
);
check("电影遇到剧集专属自定义模板时自动回退电影模板", movieCustomTvFormat.suggestedName, "可能的爱 (2026) - 1080p.mkv");

const movie1917 = suggestMediaRename("/downloads/1917.2019.1080p.BluRay.mkv", ROOT, "", "compact");
check("纯数字片名电影（1917）保留片名与正确年份", movie1917.suggestedName, "1917 (2019) - 1080p.mkv");

const movieWallE = suggestMediaRename("/downloads/WALL-E (2008).mkv", ROOT, "", "compact");
check("WALL-E (2008) 不误判为第 2008 集", movieWallE.suggestedName, "WALL-E (2008).mkv");

const directTargetMovie = suggestMediaRename("/downloads/vl-201892.mkv", ROOT, "/夸克/可能的爱 (2026)/vl-201892.mkv", "compact");
check("直接目标编号 vl-201892 跳过重命名", directTargetMovie.changed, false);

const underscoreEp = suggestMediaRename(
  "/downloads/S01E02_Hide and Seek.mp4",
  ROOT,
  "/夸克/鹰眼 (2021)/S01E02_Hide and Seek.mp4",
  "compact"
);
check("剧集下划线边界 S01E02_Hide and Seek 从父目录补全剧名", underscoreEp.suggestedName, "鹰眼-s01e02.mp4");

const yearPrefixEp = suggestMediaRename(
  "/downloads/2021.S01E03.Echoes.1080p.V3.mp4",
  ROOT,
  "/夸克/鹰眼 Hawkeye (2021)/2021.S01E03.Echoes.1080p.V3.mp4",
  "compact"
);
check("年份前缀剧集 2021.S01E03.Echoes 从双语父目录提取中文剧名", yearPrefixEp.suggestedName, "鹰眼-s01e03.mp4");

const enToZhTv = suggestMediaRename(
  "/downloads/The.Capture.S02E03.1080p.WEB-DL.mkv",
  ROOT,
  "/夸克/真相捕捉/第二季/The.Capture.S02E03.1080p.WEB-DL.mkv",
  "compact"
);
check("英文剧集文件名配合中文父目录自动升级为中文剧名", enToZhTv.suggestedName, "真相捕捉-s02e03.mkv");

const genericRootGuard = suggestMediaRename(
  "/downloads/S01E01_Never Meet Your Heroes.mp4",
  ROOT,
  "/夸克/S01E01_Never Meet Your Heroes.mp4",
  "compact"
);
check("网盘根目录「夸克」不会被误当成剧名", genericRootGuard.changed, false);

check("双语拆解保留合法中英混排片名 F1：狂飙飞车", extractTitleCandidates("F1：狂飙飞车").primary, "F1：狂飙飞车");
check("双语拆解保留续集数字 流浪地球2 The Wandering Earth II", extractTitleCandidates("流浪地球2 The Wandering Earth II").cjk, "流浪地球2");

// ---------- 多集夸克分享目录与季集边界回归 ----------
const ciaS02Ep1 = suggestMediaRename(
  "/downloads/01.mp4",
  ROOT,
  "/夸克/收件箱/中央情报局 S02/01.mp4",
  "compact",
  { extraHints: ["中央情报局 S02"] }
);
check("夸克目录「中央情报局 S02」+ 01.mp4 剥离季号不重复", ciaS02Ep1.suggestedName, "中央情报局-s02e01.mp4");

const ciaS02Analysis = analyzeMediaFile(
  "/downloads/01.mp4",
  ROOT,
  "/夸克/收件箱/中央情报局 S02/01.mp4",
  { extraHints: ["中央情报局 S02"] }
);
check("夸克目录「中央情报局 S02」提取干净 searchTitle", ciaS02Analysis.searchTitle, "中央情报局");

const ciaNoSpace = suggestMediaRename("/downloads/10.mp4", ROOT, "/夸克/收件箱/中央情报局S02/10.mp4", "compact");
check("无空格季号目录「中央情报局S02」+ 10.mp4", ciaNoSpace.suggestedName, "中央情报局-s02e10.mp4");

const eOnlyInheritSeason = suggestMediaRename("/downloads/E05.mp4", ROOT, "/夸克/中央情报局 S02/E05.mp4", "compact");
check("裸 E05 文件正确继承父目录 S02 季号", eOnlyInheritSeason.suggestedName, "中央情报局-s02e05.mp4");

const cnEpInheritSeason = suggestMediaRename("/downloads/第03集.mkv", ROOT, "/夸克/真相捕捉/第二季/第03集.mkv", "compact");
check("中文第03集文件正确继承父目录第二季季号", cnEpInheritSeason.suggestedName, "真相捕捉-s02e03.mkv");

const totalEpBadge = suggestMediaRename(
  "/downloads/01.mp4",
  ROOT,
  "/夸克/收件箱/中央情报局 S02 全10集/01.mp4",
  "compact",
  { extraHints: ["中央情报局 S02 全10集"] }
);
check("目录含「全10集」不把 01.mp4 误判为第 10 集", totalEpBadge.suggestedName, "中央情报局-s02e01.mp4");

const seasonRangeParent = suggestMediaRename(
  "/downloads/01.mp4",
  ROOT,
  "/夸克/收件箱/怪奇物语 S01-S04/S02/01.mp4",
  "compact"
);
check("多季区间父目录「S01-S04」剥离区间并取子目录 S02", seasonRangeParent.suggestedName, "怪奇物语-s02e01.mp4");

const dedupMultiSeason = suggestMediaRename(
  "/downloads/01 (2).mp4",
  ROOT,
  "/夸克/收件箱/中央情报局/S02/01.mp4",
  "compact"
);
check("多季去重文件名 01 (2).mp4 仍正确识别为 S02E01", dedupMultiSeason.suggestedName, "中央情报局-s02e01.mp4");

const leadingEpTitle = suggestMediaRename(
  "/downloads/01 - 序幕.mp4",
  ROOT,
  "/夸克/收件箱/中央情报局 S02/01 - 序幕.mp4",
  "compact"
);
check("季目录下前导集号「01 - 序幕.mp4」不把集标题当剧名", leadingEpTitle.suggestedName, "中央情报局-s02e01.mp4");

const specialS00 = suggestMediaRename(
  "/downloads/01.mkv",
  ROOT,
  "/夸克/真相捕捉/S00/01.mkv",
  "compact"
);
check("特典季 S00 保留 s00 不误改为 s01", specialS00.suggestedName, "真相捕捉-s00e01.mkv");

console.log(failed ? `\n${failed} 个用例失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
