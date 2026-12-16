// 上传目标识别：纯函数独立导出，供 scripts/check-identify.mjs 断言。
import { parseChineseNumber } from "./rename.mjs";

const EPISODE_CACHE_TTL_MS = 10 * 60 * 1000;
const EPISODE_CACHE_MAX = 200;
const CN_NUM = "[零〇一二两三四五六七八九十\\d]{1,4}";

export function parsePlainId(value) {
  if (value == null) return null;
  const m = String(value).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

export function normalizeForCompare(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function parseUploadFileName(fileName) {
  const normalizedPath = String(fileName || "").replace(/\\/g, "/");
  const parts = normalizedPath.split("/").filter(Boolean);
  const filePart = parts.at(-1) || normalizedPath;
  const parentPart = parts.length > 1 ? parts.at(-2) : "";
  const grandParentPart = parts.length > 2 ? parts.at(-3) : "";
  const base = filePart.replace(/\.[^.]+$/, "");
  const source = [grandParentPart, parentPart, base].filter(Boolean).join(" ");
  const direct = source.match(/\b(vl|ve|vp)[-_ ]?(\d+)\b/i);
  const parsed = {
    fileBase: base,
    searchTitle: "",
    season: null,
    episode: null,
    directTarget: direct ? { itemType: direct[1].toLowerCase(), itemId: Number(direct[2]) } : null,
  };

  const seasonEpisodePatterns = [
    /\bS0*(\d{1,2})\s*E0*(\d{1,4})\b/i,
    /\b0*(\d{1,2})x0*(\d{1,4})\b/i,
    new RegExp(`第\\s*(${CN_NUM})\\s*[季部]\\s*第?\\s*0*(\\d{1,4})\\s*[集话話]`),
  ];
  const seasonOnly =
    source.match(/\bS0*(\d{1,2})\b/i) ||
    source.match(new RegExp(`第\\s*(${CN_NUM})\\s*[季部]`));
  const episodeOnly =
    source.match(/\bE(?:P)?0*(\d{1,4})\b/i) ||
    source.match(/第?\s*0*(\d{1,4})\s*[集话話]/);

  for (const pattern of seasonEpisodePatterns) {
    const match = source.match(pattern);
    if (match) {
      parsed.season = parseChineseNumber(match[1]);
      parsed.episode = Number(match[2]);
      break;
    }
  }
  if (parsed.season == null && seasonOnly) parsed.season = parseChineseNumber(seasonOnly[1]);
  if (parsed.episode == null && episodeOnly) parsed.episode = Number(episodeOnly[1]);

  let title = source
    .replace(/\b(vl|ve|vp)[-_ ]?\d+\b/gi, " ")
    .replace(/【[^】]*】|\[[^\]]*]|\([^)]+\)/g, " ")
    .replace(/\bS\d{1,2}\s*E\d{1,4}\b/gi, " ")
    .replace(/\b\d{1,2}x\d{1,4}\b/gi, " ")
    .replace(new RegExp(`第\\s*${CN_NUM}\\s*[季部]\\s*第?\\s*\\d{1,4}\\s*[集话話]`, "g"), " ")
    .replace(new RegExp(`第\\s*${CN_NUM}\\s*[季部]`, "g"), " ")
    .replace(/第?\s*\d{1,4}\s*[集话話]/g, " ")
    .replace(/\bE(?:P)?\d{1,4}\b/gi, " ");

  const technical = title.search(
    /\b(2160p|1080p|720p|480p|4k|uhd|web|webrip|web-dl|bluray|bdrip|hdrip|hdtv|remux|x264|x265|h264|h265|hevc|avc|aac|dts|atmos|hdr|dovi|dv|10bit|8bit|chs|cht|gb|big5|nf|amzn|dsnp|hmax)\b/i
  );
  if (technical > 1) title = title.slice(0, technical);

  const year = title.match(/(?:^|[ ._\-])((?:19|20)\d{2})(?:[ ._\-]|$)/);
  if (year && year.index > 1) title = title.slice(0, year.index);

  title = title
    .replace(/[._]+/g, " ")
    .replace(/\s*-\s*/g, " ")
    .replace(/\b(中字|内封|简体|繁体|双语|官方|字幕|高清|蓝光)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!title) {
    const isSeasonDir = (s) => /^(?:S\d{1,2}|Season\s*\d+|第\s*[零〇一二两三四五六七八九十\d]{1,4}\s*[季部])$/i.test(String(s || "").trim());
    if (parentPart && !isSeasonDir(parentPart)) title = parentPart;
    else if (grandParentPart && !isSeasonDir(grandParentPart)) title = grandParentPart;
  }
  parsed.searchTitle = title;
  return parsed;
}

export function findEpisodeMatch(episodes, parsed) {
  if (!parsed?.episode) return null;
  const episode = Number(parsed.episode);
  const season = parsed.season == null ? null : Number(parsed.season);
  const matches = episodes.filter((item) => {
    const sameEpisode = Number(item.episode_number) === episode;
    const sameSeason = season == null || Number(item.season_number) === season;
    return sameEpisode && sameSeason;
  });
  return matches.length === 1 ? matches[0] : null;
}

export function createIdentifier(emosJson) {
  const episodeCache = new Map();

  function setEpisodeCache(id, episodes) {
    if (episodeCache.size >= EPISODE_CACHE_MAX) {
      const oldest = episodeCache.keys().next().value;
      if (oldest !== undefined) episodeCache.delete(oldest);
    }
    episodeCache.set(id, { at: Date.now(), episodes });
  }

  async function searchVideos(cfg, query, type = "", pageSize = 12) {
    const params = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_media: "" });
    if (type) params.set("type", type);
    let listError = null;
    let listItems = [];
    try {
      const list = await emosJson(cfg, "/api/video/list?" + params.toString());
      listItems = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    } catch (e) {
      listError = e;
    }
    if (listItems.length) return listItems;

    const fallbackParams = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_genre: "1" });
    if (type) fallbackParams.set("type", type);
    try {
      const fallback = await emosJson(cfg, "/api/video/search?" + fallbackParams.toString());
      return Array.isArray(fallback?.items) ? fallback.items : Array.isArray(fallback) ? fallback : [];
    } catch (e) {
      if (e?.authFailed || listError?.authFailed) e.authFailed = true;
      throw e;
    }
  }

  async function fetchSeasons(cfg, videoId) {
    const id = parsePlainId(videoId);
    if (!id) return [];
    const data = await emosJson(cfg, `/api/video/${encodeURIComponent(id)}/season`);
    return Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
  }

  async function fetchEpisodes(cfg, videoId, { forceRefresh = false } = {}) {
    const id = parsePlainId(videoId);
    if (!id) return [];
    const cached = episodeCache.get(id);
    if (!forceRefresh && cached && Date.now() - cached.at < EPISODE_CACHE_TTL_MS) return cached.episodes;
    const data = await emosJson(cfg, `/api/video/${encodeURIComponent(id)}/episode?season_number`);
    const episodes = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    setEpisodeCache(id, episodes);
    return episodes;
  }

  async function identifyFile(cfg, fileName) {
    const parsed = parseUploadFileName(fileName);
    if (parsed.directTarget) {
      return { ...parsed.directTarget, label: "文件名中的目标编号", confidence: "high", parsed };
    }
    if (!parsed.searchTitle) return null;

    const videos = await searchVideos(cfg, parsed.searchTitle, "", 8);
    if (!videos.length) return null;

    const normalizedQuery = normalizeForCompare(parsed.searchTitle);
    const exact = videos.find((v) => normalizeForCompare(v.video_title) === normalizedQuery);

    if (parsed.episode) {
      const tv = (exact?.video_type === "tv" ? exact : null) || videos.find((v) => v.video_type === "tv");
      if (!tv) return null;
      const episodes = await fetchEpisodes(cfg, tv.video_id);
      const match = findEpisodeMatch(episodes, parsed);
      if (!match) return null;
      const itemId = parsePlainId(match.item_id) || parsePlainId(match.episode_id);
      if (!itemId) return null;
      return {
        itemType: "ve",
        itemId,
        label: `${tv.video_title || "电视剧"} S${String(match.season_number ?? parsed.season ?? 1).padStart(2, "0")}E${String(match.episode_number ?? parsed.episode).padStart(2, "0")}`,
        confidence: "high",
        parsed,
      };
    }

    const candidate = exact || (videos.length === 1 ? videos[0] : null);
    if (candidate?.video_type === "movie") {
      const itemId = parsePlainId(candidate.item_id) || parsePlainId(candidate.video_id);
      if (!itemId) return null;
      return {
        itemType: "vl",
        itemId,
        label: candidate.video_title || "电影",
        confidence: exact ? "high" : "medium",
        parsed,
      };
    }
    return null;
  }

  return { identifyFile, searchVideos, fetchSeasons, fetchEpisodes };
}
