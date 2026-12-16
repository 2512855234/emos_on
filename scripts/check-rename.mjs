import {
  DEFAULT_REPLACEMENTS,
  RENAME_FULL_TEMPLATE,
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

console.log(failed ? `\n${failed} 个用例失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
