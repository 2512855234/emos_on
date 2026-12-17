// 联网补全：用 TMDb 搜索剧集/电影，补齐剧名（series）、集标题（title）、年份（year）。
// 纯增量功能：任何失败都静默降级，调用方继续用本地解析结果，不影响自动队列。
import { formatMediaName, strTitleCase, strReplace, DEFAULT_REPLACEMENTS } from "./rename.mjs";

const TMDB_API = "https://api.themoviedb.org/3";
const TMDB_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时
const TMDB_CACHE_MAX = 200;

// 简单内存缓存：search/tv 与 search/movie 的结果按查询词缓存
const tmdbCache = new Map();

function tmdbCacheGet(key) {
  const entry = tmdbCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > TMDB_CACHE_TTL_MS) {
    tmdbCache.delete(key);
    return null;
  }
  return entry.data;
}

function tmdbCacheSet(key, data) {
  if (tmdbCache.size >= TMDB_CACHE_MAX) {
    const oldest = tmdbCache.keys().next().value;
    if (oldest !== undefined) tmdbCache.delete(oldest);
  }
  tmdbCache.set(key, { at: Date.now(), data });
}

function getTmdbLanguage(cfg) {
  return String(cfg?.aria2RenameLanguage || cfg?.renameLanguage || "zh-CN").trim() || "zh-CN";
}

async function tmdbJson(cfg, path, params = {}) {
  const apiKey = String(cfg.tmdbApiKey || "").trim();
  if (!apiKey) throw new Error("未配置 TMDb API Key");
  const url = new URL(TMDB_API + path);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("language", getTmdbLanguage(cfg));
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!r.ok) throw new Error("TMDb HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// 把本地解析出的标题规整成搜索词：去掉多余空格/分隔符，CJK 标题原样保留
export function normalizeSearchQuery(value) {
  const t = String(value || "").trim();
  if (!t) return "";
  return t.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeForMatch(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// 在 TMDb 搜索结果里挑最佳匹配：综合标题/原名精确匹配、年份匹配与投票数
function pickBestMatch(results, query, type, targetYear = null) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return null;
  const normalizedQuery = normalizeSearchQuery(query).toLowerCase();
  const compactQuery = normalizeForMatch(query);
  const yearNum = Number(targetYear) || null;

  let best = null;
  let bestScore = -Infinity;
  for (const item of list) {
    const title = String(item.title || item.name || "").trim();
    const origTitle = String(item.original_title || item.original_name || "").trim();
    const itemYear = Number(String(item.release_date || item.first_air_date || "").slice(0, 4)) || null;

    let score = 0;
    const titleLower = title.toLowerCase();
    const origLower = origTitle.toLowerCase();
    const titleCompact = normalizeForMatch(title);
    const origCompact = normalizeForMatch(origTitle);

    if (titleLower === normalizedQuery || (compactQuery && titleCompact === compactQuery)) score += 100;
    else if (origLower === normalizedQuery || (compactQuery && origCompact === compactQuery)) score += 95;
    else if (compactQuery && (titleCompact.includes(compactQuery) || origCompact.includes(compactQuery))) score += 30;

    if (yearNum && itemYear) {
      const diff = Math.abs(yearNum - itemYear);
      if (diff === 0) score += 50;
      else if (diff === 1) score += 20;
      else if (type === "movie") score -= 40;
      else if (itemYear > yearNum + 1) score -= 40;
    }

    const votes = Number(item.vote_count || 0);
    if (votes > 0) score += Math.min(12, Math.log10(1 + votes) * 3);

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best || list[0];
}

// 搜索电视剧并按季集补集标题
async function searchEpisode(cfg, query, season, episode, year = null) {
  const lang = getTmdbLanguage(cfg);
  const cleanQuery = normalizeSearchQuery(query);
  const searchYear = Number(season) === 1 && Number(year) >= 1900 ? Number(year) : null;
  const cacheKey = `tv:${lang}:${cleanQuery.toLowerCase()}:${searchYear || ""}`;
  let data = tmdbCacheGet(cacheKey);
  if (!data) {
    const params = { query: cleanQuery };
    if (searchYear) params.first_air_date_year = searchYear;
    data = await tmdbJson(cfg, "/search/tv", params);
    if (searchYear && (!Array.isArray(data?.results) || !data.results.length)) {
      data = await tmdbJson(cfg, "/search/tv", { query: cleanQuery });
    }
    tmdbCacheSet(cacheKey, data);
  }
  const show = pickBestMatch(data?.results, cleanQuery, "tv", year);
  if (!show) return null;
  const result = {
    tmdbId: Number(show.id) || null,
    mediaType: "tv",
    series: String(show.name || show.original_name || "").trim() || cleanQuery,
    originalTitle: String(show.original_name || "").trim(),
    title: "",
    year: String(show.first_air_date || "").slice(0, 4),
  };
  if (season && episode) {
    try {
      const cacheKeyEp = `tv-ep:${show.id}:${season}:${episode}:${lang}`;
      let epData = tmdbCacheGet(cacheKeyEp);
      if (!epData) {
        epData = await tmdbJson(cfg, `/tv/${show.id}/season/${season}/episode/${episode}`);
        tmdbCacheSet(cacheKeyEp, epData);
      }
      result.title = String(epData?.name || "").trim();
    } catch {
      // 单集接口失败不致命，剧名/年份仍然可用
    }
  }
  return result;
}

// 搜索电影
async function searchMovie(cfg, query, year = null) {
  const lang = getTmdbLanguage(cfg);
  const cleanQuery = normalizeSearchQuery(query);
  const searchYear = Number(year) >= 1900 ? Number(year) : null;
  const cacheKey = `movie:${lang}:${cleanQuery.toLowerCase()}:${searchYear || ""}`;
  let data = tmdbCacheGet(cacheKey);
  if (!data) {
    const params = { query: cleanQuery };
    if (searchYear) params.year = searchYear;
    data = await tmdbJson(cfg, "/search/movie", params);
    if (searchYear && (!Array.isArray(data?.results) || !data.results.length)) {
      data = await tmdbJson(cfg, "/search/movie", { query: cleanQuery });
    }
    tmdbCacheSet(cacheKey, data);
  }
  const movie = pickBestMatch(data?.results, cleanQuery, "movie", year);
  if (!movie) return null;
  const title = String(movie.title || movie.original_title || "").trim() || cleanQuery;
  return {
    tmdbId: Number(movie.id) || null,
    mediaType: "movie",
    series: title,
    name: title,
    originalTitle: String(movie.original_title || "").trim(),
    title: "",
    year: String(movie.release_date || "").slice(0, 4),
  };
}

// 入口：根据本地解析出的 parsed（含 searchTitle / searchTitles / season / episode / year）联网补全。
// 返回 { tmdbId, mediaType, series, name?, originalTitle, title, year } 或 null。任何异常都返回 null，绝不抛出。
export async function enrichMediaMetadata(cfg, parsed = {}) {
  try {
    const rawList = Array.isArray(parsed.searchTitles) && parsed.searchTitles.length
      ? parsed.searchTitles
      : [parsed.searchTitle || parsed.series || parsed.name];
    const queries = [];
    const seen = new Set();
    for (const item of rawList) {
      const q = normalizeSearchQuery(item);
      if (!q) continue;
      const key = q.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      queries.push(q);
    }
    if (!queries.length) return null;

    const season = Number(parsed.season);
    const episode = Number(parsed.episode);
    const year = Number(parsed.year) || null;
    const hasEpisode = parsed.episode != null && Number.isFinite(episode) && episode > 0;
    const effectiveSeason = parsed.season != null && Number.isFinite(season) && season >= 0 ? season : 1;

    for (const query of queries.slice(0, 3)) {
      const res = hasEpisode
        ? await searchEpisode(cfg, query, effectiveSeason, episode, year)
        : await searchMovie(cfg, query, year);
      if (res) return res;
    }
    return null;
  } catch {
    return null;
  }
}

// 把补全结果套用到命名模板上（供断言脚本和调用方预览）
export function applyEnrichedToTemplate(cfg, parsed, template, options = {}) {
  const fields = {
    series: parsed.series || parsed.searchTitle || "",
    name: parsed.name || parsed.searchTitle || "",
    title: parsed.title || "",
    year: parsed.year || "",
    season: parsed.season || 1,
    episode: parsed.episode || 1,
    resolution: parsed.resolution || "",
    quality: parsed.quality || "",
    group: parsed.group || "",
    container: parsed.container || "",
    extension: parsed.extension || "",
  };
  return formatMediaName(template, fields, {
    titleCase: options.titleCase === true,
    replacements: options.replacements || DEFAULT_REPLACEMENTS,
  });
}
