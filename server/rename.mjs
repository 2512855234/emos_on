// 重命名逻辑的纯函数集合：不依赖服务状态，可被断言脚本零副作用地 import。
import { basename, dirname, extname, relative } from "node:path";

export function safeDownloadName(name, fallback = "download.bin") {
  const clean = basename(String(name || fallback)).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
  return clean || fallback;
}

export function sanitizeMediaStem(value) {
  return String(value || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMediaResolution(text) {
  const raw = String(text || "");
  const match = raw.match(/(?<![A-Za-z0-9])(4320|2160|1440|1080|720|576|540|480)p(?![A-Za-z0-9])/i);
  if (match) return `${Number(match[1])}p`;
  if (/(?<![A-Za-z0-9])8k(?![A-Za-z0-9])/i.test(raw)) return "4320p";
  if (/(?<![A-Za-z0-9])(?:4k|uhd)(?![A-Za-z0-9])/i.test(raw)) return "2160p";
  return "";
}

// 从路径文本中按出现顺序提取媒体关键词（分辨率/来源/编码/音频/HDR/平台/版本/字幕），用点号拼接
export function extractMediaKeywords(text) {
  const raw = String(text || "");
  if (!raw) return "";
  const patterns = [
    /(?<![a-zA-Z0-9])(2160p|4K|UHD|FHD|1080p|720p|480p|360p|240p|Ma10p)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(Dolby[ .]?Vision|DoVi|DV|HDR10\+?|HDR|SDR)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(Netflix|NF|Disney\+|DSNP|HBO[ .]?Max|HMAX|HBO|Amazon|AMZN|Prime|Apple[ .]?TV\+|ATVP|iTunes)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(BDRip|BluRay|DVDRip|WEB-DL|WEBRip|WEBDL|HDTV|REMUX|WEB|BD|DVD)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(x265|x264|H\.?265|H\.?264|HEVC|AVC|AV1|MPEG4|10bit|8bit)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(DTS-HD|DTSHD|DTS[ .]?HD[ .]?MA|TrueHD|Atmos|DDP\d\.\d|DDP|DTS|AAC|AC3|FLAC|EAC3)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(REPACK|PROPER|INTERNAL|LIMITED|UNCUT|EXTENDED|UNCENSORED|UNRATED|DUAL)(?![a-zA-Z0-9])/gi,
    /(?<![a-zA-Z0-9])(CHS|CHT|ENG|\u53cc\u8bed|\u5b57\u5e55|\u4e2d\u5b57|\u82f1\u5b57)(?![a-zA-Z0-9])/gi,
  ];
  const matches = [];
  for (const pattern of patterns) {
    for (const match of raw.matchAll(pattern)) {
      matches.push({ start: match.index, value: match[1] });
    }
  }
  matches.sort((a, b) => a.start - b.start);
  const seen = new Set();
  const unique = [];
  for (const { value } of matches) {
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(value);
    }
  }
  return unique.join(".");
}

// 提取发布组：头部 [XXX] 或尾部 -XXX / _XXX（扩展名之前）
export function extractReleaseGroup(text) {
  const raw = String(text || "");
  if (!raw) return "";
  const head = raw.match(/^\[[^\]]{1,40}\]/);
  if (head) {
    const group = head[0].slice(1, -1).trim();
    if (group && !/^[\u4e00-\u9fff]{2,}$/.test(group)) return group;
  }
  const tail = raw.match(/[-_]([A-Za-z][A-Za-z0-9]{1,30})$/);
  if (tail) {
    const group = tail[1];
    if (!/^(?:web|webdl|webrip|bluray|bdrip|hdtv|remux|repack|proper|internal|chs|cht|eng|dts|aac|ac3|flac|hdr|sdr|dl|hd|uhd|p|dual|atmos|hevc|avc|av1|dovi|dv)$/i.test(group)) return group;
  }
  return "";
}

export function parseChineseNumber(value) {
  const raw = String(value || "").trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const chars = ["\u96f6", "\u4e00", "\u4e8c", "\u4e09", "\u56db", "\u4e94", "\u516d", "\u4e03", "\u516b", "\u4e5d"];
  const normalized = raw.replace(/\u3007/g, "\u96f6").replace(/\u4e24/g, "\u4e8c");
  if (normalized === "\u5341") return 10;
  const ten = normalized.indexOf("\u5341");
  if (ten >= 0) {
    const left = ten === 0 ? 1 : chars.indexOf(normalized[ten - 1]);
    const right = ten === normalized.length - 1 ? 0 : chars.indexOf(normalized[ten + 1]);
    return left >= 0 && right >= 0 ? left * 10 + right : null;
  }
  let number = 0;
  for (const char of normalized) {
    const digit = chars.indexOf(char);
    if (digit < 0) return null;
    number = number * 10 + digit;
  }
  return number || null;
}

const CN_NUM_CLASS = "[\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\\d]{1,4}";
const EPISODE_MARKER_PATTERNS = [
  /(?<![A-Za-z0-9])S0*(\d{1,2})[\s._-]*E(?:P)?0*(\d{1,4})(?![A-Za-z0-9])/i,
  /(?<![A-Za-z0-9])0*(\d{1,2})x0*(\d{1,4})(?![A-Za-z0-9])/i,
  /(?<![A-Za-z0-9])Season[\s._-]*0*(\d{1,2})[\s._-]*(?:Episode|Ep|E)[\s._-]*0*(\d{1,4})(?![A-Za-z0-9])/i,
  new RegExp(`\u7b2c\\s*(${CN_NUM_CLASS})\\s*[\u5b63\u90e8]\\s*\u7b2c?\\s*0*(\\d{1,4})\\s*[\u96c6\u8bdd\u8a71]`, "i"),
];
const SEASON_ONLY_RE = new RegExp(
  `(?:(?<![A-Za-z0-9])S0*(\\d{1,2})(?![A-Za-z0-9])|(?<![A-Za-z0-9])Season[\\s._-]*0*(\\d{1,2})(?![A-Za-z0-9])|\u7b2c\\s*(${CN_NUM_CLASS})\\s*[\u5b63\u90e8])`,
  "i"
);
// 裸 E 要求紧跟数字（如 E05），避免把 "WALL-E 2008" 误判为第 2008 集
const EPISODE_ONLY_RE = /(?:(?<![A-Za-z0-9])(?:Episode|Ep)[\s._-]*0*(\d{1,4})(?![A-Za-z0-9])|(?<![A-Za-z0-9])E0*(\d{1,4})(?![A-Za-z0-9])|\u7b2c?\s*0*(\d{1,4})\s*[\u96c6\u8bdd\u8a71])/i;
const DIRECT_TARGET_RE = /(?<![A-Za-z0-9])(vl|ve|vp)[-_ ]?(\d+)(?![A-Za-z0-9])/i;
const TMDB_TAG_PATTERNS = [
  /\{tmdb[-_:= ]?(\d+)\}/i,
  /\[tmdb(?:id)?[-_:= ]?(\d+)\]/i,
  /(?<![A-Za-z0-9])tmdbid[-_:= ]?(\d+)(?![A-Za-z0-9])/i,
];
const TECH_CUT_RE =
  /(?<![A-Za-z0-9])(?:4320p|2160p|1440p|1080p|720p|576p|540p|480p|8k|4k|uhd|fhd|web(?:-?dl)?|webrip|webdl|bluray|bdrip|hdrip|remux|hdtv|x26[45]|h\.?26[45]|hevc|avc|av1|ddp(?:\d\.\d)?|eac3|ac3|aac|dts(?:-?hd)?|truehd|atmos|flac|hdr(?:10\+?)?|dovi|dolby|dv|sdr|10bit|8bit|nf|netflix|amzn|dsnp|atvp|hmax|dual|multi|proper|repack|imax|60fps|120fps|chs|cht|gb|big5)(?![A-Za-z0-9])/i;
const CJK_TECH_CUT_RE =
  /(?:\u56fd\u97e9|\u56fd\u7ca4|\u56fd\u82f1|\u56fd\u65e5|\u56fd\u8bed|\u7ca4\u8bed|\u53cc\u8bed|\u4e2d\u82f1|\u4e2d\u5b57|\u7b80\u7e41|\u7b80\u4f53|\u7e41\u4f53|\u5185\u5c01|\u7279\u6548\u5b57\u5e55|\u5b98\u8bd1|\u9ad8\u7801|\u539f\u76d8|\u675c\u6bd4\u89c6\u754c|\u65e0\u5220\u51cf|\u672a\u5220\u51cf|\u5168\d+\u96c6)/;

const GENERIC_DIR_NAMES = new Set([
  "d", "p", "s", "share", "inbox", "downloads", "download", "aria2-downloads", "aria2",
  "qbittorrent", "pt", "bt", "temp", "tmp", "media", "video", "videos", "movie", "movies",
  "film", "films", "tv", "tvshows", "tvshow", "series", "drama", "dramas", "anime", "show", "shows",
  "alist", "openlist", "quark", "quark_dl", "quarkdl", "baidu", "aliyun", "aliyundrive",
  "115", "xunlei", "pikpak", "onedrive", "gdrive", "local", "data", "dir", "files", "storage", "root",
  "sp", "special", "specials", "ova", "oad", "extra", "extras", "bonus", "sample", "samples",
  "bdmv", "remux", "bluray", "web-dl", "webdl", "4k", "8k", "uhd", "fhd", "hdr", "dv",
  "\u5938\u514b", "\u5938\u514b\u7f51\u76d8", "\u6536\u4ef6\u7bb1", "\u4e0b\u8f7d", "\u7535\u5f71",
  "\u7535\u89c6\u5267", "\u5267\u96c6", "\u7f8e\u5267", "\u82f1\u5267", "\u65e5\u5267", "\u97e9\u5267",
  "\u56fd\u4ea7\u5267", "\u6e2f\u5267", "\u53f0\u5267", "\u52a8\u6f2b", "\u52a8\u753b", "\u756a\u5267",
  "\u7efc\u827a", "\u7eaa\u5f55\u7247", "\u5408\u96c6", "\u672a\u5206\u7c7b", "\u767e\u5ea6",
  "\u767e\u5ea6\u7f51\u76d8", "\u963f\u91cc", "\u963f\u91cc\u4e91\u76d8", "\u8fc5\u96f7",
  "\u9ad8\u7801", "\u539f\u76d8", "\u56fd\u8bed", "\u7ca4\u8bed", "\u4e2d\u5b57", "\u53cc\u8bed", "\u5b57\u5e55",
]);

export function hasCjkText(value) {
  return /[\u4e00-\u9fff]/.test(String(value || ""));
}

export function hasDirectTargetTag(text) {
  return DIRECT_TARGET_RE.test(String(text || ""));
}

export function extractTmdbId(text) {
  const raw = String(text || "");
  for (const pattern of TMDB_TAG_PATTERNS) {
    const m = raw.match(pattern);
    if (m) {
      const id = Number(m[1]);
      if (Number.isFinite(id) && id > 0) return id;
    }
  }
  return null;
}

export function extractMediaYear(text) {
  const raw = String(text || "");
  if (!raw) return null;
  const bracketed = [...raw.matchAll(/[(（\[]((?:19|20)\d{2})[)）\]]/g)];
  if (bracketed.length) return Number(bracketed.at(-1)[1]);
  const delimited = [...raw.matchAll(/(?:^|[^A-Za-z0-9])((?:19|20)\d{2})(?![A-Za-z0-9])/g)];
  if (!delimited.length) return null;
  // 若有多个年份（如 1917.2019.1080p），取最后一个非纯标题年份
  return Number(delimited.at(-1)[1]);
}

export function stripEpisodeCountBadges(text) {
  return String(text || "")
    .replace(/(?:\u5168|\u5171|\u603b|\u66f4\u65b0?[\u81f3\u5230]|\u66f4[\u81f3\u5230]|\u5b8c\u7ed3)\s*\u7b2c?\s*\d{1,4}\s*[\u96c6\u8bdd\u8a71]/g, " ")
    .replace(/(?<![\u7b2c\d])\d{1,4}\s*[\u96c6\u8bdd\u8a71]\s*(?:\u5168|\u5b8c\u7ed3)/g, " ")
    .replace(/\u5168\s*(?:\d+|[\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]+)\s*[\u5b63\u90e8]|\u5168\u96c6/g, " ");
}

function stripSeasonRanges(text) {
  return String(text || "")
    .replace(/(?<![A-Za-z0-9])S0*\d{1,2}\s*[-~\uff5e\u81f3\u5230]\s*S?0*\d{1,2}(?![A-Za-z0-9])/ig, " ")
    .replace(new RegExp(`\u7b2c\\s*${CN_NUM_CLASS}\\s*[-~\\uff5e\\u81f3\\u5230]\\s*\u7b2c?\\s*${CN_NUM_CLASS}\\s*[\u5b63\u90e8]`, "g"), " ");
}

export function parseExplicitSeasonEpisode(text) {
  const source = stripEpisodeCountBadges(String(text || ""));
  for (const pattern of EPISODE_MARKER_PATTERNS) {
    const match = source.match(pattern);
    if (!match) continue;
    const season = parseChineseNumber(match[1]);
    const episode = Number(match[2]);
    if (Number.isFinite(season) && Number.isFinite(episode)) return { season, episode };
  }
  const withoutRanges = stripSeasonRanges(source);
  const seasonMatch = withoutRanges.match(SEASON_ONLY_RE);
  const episodeMatch = source.match(EPISODE_ONLY_RE);
  const season = seasonMatch ? parseChineseNumber(seasonMatch[1] || seasonMatch[2] || seasonMatch[3]) : null;
  let episode = episodeMatch ? Number(episodeMatch[1] || episodeMatch[2] || episodeMatch[3]) : null;
  if (episode != null && (!Number.isFinite(episode) || (season == null && episode >= 1900 && episode <= 2099))) {
    episode = null;
  }
  return { season: Number.isFinite(season) ? season : null, episode };
}

export function extractBareEpisodeNumber(stem, { hasSeason = false, sourceFileStem = "" } = {}) {
  const raw = String(stem || "").trim();
  const srcRaw = String(sourceFileStem || "").trim();

  if (/^\d{1,4}$/.test(raw)) {
    const epNum = Number(raw);
    if (hasSeason || (epNum > 0 && epNum < 1900)) return epNum;
  }

  // 多季/重名去重后缀（如 S01/01.mp4 与 S02/01.mp4 去重后产生的 "01 (2)"）
  const dedup = raw.match(/^0*(\d{1,4})\s*\(\d{1,2}\)$/);
  if (dedup) {
    const epNum = Number(dedup[1]);
    const srcMatches = /^\d{1,4}$/.test(srcRaw) && Number(srcRaw) === epNum;
    if ((hasSeason || srcMatches) && epNum > 0 && epNum < 1900) return epNum;
  }

  // 目录已明确标季时，支持 "01 - 标题" / "01_标题" 等前导集号格式
  if (hasSeason) {
    const lead = raw.match(/^0*(\d{1,3})\s*[-_\s]+\S/);
    if (lead) {
      const epNum = Number(lead[1]);
      if (epNum > 0 && epNum < 1000) return epNum;
    }
  }

  if (srcRaw && srcRaw !== raw && /^\d{1,4}$/.test(srcRaw)) {
    const epNum = Number(srcRaw);
    if (hasSeason || (epNum > 0 && epNum < 1900)) return epNum;
  }

  return null;
}

export function parseMediaEpisode(text) {
  const { season, episode } = parseExplicitSeasonEpisode(text);
  if (episode == null) return null;
  return { season: season != null ? season : 1, episode };
}

function stripMetadataParens(text) {
  return String(text || "").replace(/[(（]([^()（）]{1,40})[)）]/g, (full, inner) => {
    const clean = String(inner || "").trim();
    if (!clean) return " ";
    if (/^(?:19|20)\d{2}$/.test(clean)) return " ";
    if (/^(?:s0*\d{1,2}(?:\s*[-~～至到]\s*s?0*\d{1,2})?|season[\s._-]*\d+)$/i.test(clean)) return " ";
    if (/(?:19|20)\d{2}|4k|8k|2160p|1080p|720p|hdr|dovi|web|bluray|remux|\u4e2d\u5b57|\u53cc\u8bed|\u56fd\u8bed|\u7ca4\u8bed|\u5b8c\u7ed3|(?:\u5168|\u5171|\u603b)\d+\u96c6|\u97e9\u56fd|\u7f8e\u56fd|\u65e5\u672c|\u82f1\u56fd|\u4e2d\u56fd/i.test(clean)) {
      return " ";
    }
    return full;
  });
}

function stripTrailingReleaseYear(title) {
  const raw = String(title || "");
  const matches = [...raw.matchAll(/(?:^|[ ._\-])((?:19|20)\d{2})(?=$|[ ._\-])/g)];
  if (!matches.length) return raw;
  const last = matches.at(-1);
  // 仅当该年份之前存在非空标题（避免把片名本身就是 "1917" / "2012" 裁空）
  const before = raw.slice(0, last.index).trim();
  if (before && !/^[._\-\s]+$/.test(before)) {
    return before;
  }
  return raw;
}

export function cleanMediaTitle(text) {
  let s = stripEpisodeCountBadges(String(text || ""))
    .replace(/\{tmdb[-_:= ]?\d+\}|\[tmdb(?:id)?[-_:= ]?\d+\]|(?<![A-Za-z0-9])tmdbid[-_:= ]?\d+(?![A-Za-z0-9])/gi, " ")
    .replace(new RegExp(DIRECT_TARGET_RE.source, "gi"), " ")
    .replace(/^\[[^\]]+]\s*/, " ")
    .replace(/\u3010[^\u3011]*\u3011|\[[^\]]*]/g, " ");
  s = stripMetadataParens(s);
  s = stripSeasonRanges(s)
    .replace(/(?<![A-Za-z0-9])S0*\d{1,2}[\s._-]*E(?:P)?0*\d{1,4}(?![A-Za-z0-9])/ig, " ")
    .replace(/(?<![A-Za-z0-9])0*\d{1,2}x0*\d{1,4}(?![A-Za-z0-9])/ig, " ")
    .replace(/(?<![A-Za-z0-9])Season[\s._-]*0*\d{1,2}(?:[\s._-]*(?:Episode|Ep|E)[\s._-]*0*\d{1,4})?(?![A-Za-z0-9])/ig, " ")
    .replace(/(?<![A-Za-z0-9])S0*\d{1,2}(?![A-Za-z0-9])/ig, " ")
    .replace(/(?<![A-Za-z0-9])(?:Episode|Ep)[\s._-]*0*\d{1,4}(?![A-Za-z0-9])/ig, " ")
    .replace(/(?<![A-Za-z0-9])E0*\d{1,4}(?![A-Za-z0-9])/ig, " ")
    .replace(new RegExp(`\u7b2c\\s*${CN_NUM_CLASS}\\s*[\u5b63\u90e8](?:\\s*\u7b2c?\\s*\\d{1,4}\\s*[\u96c6\u8bdd\u8a71])?`, "g"), " ")
    .replace(/\u7b2c?\s*0*\d{1,4}\s*[\u96c6\u8bdd\u8a71]/g, " ")
    .replace(/[(（]\s*[)）]/g, " ")
    .replace(/(?:www\.|https?:\/\/|\u516c\u4f17\u53f7|\u5173\u6ce8|\u626b\u7801|\u52a0\u7fa4).*$/i, " ");

  const techIdx = s.search(TECH_CUT_RE);
  if (techIdx >= 0) s = s.slice(0, techIdx);
  const cjkTechIdx = s.search(CJK_TECH_CUT_RE);
  if (cjkTechIdx > 0) s = s.slice(0, cjkTechIdx);

  s = stripTrailingReleaseYear(s);
  return sanitizeMediaStem(
    s
      .replace(/[._]+/g, " ")
      .replace(/\s*-\s*$/g, " ")
      .replace(/^\s*-\s*/g, " ")
      .replace(/\s+/g, " ")
  );
}

// 从剧集文件名中仅提取季集标记之前的剧名（防止把 S01E02 之后的单集标题误认为剧名）
export function extractSeriesTitleFromStem(stem) {
  const raw = String(stem || "");
  if (!raw) return "";
  const markerPatterns = [
    ...EPISODE_MARKER_PATTERNS,
    SEASON_ONLY_RE,
    EPISODE_ONLY_RE,
  ];
  let earliestIdx = -1;
  for (const pattern of markerPatterns) {
    const m = raw.match(pattern);
    if (m && m.index !== undefined && (earliestIdx < 0 || m.index < earliestIdx)) {
      earliestIdx = m.index;
    }
  }
  if (earliestIdx >= 0) {
    return cleanMediaTitle(raw.slice(0, earliestIdx));
  }
  if (/^\d{1,4}$/.test(raw.trim())) return "";
  return cleanMediaTitle(raw);
}

export function extractMovieTitleFromStem(stem) {
  return cleanMediaTitle(stem);
}

// 判断提取出的「标题」是不是纯技术参数（如 4KHQHDR60FPS-GyWEB / 1080P / V2），而非真剧名。
// 真剧名通常含 CJK 或小写字母词，或纯数字片名（如 1917 / 1923 / 300）；纯技术缩写串交回上下文补全。
export function isTechOnlyTitle(value) {
  const t = String(value || "").trim();
  if (!t) return true;
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(t)) return false;
  if (/[a-z]{2,}/.test(t)) return false;
  if (/^\d{1,2}$/.test(t)) return true;
  if (/^v\d+$/i.test(t)) return true;
  if (/^(?:4320|2160|1440|1080|720|576|540|480)p?$/i.test(t)) return true;
  return /(?:4K|8K|UHD|FHD|HDR|HQ|FPS|WEB|WEBRIP|BLURAY|BDRIP|REMUX|HDTV|HEVC|AVC|AV1|DOVI|10BIT|8BIT|X264|X265|H264|H265|DDP|ATMOS|DTS|AAC|AC3|FLAC|SDR|NF|AMZN|DSNP|HMAX|DUAL|MULTI|PROPER|REPACK)/i.test(t);
}

// 判断目录名是否为网盘根路径 / 分类目录 / 季目录 / 纯技术标签（不能当片名使用）
export function isGenericContextDir(dirName) {
  const raw = String(dirName || "").trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  if (GENERIC_DIR_NAMES.has(lower)) return true;
  if (/^\d{1,4}$/.test(raw)) return true;
  if (new RegExp(`^(?:S\\d{1,2}|Season[\\s._-]*\\d+|\u7b2c\\s*${CN_NUM_CLASS}\\s*[\u5b63\u90e8]|\u7b2c?\\s*0*\\d{1,4}\\s*[\u96c6\u8bdd\u8a71])$`, "i").test(raw)) {
    return true;
  }
  const cleaned = cleanMediaTitle(raw);
  if (!cleaned) return true;
  if (GENERIC_DIR_NAMES.has(cleaned.toLowerCase())) return true;
  if (/^\d{1,4}$/.test(cleaned)) return true;
  return isTechOnlyTitle(cleaned);
}

function classifyTitleToken(token) {
  if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(token)) return "cjk";
  if (/[\uac00-\ud7af]/.test(token)) return "hangul";
  if (/[\u0400-\u04ff]/.test(token)) return "cyrillic";
  if (/[A-Za-z]/.test(token)) return "latin";
  return "neutral";
}

// 拆分双语/多语混排片名（如「可能的爱 가능한 사랑」「流浪地球2 The Wandering Earth II」「沙丘 / Dune」），
// 返回 { primary, cjk, others, candidates }，保留如「F1：狂飙飞车」「X战警」「流浪地球2」等合法混合标题。
export function extractTitleCandidates(rawTitle) {
  const cleaned = cleanMediaTitle(rawTitle);
  if (!cleaned) return { primary: "", cjk: "", others: [], candidates: [] };

  const candidates = [];
  const seen = new Set();
  const push = (value) => {
    const t = sanitizeMediaStem(value);
    if (!t || isTechOnlyTitle(t)) return;
    if (GENERIC_DIR_NAMES.has(t.toLowerCase())) return;
    const key = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push(t);
  };

  let cjkPart = "";
  const others = [];

  // 1. 显式斜杠/竖线分隔（如 沙丘 / Dune）
  const slashParts = cleaned.split(/\s*[/|｜]\s*/).map((p) => p.trim()).filter(Boolean);
  if (slashParts.length > 1) {
    for (const part of slashParts) {
      if (hasCjkText(part) && !cjkPart) cjkPart = part;
      else others.push(part);
    }
  } else {
    // 2. 空格分隔的多脚本块（如 可能的爱 가능한 사랑、流浪地球2 The Wandering Earth II）
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const groups = [];
    for (const tok of tokens) {
      const kind = classifyTitleToken(tok);
      const last = groups.at(-1);
      if (last && (last.kind === kind || kind === "neutral")) {
        last.tokens.push(tok);
      } else if (last && last.kind === "neutral") {
        last.kind = kind;
        last.tokens.push(tok);
      } else {
        groups.push({ kind, tokens: [tok] });
      }
    }
    const cjkGroups = groups.filter((g) => g.kind === "cjk");
    const foreignGroups = groups.filter(
      (g) =>
        g.kind === "hangul" ||
        g.kind === "cyrillic" ||
        (g.kind === "latin" && g.tokens.some((tok) => /[A-Za-z]{2,}/.test(tok)))
    );
    if (cjkGroups.length && foreignGroups.length) {
      cjkPart = cjkGroups.map((g) => g.tokens.join(" ")).join(" ").trim();
      for (const fg of foreignGroups) {
        const text = fg.tokens.join(" ").trim();
        if (text) others.push(text);
      }
    }
  }

  // 顺序：优先纯中文段 → 完整清洗名 → 其他外文段
  if (cjkPart) push(cjkPart);
  else if (hasCjkText(cleaned)) cjkPart = cleaned;
  push(cleaned);
  for (const o of others) push(o);

  return {
    primary: cjkPart || candidates[0] || cleaned,
    cjk: cjkPart,
    others,
    candidates,
  };
}

// ---------- mnamer 风格：命名模板引擎 ----------

// 默认替换：& → and、@ → at、; → ,（mnamer 的 replace_after 默认值）
export const DEFAULT_REPLACEMENTS = { "&": "and", "@": "at", ";": "," };

// 默认命名模板（剧集保持既有 compact/full 行为不变；电影新增默认模板）
export const RENAME_COMPACT_TEMPLATE = "{series}-s{season:02}e{episode:02}{extension}";
export const RENAME_FULL_TEMPLATE = "{series} - S{season:02}E{episode:02}.{quality}-{group}{extension}";
export const RENAME_MOVIE_COMPACT_TEMPLATE = "{name} ({year}) - {resolution}{extension}";
export const RENAME_MOVIE_FULL_TEMPLATE = "{name} ({year}).{quality}-{group}{extension}";
// 可选占位符：{series} 剧名 / {season} {episode} 季集 / {title} 集标题 / {name} 片名 / {year} 年份
//           {resolution} 分辨率 / {quality} 技术后缀 / {group} 发布组 / {container} 无点扩展名 / {extension} 带点扩展名
// 支持数字补零：{season:02} {episode:02} {year:04}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 大小写不敏感地替换词（mnamer str_replace，flags=IGNORECASE）
export function strReplace(s, replacements) {
  let t = String(s || "");
  for (const [word, replacement] of Object.entries(replacements || {})) {
    if (word) t = t.replace(new RegExp(escapeRegExp(word), "gi"), replacement);
  }
  return t;
}

// 折叠多余空白、连字符与空括号（mnamer str_fix_padding）
export function strFixPadding(s) {
  let t = String(s || "");
  for (let i = 0; i < 8; i++) {
    const before = t.length;
    t = t.replace(/\(\s*\)/g, "").replace(/\[\s*]/g, "");
    t = t.replace(/-+/g, "-").replace(/\s+/g, " ").replace(/( [-.,_])+/g, "$1");
    t = t.replace(/\s+(\.[A-Za-z0-9]{2,5})$/, "$1");
    t = t.replace(/\s*-\s*(\.[A-Za-z0-9]{2,5})$/, "$1");
    t = t.trim().replace(/^-+|-+$/g, "");
    if (t.length === before) break;
  }
  return t;
}

// 智能 Title Case（mnamer str_title_case）：首字母、连字符/句点后大写，冠词/连词小写，缩写大写。
export function strTitleCase(s) {
  const value = String(s || "");
  if (!value) return value;
  const lowercaseExceptions = new Set([
    "a", "an", "and", "as", "at", "but", "by", "de", "des", "du", "for", "from", "in",
    "is", "le", "nor", "of", "on", "or", "the", "to", "un", "une", "with", "via",
  ]);
  const uppercaseExceptions = new Set([
    "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "2d", "3d", "au", "aka",
    "atm", "bbc", "bff", "cia", "csi", "dc", "doa", "espn", "fbi", "ira", "jfk", "lol",
    "mlb", "mlk", "mtv", "nba", "nfl", "nhl", "nsfw", "nyc", "omg", "pga", "oj", "rsvp",
    "tnt", "tv", "ufc", "ufo", "uk", "usa", "vip", "wtf", "wwe", "wwi", "wwii", "xxx", "yolo",
  ]);
  const paddingChars = ".- ";
  const parenChars = "[](){}<>";
  const punctuationChars = parenChars + "\"!?$,-.:;@_`'";
  const partitionChars = paddingChars + punctuationChars;
  const stringLength = value.length;
  const findall = (str, sub) => {
    const result = [];
    let i = str.indexOf(sub);
    while (i !== -1) {
      result.push(i);
      i = str.indexOf(sub, i + 1);
    }
    return result;
  };

  let t = value.toLowerCase();
  const stringLower = t;
  t = t[0].toUpperCase() + t.slice(1);

  for (const char of paddingChars) {
    for (const pos of findall(t, char)) {
      if (pos + 1 === stringLength) break;
      t = t.slice(0, pos + 1) + t[pos + 1].toUpperCase() + t.slice(pos + 2);
    }
  }
  for (const char of parenChars) {
    for (const pos of findall(t, char)) {
      if (pos > 0 && !paddingChars.includes(t[pos - 1])) continue;
      if (pos + 1 < stringLength) t = t.slice(0, pos + 1) + t[pos + 1].toUpperCase() + t.slice(pos + 2);
    }
  }
  for (const exception of lowercaseExceptions) {
    for (const pos of findall(stringLower, exception)) {
      const isStart = pos < 2;
      if (isStart) continue;
      const prevChar = stringLower[pos - 1];
      const isLeftPartitioned = paddingChars.includes(prevChar);
      const wordLength = exception.length;
      const ends = pos + wordLength === stringLength;
      const nextChar = ends ? "" : stringLower[pos + wordLength];
      const isRightPartitioned = !ends && paddingChars.includes(nextChar);
      if (isLeftPartitioned && isRightPartitioned) {
        t = t.slice(0, pos) + exception + t.slice(pos + wordLength);
      }
    }
  }
  for (const exception of uppercaseExceptions) {
    for (const pos of findall(stringLower, exception)) {
      const isStart = pos === 0;
      const prevChar = isStart ? "" : stringLower[pos - 1];
      const isLeftPartitioned = isStart || partitionChars.includes(prevChar);
      const wordLength = exception.length;
      const ends = pos + wordLength === stringLength;
      const nextChar = ends ? "" : stringLower[pos + wordLength];
      const isRightPartitioned = ends || partitionChars.includes(nextChar);
      if (isLeftPartitioned && isRightPartitioned) {
        t = t.slice(0, pos) + exception.toUpperCase() + t.slice(pos + wordLength);
      }
    }
  }
  return t;
}

const FIELD_RE = /\{(\w+)(?::(\d{1,2}))?\}/g;

// mnamer 风格模板格式化。空值字段会连同其前导分隔符一起被折叠，
// 例如 S02E01.{quality}-{group}.mkv 在 quality/group 为空时变成 S02E01.mkv。
export function formatMediaName(template, fields, options = {}) {
  const { titleCase = false, replacements = null } = options;
  let out = "";
  let lastIndex = 0;
  for (const m of template.matchAll(FIELD_RE)) {
    out += template.slice(lastIndex, m.index);
    lastIndex = m.index + m[0].length;
    const key = m[1];
    const spec = m[2];
    let value = fields ? fields[key] : "";
    if (value === undefined || value === null || value === "") value = "";
    if (value !== "") {
      value = String(value);
      if (titleCase && (key === "series" || key === "name" || key === "title")) value = strTitleCase(value);
      if (replacements && (key === "series" || key === "name" || key === "title")) value = strReplace(value, replacements);
      if (spec && /^\d+$/.test(value)) value = value.padStart(Number(spec), "0");
      out += value;
    } else {
      // 空字段：折叠其前导分隔符（点/下划线/连字符/空格等）
      out = out.replace(/[ _.,;:/\-]+$/, "");
    }
  }
  out += template.slice(lastIndex);
  return strFixPadding(out);
}

const SUBTITLE_CONTAINERS = [".srt", ".ass", ".ssa", ".sub", ".idx", ".vtt"];

// 计算视频重命名后同目录字幕文件的伴随改名：oldName → newName 保持语言后缀不变。
// siblingNames 为同目录文件名数组。返回 [{ name, next }]。
export function subtitleCompanionMoves(oldName, newName, siblingNames) {
  const oldExt = extname(oldName);
  const oldStem = oldName.slice(0, -oldExt.length);
  const newStem = newName.slice(0, -extname(newName).length);
  const moves = [];
  for (const name of Array.isArray(siblingNames) ? siblingNames : []) {
    const ext = extname(name).toLowerCase();
    if (!SUBTITLE_CONTAINERS.includes(ext)) continue;
    const stem = name.slice(0, -ext.length);
    if (stem === oldStem) {
      moves.push({ name, next: newStem + ext });
    } else if (stem.startsWith(oldStem + ".")) {
      moves.push({ name, next: newStem + stem.slice(oldStem.length) + ext });
    }
  }
  return moves;
}

function extractSourceContext(sourceHint = "") {
  const hint = String(sourceHint || "").trim();
  if (!hint) return { dirs: [], fileStem: "" };
  let hintPath = hint;
  try {
    hintPath = decodeURIComponent(new URL(hint).pathname || "");
  } catch {
    try {
      hintPath = decodeURIComponent(hint);
    } catch {
      hintPath = hint;
    }
  }
  const sourceParts = hintPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!sourceParts.length) return { dirs: [], fileStem: "" };
  const last = sourceParts.at(-1) || "";
  const looksLikeFile = /\.[a-zA-Z0-9]{2,5}$/.test(last);
  const dirs = (looksLikeFile ? sourceParts.slice(0, -1) : sourceParts).reverse();
  const fileStem = looksLikeFile ? last.replace(/\.[^.]+$/, "") : "";
  return { dirs, fileStem };
}

// 统一解析媒体文件的季集、年份、中英文片名候选、技术标签与上下文来源，供重命名与 TMDb 补全复用。
export function analyzeMediaFile(fullPath, rootDir, sourceHint = "", options = {}) {
  const oldName = basename(fullPath);
  const extension = extname(oldName);
  const stem = extension ? oldName.slice(0, -extension.length) : oldName;
  const relPath = relative(rootDir, fullPath).replace(/\\/g, "/");
  const parentNames = dirname(relPath).split(/[\\/]/).filter((part) => part && part !== ".").reverse();
  const sourceCtx = extractSourceContext(sourceHint);
  const extraHints = (Array.isArray(options.extraHints) ? options.extraHints : [options.extraHints])
    .map((v) => String(v || "").trim())
    .filter(Boolean);

  const contextNames = [...parentNames, ...sourceCtx.dirs, ...extraHints];
  const combined = [...contextNames, stem].join(" ");

  const fromStem = parseExplicitSeasonEpisode(stem);
  const fromSourceFile =
    sourceCtx.fileStem && sourceCtx.fileStem !== stem
      ? parseExplicitSeasonEpisode(sourceCtx.fileStem)
      : { season: null, episode: null };
  let season = fromStem.season ?? fromSourceFile.season;
  let episode = fromStem.episode ?? fromSourceFile.episode;
  let episodeFromBare = false;

  if (season == null) {
    for (const dir of contextNames) {
      const fromDir = parseExplicitSeasonEpisode(dir);
      if (fromDir.season != null) {
        season = fromDir.season;
        break;
      }
    }
  }

  if (episode == null) {
    const bareEp = extractBareEpisodeNumber(stem, {
      hasSeason: season != null,
      sourceFileStem: sourceCtx.fileStem,
    });
    if (bareEp != null) {
      episode = bareEp;
      episodeFromBare = true;
    }
  }

  if (episode == null) {
    for (const dir of contextNames) {
      const fromDir = parseExplicitSeasonEpisode(dir);
      if (fromDir.episode != null) {
        episode = fromDir.episode;
        if (season == null && fromDir.season != null) season = fromDir.season;
        break;
      }
    }
  }

  const parsed = episode != null ? { season: season != null ? season : 1, episode } : null;

  const isEpisode = Boolean(parsed);
  const preferChinese = !options.language || /^zh/i.test(String(options.language));

  const rawStemTitle = isEpisode
    ? (episodeFromBare ? "" : extractSeriesTitleFromStem(stem))
    : extractMovieTitleFromStem(stem);
  const stemInfo = extractTitleCandidates(rawStemTitle);

  const contextInfos = [];
  for (const dir of contextNames) {
    if (isGenericContextDir(dir)) continue;
    const info = extractTitleCandidates(dir);
    if (info.primary) contextInfos.push({ dir, ...info });
  }
  const bestContextCjk = contextInfos.find((c) => c.cjk) || null;
  const bestContext = bestContextCjk || contextInfos[0] || null;

  const stemPrimary = preferChinese ? (stemInfo.cjk || stemInfo.primary) : stemInfo.primary;
  const stemIsBareYear = /^\d{4}$/.test(stemPrimary);
  const needsContextTitle = !stemPrimary || isTechOnlyTitle(stemPrimary) || (stemIsBareYear && Boolean(bestContext));
  const upgradedToContextCjk =
    !needsContextTitle &&
    preferChinese &&
    !stemInfo.cjk &&
    Boolean(bestContextCjk?.cjk);

  let title = "";
  if (needsContextTitle) {
    title = bestContext ? (preferChinese ? bestContext.cjk || bestContext.primary : bestContext.primary) : "";
    if (!title && stemIsBareYear && !isEpisode) title = stemPrimary;
  } else if (upgradedToContextCjk) {
    title = bestContextCjk.cjk;
  } else {
    title = stemPrimary;
  }

  let year = extractMediaYear(stem);
  if (!year) {
    for (const dir of contextNames) {
      year = extractMediaYear(dir);
      if (year) break;
    }
  }

  const tmdbId = extractTmdbId(stem) || contextNames.map(extractTmdbId).find(Boolean) || null;

  const searchTitles = [];
  const seen = new Set();
  const pushQuery = (q) => {
    const t = sanitizeMediaStem(q);
    if (!t || isTechOnlyTitle(t)) return;
    const key = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    searchTitles.push(t);
  };
  if (title) pushQuery(title);
  for (const c of stemInfo.candidates) pushQuery(c);
  for (const ci of contextInfos) {
    for (const c of ci.candidates) pushQuery(c);
  }

  return {
    oldName,
    extension,
    stem,
    contextNames,
    combined,
    isEpisode,
    season: parsed?.season ?? null,
    episode: parsed?.episode ?? null,
    year,
    tmdbId,
    title,
    stemTitle: stemPrimary,
    contextTitle: bestContext ? (preferChinese ? bestContext.cjk || bestContext.primary : bestContext.primary) : "",
    needsContextTitle,
    upgradedToContextCjk,
    searchTitle: searchTitles[0] || "",
    searchTitles,
  };
}

// 根据本地文件路径 + 源站来源提示，推测规范文件名。
// 剧集默认 compact：剧名-s02e01.mkv；电影默认 compact：片名 (年份) - 分辨率.mkv（缺失字段自动折叠）。
// 幂等不变量：已规范化文件再次执行返回 changed: false；含直接目标编号（vl-/ve-/vp-）的文件跳过重命名。
export function suggestMediaRename(fullPath, rootDir, sourceHint = "", style = "compact", options = {}) {
  const oldName = basename(fullPath);
  const extension = extname(oldName);
  const stem = extension ? oldName.slice(0, -extension.length) : oldName;

  // 显式携带 EMOS 目标编号（如 ve-12345.mkv / vl-201892.mkv）的文件不得改名破坏编号
  if (hasDirectTargetTag(stem)) {
    return { suggestedName: oldName, changed: false };
  }

  const analysis = analyzeMediaFile(fullPath, rootDir, sourceHint, options);
  const overrides = options.overrides || {};
  const hasOverrides = ["series", "name", "title", "year"].some((k) => Boolean(overrides[k]));
  const hasCustomTransform = Boolean(options.format) || options.titleCase === true || hasOverrides;
  const hasNoise = /(?:www\.|https?:\/\/|\u516c\u4f17\u53f7|\u5173\u6ce8|\u626b\u7801|\u52a0\u7fa4)/i.test(stem);

  if (analysis.isEpisode) {
    const currentHasStandard = /(?<![A-Za-z0-9])S\d{2}E\d{2,4}(?![A-Za-z0-9])/i.test(stem);
    // 无剧名上下文且文件名只有年份/空白前缀（如裸 2021.S01E03.Echoes）时保持原名避免破坏
    if (!analysis.title && !hasOverrides) {
      return { suggestedName: oldName, changed: false };
    }
    // 仅在默认无自定义模板/Title Case/联网覆盖，且未触发上下文中文升级/补全时提前保持幂等
    if (
      currentHasStandard &&
      !hasNoise &&
      !analysis.needsContextTitle &&
      !analysis.upgradedToContextCjk &&
      !hasCustomTransform
    ) {
      return { suggestedName: oldName, changed: false };
    }
  } else {
    // 电影场景：至少要有有效片名或联网覆盖
    if (!analysis.title && !hasOverrides) {
      return { suggestedName: oldName, changed: false };
    }
  }

  const resolution = extractMediaResolution(analysis.combined);
  const qualityTags = extractMediaKeywords(analysis.combined);
  const releaseGroup = extractReleaseGroup(stem) || extractReleaseGroup(analysis.contextNames.join(" "));
  const techParts = [resolution, qualityTags].filter(Boolean).join(".").split(".").filter(Boolean);
  const techSeen = new Set();
  const techUnique = [];
  for (const part of techParts) {
    const key = part.toLowerCase();
    if (!techSeen.has(key)) {
      techSeen.add(key);
      techUnique.push(part);
    }
  }
  const techSuffix = techUnique.join(".");
  const fields = {
    series: analysis.title,
    name: analysis.title,
    season: analysis.season ?? 1,
    episode: analysis.episode ?? "",
    year: analysis.year ? String(analysis.year) : "",
    resolution,
    quality: techSuffix,
    group: releaseGroup,
    extension,
    container: extension ? extension.slice(1) : "",
    title: "",
  };
  // 联网补全结果覆盖剧名/片名/集标题/年份
  for (const key of ["series", "name", "title", "year"]) {
    if (overrides[key]) fields[key] = overrides[key];
  }

  let format = options.format || "";
  if (analysis.isEpisode) {
    if (!format) format = style === "full" ? RENAME_FULL_TEMPLATE : RENAME_COMPACT_TEMPLATE;
  } else {
    // 自定义模板若只针对剧集（含 {season}/{episode}），电影改用电影模板，避免产出残缺 S01E
    if (!format || /\{(?:season|episode)(?::\d{1,2})?\}/.test(format)) {
      format = options.movieFormat || (style === "full" ? RENAME_MOVIE_FULL_TEMPLATE : RENAME_MOVIE_COMPACT_TEMPLATE);
    }
  }

  const canonical = formatMediaName(format, fields, {
    titleCase: options.titleCase === true,
    replacements: options.replacements || DEFAULT_REPLACEMENTS,
  });
  const suggestedName = safeDownloadName(canonical, oldName);
  return { suggestedName, changed: suggestedName !== oldName };
}
