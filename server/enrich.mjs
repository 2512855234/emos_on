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

// 在 TMDb 搜索结果里挑最佳匹配：优先精确等于查询词的结果，否则取投票数最高的
function pickBestMatch(results, query, type) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return null;
  const normalizedQuery = normalizeSearchQuery(query).toLowerCase();
  const exact = list.find((item) => {
    const name = String(item.title || item.name || "").toLowerCase();
    return name === normalizedQuery || name.replace(/\s+/g, "") === normalizedQuery.replace(/\s+/g, "");
  });
  if (exact) return exact;
  const rated = list.filter((item) => item.vote_count > 0).sort((a, b) => b.vote_count - a.vote_count);
  if (rated.length) return rated[0];
  return list[0];
}

// 搜索电视剧并按季集补集标题
async function searchEpisode(cfg, query, season, episode) {
  const lang = getTmdbLanguage(cfg);
  const cacheKey = `tv:${lang}:${normalizeSearchQuery(query).toLowerCase()}`;
  let data = tmdbCacheGet(cacheKey);
  if (!data) {
    data = await tmdbJson(cfg, "/search/tv", { query: normalizeSearchQuery(query) });
    tmdbCacheSet(cacheKey, data);
  }
  const show = pickBestMatch(data?.results, query, "tv");
  if (!show) return null;
  const result = {
    series: String(show.name || show.original_name || "").trim() || query,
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
async function searchMovie(cfg, query) {
  const lang = getTmdbLanguage(cfg);
  const cacheKey = `movie:${lang}:${normalizeSearchQuery(query).toLowerCase()}`;
  let data = tmdbCacheGet(cacheKey);
  if (!data) {
    data = await tmdbJson(cfg, "/search/movie", { query: normalizeSearchQuery(query) });
    tmdbCacheSet(cacheKey, data);
  }
  const movie = pickBestMatch(data?.results, query, "movie");
  if (!movie) return null;
  return {
    series: String(movie.title || movie.original_title || "").trim() || query,
    name: String(movie.title || movie.original_title || "").trim() || query,
    title: "",
    year: String(movie.release_date || "").slice(0, 4),
  };
}

// 入口：根据本地解析出的 parsed（含 searchTitle / season / episode）联网补全。
// 返回 { series, name?, title, year } 或 null。任何异常都返回 null，绝不抛出。
export async function enrichMediaMetadata(cfg, parsed = {}) {
  try {
    const query = normalizeSearchQuery(parsed.searchTitle || parsed.series || parsed.name);
    if (!query) return null;
    const season = Number(parsed.season);
    const episode = Number(parsed.episode);
    const hasEpisode = Number.isFinite(season) && Number.isFinite(episode);
    if (hasEpisode) {
      return await searchEpisode(cfg, query, season, episode);
    }
    return await searchMovie(cfg, query);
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
