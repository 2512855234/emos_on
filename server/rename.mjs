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
  const match = raw.match(/\b(4320|2160|1440|1080|720|576|540|480)p\b/i);
  if (match) return `${Number(match[1])}p`;
  if (/\b8k\b/i.test(raw)) return "4320p";
  if (/\b(?:4k|uhd)\b/i.test(raw)) return "2160p";
  return "";
}

// 从路径文本中按出现顺序提取媒体关键词（分辨率/来源/编码/音频/HDR/平台/版本/字幕），用点号拼接
export function extractMediaKeywords(text) {
  const raw = String(text || "");
  if (!raw) return "";
  const patterns = [
    /(?:[^a-zA-Z0-9]|^)(2160p|4K|UHD|FHD|1080p|720p|480p|360p|240p|Ma10p)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(Dolby[ .]?Vision|HDR10\+?|HDR|SDR)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(Netflix|NF|Disney\+|HBO[ .]?Max|HBO|Amazon|AMZN|Prime|Apple[ .]?TV\+|iTunes)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(BDRip|BluRay|DVDRip|WEB-DL|WEBRip|WEBDL|HDTV|REMUX|WEB|BD|DVD)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(x265|x264|H265|H264|HEVC|AVC|MPEG4|10bit|8bit)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(DTS-HD|DTSHD|DTS[ .]?HD[ .]?MA|TrueHD|Atmos|DDP|DTS|AAC|AC3|FLAC|EAC3)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(REPACK|PROPER|INTERNAL|LIMITED|UNCUT|EXTENDED|UNCENSORED|UNRATED)(?:[^a-zA-Z0-9]|$)/gi,
    /(?:[^a-zA-Z0-9]|^)(CHS|CHT|ENG|\u53cc\u8bed|\u5b57\u5e55|\u4e2d\u5b57|\u82f1\u5b57)(?:[^a-zA-Z0-9]|$)/gi,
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
    if (!/^(?:web|webdl|webrip|bluray|bdrip|hdtv|remux|repack|proper|internal|chs|cht|eng|dts|aac|ac3|flac|hdr|sdr|dl|hd|uhd|p)$/i.test(group)) return group;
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

export function parseMediaEpisode(text) {
  const source = String(text || "");
  const patterns = [
    /\bS0*(\d{1,2})\s*E0*(\d{1,4})\b/i,
    /\b0*(\d{1,2})x0*(\d{1,4})\b/i,
    /\bSeason\s*0*(\d{1,2})\s*(?:Episode|Ep|E)\s*0*(\d{1,4})\b/i,
    /\u7b2c\s*([\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,4})\s*[\u5b63\u90e8]\s*\u7b2c?\s*0*(\d{1,4})\s*[\u96c6\u8bdd\u8a71]/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const season = parseChineseNumber(match[1]);
    const episode = Number(match[2]);
    if (Number.isFinite(season) && Number.isFinite(episode)) return { season, episode };
  }
  const seasonMatch = source.match(/(?:\bS0*(\d{1,2})\b|\bSeason\s*0*(\d{1,2})\b|\u7b2c\s*([\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,4})\s*[\u5b63\u90e8])/i);
  const episodeMatch = source.match(/(?:\b(?:Episode|Ep|E)\s*0*(\d{1,4})\b|\u7b2c?\s*0*(\d{1,4})\s*[\u96c6\u8bdd\u8a71])/i);
  const season = seasonMatch ? parseChineseNumber(seasonMatch[1] || seasonMatch[2] || seasonMatch[3]) : null;
  const episode = episodeMatch ? Number(episodeMatch[1] || episodeMatch[2]) : null;
  return Number.isFinite(episode) ? { season: Number.isFinite(season) ? season : 1, episode } : null;
}

export function cleanMediaTitle(text) {
  return sanitizeMediaStem(String(text || "")
    .replace(/^\[[^\]]+]\s*/, " ")
    .replace(/\u3010[^\u3011]*\u3011|\[[^\]]*]/g, " ")
    .replace(/\b(?:S\d{1,2}\s*E\d{1,4}|\d{1,2}x\d{1,4}|Season\s*\d{1,2}(?:\s*(?:Episode|Ep|E)\s*\d{1,4})?|(?:Episode|Ep|E)\s*\d{1,4})\b/ig, " ")
    .replace(/\u7b2c\s*[\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,4}\s*[\u5b63\u90e8](?:\s*\u7b2c?\s*\d{1,4}\s*[\u96c6\u8bdd\u8a71])?/g, " ")
    .replace(/\u7b2c\s*0*\d{1,4}\s*[\u96c6\u8bdd\u8a71]/g, " ")
    .replace(/\b(?:4320p|2160p|1440p|1080p|720p|576p|540p|480p|8k|4k|uhd|web(?:-?dl)?|webrip|bluray|bdrip|remux|hdtv|x26[45]|h26[45]|hevc|avc|aac|dts|atmos|hdr|dovi|dolby|10bit|8bit)\b.*$/i, " ")
    .replace(/(?:www\.|https?:\/\/|\u516c\u4f17\u53f7|\u5173\u6ce8|\u626b\u7801|\u52a0\u7fa4).*$/i, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s*-\s*$/g, " ")
    .replace(/\s+/g, " "));
}

// 判断提取出的「标题」是不是纯技术参数（如 4KHQHDR60FPS-GyWEB），而非真剧名。
// 真剧名通常含 CJK 或小写字母词；纯大写缩写 + 数字 + 技术标识视为无剧名，交回上下文补全。
export function isTechOnlyTitle(value) {
  const t = String(value || "").trim();
  if (!t) return true;
  if (/[\u4e00-\u9fff]/.test(t)) return false;
  if (/[a-z]{2,}/.test(t)) return false;
  const hasDigit = /\d/.test(t);
  const hasTech = /\b(?:4K|UHD|HDR|WEB|WEBRIP|BLURAY|REMUX|FHD|HD|HQ|FPS|8K)\b/i.test(t);
  return hasDigit || hasTech;
}

// ---------- mnamer 风格：命名模板引擎 ----------

// 默认替换：& → and、@ → at、; → ,（mnamer 的 replace_after 默认值）
export const DEFAULT_REPLACEMENTS = { "&": "and", "@": "at", ";": "," };

// 默认命名模板（保持既有 compact/full 行为不变）
export const RENAME_COMPACT_TEMPLATE = "{series}-s{season:02}e{episode:02}{extension}";
export const RENAME_FULL_TEMPLATE = "{series} - S{season:02}E{episode:02}.{quality}-{group}{extension}";
// 可选占位符：{series} 剧名 / {season} {episode} 季集 / {title} 集标题 / {name} 片名 / {year} 年份
//           {quality} 技术后缀 / {group} 发布组 / {container} 无点扩展名 / {extension} 带点扩展名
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

// 根据本地文件路径 + 源站来源提示，推测规范文件名（默认 compact：剧名-s02e01.mkv；full 保留旧行为）。
// 幂等不变量：目标命名必须保持 sXXeYY 连写，才能被 currentHasStandard 识别并避免无限重命名。
export function suggestMediaRename(fullPath, rootDir, sourceHint = "", style = "compact", options = {}) {
  const oldName = basename(fullPath);
  const extension = extname(oldName);
  const stem = extension ? oldName.slice(0, -extension.length) : oldName;
  const relPath = relative(rootDir, fullPath).replace(/\\/g, "/");
  const parentNames = dirname(relPath).split(/[\\/]/).filter((part) => part && part !== ".").reverse();
  // sourceHint 可能是完整 URL，也可能是源站逻辑路径（/quark_DL/剧名/第二季 1080P/01.mkv）
  let sourceNames = [];
  const hint = String(sourceHint || "");
  if (hint) {
    let hintPath = hint;
    try {
      hintPath = decodeURIComponent(new URL(hint).pathname || "");
    } catch {
      try { hintPath = decodeURIComponent(hint); } catch { hintPath = hint; }
    }
    const sourceParts = hintPath.split("/").filter(Boolean);
    sourceNames = sourceParts.slice(0, -1).reverse();
  }
  const contextNames = [...parentNames, ...sourceNames];
  const combined = [...contextNames, stem].join(" ");
  let parsed = parseMediaEpisode(combined);
  if (!parsed && /^\d{1,4}$/.test(stem)) {
    const seasonMatch = combined.match(/(?:\bS0*(\d{1,2})\b|\bSeason\s*0*(\d{1,2})\b|\u7b2c\s*([\u96f6\u3007\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\d]{1,4})\s*[\u5b63\u90e8])/i);
    const season = seasonMatch ? parseChineseNumber(seasonMatch[1] || seasonMatch[2] || seasonMatch[3]) : 1;
    parsed = { season: Number.isFinite(season) ? season : 1, episode: Number(stem) };
  }
  if (!parsed) return { suggestedName: oldName, changed: false };
  const currentHasStandard = /\bS\d{2}E\d{2,4}\b/i.test(stem);
  const hasNoise = /(?:www\.|https?:\/\/|\u516c\u4f17\u53f7|\u5173\u6ce8|\u626b\u7801|\u52a0\u7fa4)/i.test(stem);
  let title = cleanMediaTitle(stem);
  // 文件名自带「标题」如果其实是纯技术参数（如 4KHQHDR60FPS-GyWEB），
  // 即便已有 SXXEYY 标准标记，也要退回用上下文（父目录/源站路径）里的剧名补全。
  const needsContextTitle = isTechOnlyTitle(title);
  if (needsContextTitle) {
    title = contextNames.map(cleanMediaTitle).find((value) => value && !/^\d+$/.test(value) && !/^(?:S\d{1,2}|Season\s*\d+|\u7b2c.+\u5b63|\u7b2c\s*0*\d{1,4}\s*[\u96c6\u8bdd\u8a71])$/i.test(value)) || "";
  }
  // 仅在默认无自定义模板/Title Case/联网覆盖时，已含标准季集标记且自带真剧名才提前保持幂等。
  // 当启用自定义 format、titleCase 或 TMDb overrides 时，需按目标格式重算并由 suggestedName !== oldName 保证幂等。
  const overrides = options.overrides || {};
  const hasOverrides = ["series", "name", "title", "year"].some((k) => Boolean(overrides[k]));
  const hasCustomTransform = Boolean(options.format) || options.titleCase === true || hasOverrides;
  if (currentHasStandard && !hasNoise && !needsContextTitle && !hasCustomTransform) {
    return { suggestedName: oldName, changed: false };
  }
  if (!title && !hasOverrides) return { suggestedName: oldName, changed: false };
  const resolution = extractMediaResolution(combined);
  const qualityTags = extractMediaKeywords(combined);
  const releaseGroup = extractReleaseGroup(stem) || extractReleaseGroup(contextNames.join(" "));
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
  const yearMatch = combined.match(/\b(?:19|20)\d{2}\b/);
  const fields = {
    series: title,
    name: title,
    season: parsed.season || 1,
    episode: parsed.episode,
    year: yearMatch ? yearMatch[0] : "",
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
  const format = options.format || (style === "full" ? RENAME_FULL_TEMPLATE : RENAME_COMPACT_TEMPLATE);
  const canonical = formatMediaName(format, fields, {
    titleCase: options.titleCase === true,
    replacements: options.replacements || DEFAULT_REPLACEMENTS,
  });
  const suggestedName = safeDownloadName(canonical, oldName);
  return { suggestedName, changed: suggestedName !== oldName };
}
