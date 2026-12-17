// 上传目标识别：纯函数独立导出，供 scripts/check-identify.mjs 断言。
import { enrichMediaMetadata } from "./enrich.mjs";
import {
  extractBareEpisodeNumber,
  extractMediaYear,
  extractMovieTitleFromStem,
  extractSeriesTitleFromStem,
  extractTitleCandidates,
  extractTmdbId,
  hasCjkText,
  isGenericContextDir,
  isTechOnlyTitle,
  parseExplicitSeasonEpisode,
  sanitizeMediaStem,
} from "./rename.mjs";

const EPISODE_CACHE_TTL_MS = 10 * 60 * 1000;
const EPISODE_CACHE_MAX = 200;
const EPISODE_MISS_REFRESH_COOLDOWN_MS = 15 * 1000;
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;

const DIRECT_TARGET_RE = /(?<![A-Za-z0-9])(vl|ve|vp)[-_ ]?(\d+)(?![A-Za-z0-9])/i;

export function parsePlainId(value) {
  if (value == null) return null;
  const m = String(value).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

export function normalizeForCompare(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function splitHintPath(rawHint = "") {
  const hint = String(rawHint || "").trim();
  if (!hint) return { dirs: [], fileBase: "" };
  let decoded = hint;
  try {
    decoded = decodeURIComponent(new URL(hint).pathname || "");
  } catch {
    try {
      decoded = decodeURIComponent(hint);
    } catch {
      decoded = hint;
    }
  }
  const parts = decoded.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return { dirs: [], fileBase: "" };
  const last = parts.at(-1) || "";
  const looksLikeFile = /\.[a-zA-Z0-9]{2,5}$/.test(last);
  const dirs = (looksLikeFile ? parts.slice(0, -1) : parts).reverse();
  const fileBase = looksLikeFile ? last.replace(/\.[^.]+$/, "") : "";
  return { dirs, fileBase };
}

export function parseUploadFileName(fileName, context = {}) {
  const normalizedPath = String(fileName || "").replace(/\\/g, "/");
  const parts = normalizedPath.split("/").filter(Boolean);
  const filePart = parts.at(-1) || normalizedPath;
  const localDirs = parts.slice(0, -1).reverse();
  const base = filePart.replace(/\.[^.]+$/, "");

  const sourceHint = splitHintPath(context?.sourcePath || context?.alistPath || "");
  const origBase = String(context?.originalName || "").trim().replace(/\.[^.]+$/, "");
  const quarkTitle = String(context?.quarkTitle || "").trim();
  const allDirs = [...localDirs, ...sourceHint.dirs, ...(quarkTitle ? [quarkTitle] : [])];

  // 1. 直接目标编号（ve-xxx / vl-xxx / vp-xxx）
  const directSource = [base, origBase, ...localDirs].filter(Boolean).join(" ");
  const direct = directSource.match(DIRECT_TARGET_RE);

  // 2. 显式 TMDb ID（来自补全元数据或文件名/目录标签 {tmdb-xxx}）
  const tmdbId =
    (Number(context?.tmdbId) > 0 ? Number(context.tmdbId) : null) ||
    extractTmdbId(base) ||
    extractTmdbId(origBase) ||
    allDirs.map(extractTmdbId).find(Boolean) ||
    null;

  // 3. 季集解析：优先文件自身（含 origBase 与 sourceHint 原始文件名），再从父目录补齐季号，最后再检查纯数字/去重文件名与父目录单集号
  const fromBase = parseExplicitSeasonEpisode(base);
  const fromOrig = origBase && origBase !== base ? parseExplicitSeasonEpisode(origBase) : { season: null, episode: null };
  const fromSourceFile =
    sourceHint.fileBase && sourceHint.fileBase !== base && sourceHint.fileBase !== origBase
      ? parseExplicitSeasonEpisode(sourceHint.fileBase)
      : { season: null, episode: null };
  let season = fromBase.season ?? fromOrig.season ?? fromSourceFile.season;
  let episode = fromBase.episode ?? fromOrig.episode ?? fromSourceFile.episode;
  let episodeFromBare = false;

  if (season == null) {
    for (const dir of allDirs) {
      const fromDir = parseExplicitSeasonEpisode(dir);
      if (fromDir.season != null) {
        season = fromDir.season;
        break;
      }
    }
  }

  if (episode == null) {
    const bareEp = extractBareEpisodeNumber(base, {
      hasSeason: season != null,
      sourceFileStem: sourceHint.fileBase || origBase,
    });
    if (bareEp != null) {
      episode = bareEp;
      episodeFromBare = true;
    }
  }

  if (episode == null) {
    for (const dir of allDirs) {
      const fromDir = parseExplicitSeasonEpisode(dir);
      if (fromDir.episode != null) {
        episode = fromDir.episode;
        if (season == null && fromDir.season != null) season = fromDir.season;
        break;
      }
    }
  }

  const isEpisode = episode != null;

  // 4. 年份提取：优先文件名，再原文件名，再最近父目录
  let year = extractMediaYear(base) || extractMediaYear(origBase);
  if (!year) {
    for (const dir of allDirs) {
      year = extractMediaYear(dir);
      if (year) break;
    }
  }

  // 5. 多候选片名提取：优先中文片名（匹配 EMOS video_title），同时保留英文/原名用于回退与二次校验
  const cjkBucket = [];
  const otherBucket = [];
  const fullBucket = [];
  const seen = new Set();

  const addCandidate = (bucket, value) => {
    const clean = sanitizeMediaStem(value);
    if (!clean || isTechOnlyTitle(clean)) return;
    const norm = normalizeForCompare(clean);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    bucket.push(clean);
  };

  const collectFromText = (rawText, { isStem = false, skipGeneric = false } = {}) => {
    const raw = String(rawText || "").trim();
    if (!raw) return;
    if (skipGeneric && isGenericContextDir(raw)) return;
    const cleaned = isStem
      ? (isEpisode ? extractSeriesTitleFromStem(raw) : extractMovieTitleFromStem(raw))
      : extractMovieTitleFromStem(raw);
    if (!cleaned) return;
    // 裸 4 位年份作为剧集前缀且存在上下文目录时，不优先当片名（如 2021.S01E03.Echoes）
    if (isStem && isEpisode && /^\d{4}$/.test(cleaned) && allDirs.some((d) => !isGenericContextDir(d))) {
      return;
    }
    const info = extractTitleCandidates(cleaned);
    if (info.cjk) addCandidate(cjkBucket, info.cjk);
    for (const o of info.others) {
      addCandidate(hasCjkText(o) ? cjkBucket : otherBucket, o);
    }
    for (const c of info.candidates) {
      addCandidate(hasCjkText(c) ? fullBucket : otherBucket, c);
    }
  };

  // 文件名本身最优先（纯数字/前导集号文件名不取片名），其次本地父目录与来源目录（跳过网盘根/季目录等通用目录名）
  if (!episodeFromBare) collectFromText(base, { isStem: true });
  for (const dir of localDirs) collectFromText(dir, { skipGeneric: true });
  for (const dir of sourceHint.dirs) collectFromText(dir, { skipGeneric: true });
  if (origBase && origBase !== base && extractBareEpisodeNumber(origBase, { hasSeason: season != null }) == null) {
    collectFromText(origBase, { isStem: true });
  }
  if (
    sourceHint.fileBase &&
    sourceHint.fileBase !== base &&
    sourceHint.fileBase !== origBase &&
    extractBareEpisodeNumber(sourceHint.fileBase, { hasSeason: season != null }) == null
  ) {
    collectFromText(sourceHint.fileBase, { isStem: true });
  }
  if (quarkTitle) collectFromText(quarkTitle, { skipGeneric: true });

  const searchTitles = [...cjkBucket, ...otherBucket, ...fullBucket];

  return {
    fileBase: base,
    searchTitle: searchTitles[0] || "",
    searchTitles,
    season,
    episode,
    year,
    tmdbId,
    mediaType: context?.mediaType || (isEpisode ? "tv" : "movie"),
    directTarget: direct ? { itemType: direct[1].toLowerCase(), itemId: Number(direct[2]) } : null,
  };
}

export function findEpisodeMatch(episodes, parsed) {
  if (parsed?.episode == null) return null;
  const episode = Number(parsed.episode);
  if (!Number.isFinite(episode)) return null;
  const season = parsed.season == null ? null : Number(parsed.season);
  const matches = (Array.isArray(episodes) ? episodes : []).filter((item) => {
    const sameEpisode = Number(item.episode_number) === episode;
    const sameSeason = season == null || Number(item.season_number) === season;
    return sameEpisode && sameSeason;
  });
  if (matches.length === 1) return matches[0];
  // 未指定季号且同时命中特典（S00）与正片（S01+）时，优先唯一正片
  if (season == null && matches.length > 1) {
    const regular = matches.filter((item) => Number(item.season_number) > 0);
    if (regular.length === 1) return regular[0];
  }
  return null;
}

function getVideoYear(video) {
  const raw = String(video?.video_date_air || video?.date_air || video?.release_date || "").slice(0, 4);
  const y = Number(raw);
  return Number.isFinite(y) && y >= 1800 && y <= 2100 ? y : null;
}

function getVideoTitleNorms(video) {
  const vTitle = normalizeForCompare(video?.video_title);
  const vOrigin = normalizeForCompare(video?.video_origin_title || video?.origin_title || video?.original_title);
  const aliases = [];
  if (Array.isArray(video?.titles)) {
    for (const entry of video.titles) {
      const text = typeof entry === "string" ? entry : entry?.title || entry?.name || "";
      const norm = normalizeForCompare(text);
      if (norm) aliases.push(norm);
    }
  }
  return { vTitle, vOrigin, aliases };
}

export function scoreVideoCandidate(video, parsed, { totalTypedCount = 1 } = {}) {
  const expectedType = parsed?.episode != null ? "tv" : "movie";
  if (video?.video_type && video.video_type !== expectedType) {
    return { score: -1000, eligible: false, yearConflict: false, tmdbMatched: false, titleMatched: false };
  }

  const parsedTmdbId = Number(parsed?.tmdbId) || null;
  const videoTmdbId = Number(video?.tmdb_id) || null;
  if (parsedTmdbId && videoTmdbId && parsedTmdbId === videoTmdbId) {
    return { score: 1000, eligible: true, yearConflict: false, tmdbMatched: true, titleMatched: true };
  }

  const rawQueries = Array.isArray(parsed?.searchTitles) && parsed.searchTitles.length
    ? parsed.searchTitles
    : parsed?.searchTitle
      ? [parsed.searchTitle]
      : [];
  const queryNorms = [];
  const seen = new Set();
  for (const q of rawQueries) {
    const norm = normalizeForCompare(q);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      queryNorms.push(norm);
    }
  }
  if (!queryNorms.length) {
    return { score: -1000, eligible: false, yearConflict: false, tmdbMatched: false, titleMatched: false };
  }

  const { vTitle, vOrigin, aliases } = getVideoTitleNorms(video);
  const titleExact = Boolean(vTitle && queryNorms.includes(vTitle));
  const originExact = Boolean(vOrigin && queryNorms.includes(vOrigin));
  const aliasExact = aliases.some((a) => queryNorms.includes(a));

  let score = 0;
  let titleMatched = false;

  if (titleExact) {
    score += 100;
    titleMatched = true;
    if (vTitle === queryNorms[0]) score += 10;
  } else if (originExact) {
    score += 95;
    titleMatched = true;
  } else if (aliasExact) {
    score += 90;
    titleMatched = true;
  }

  // 双重命中加分：中译名与原名同时命中不同候选词（如 可能的爱 + 가능한 사랑，或 沙丘 + Dune）
  if (titleExact && originExact && vTitle !== vOrigin) {
    score += 30;
  }

  // 非精确命中：仅在同类型结果唯一、前缀高度贴合且无年份冲突时允许中等置信度回退
  if (!titleMatched && totalTypedCount === 1 && vTitle) {
    for (const q of queryNorms) {
      if (q.length < 2) continue;
      if (vTitle.startsWith(q) || q.startsWith(vTitle)) {
        const ratio = Math.min(vTitle.length, q.length) / Math.max(vTitle.length, q.length);
        if (ratio >= 0.6) {
          score += 55;
          titleMatched = true;
          break;
        }
      }
    }
  }

  if (!titleMatched) {
    return { score: 0, eligible: false, yearConflict: false, tmdbMatched: false, titleMatched: false };
  }

  // 年份评分与防误匹配保护
  let yearConflict = false;
  const parsedYear = Number(parsed?.year) || null;
  const vYear = getVideoYear(video);
  if (parsedYear && vYear) {
    const diff = Math.abs(parsedYear - vYear);
    if (expectedType === "movie") {
      if (diff === 0) score += 40;
      else if (diff === 1) score += 15;
      else {
        score -= 100;
        yearConflict = true;
      }
    } else {
      const seasonNum = Number(parsed?.season) || 1;
      if (diff === 0) {
        score += 40;
      } else if (seasonNum <= 1) {
        if (diff === 1) score += 15;
        else {
          score -= 80;
          yearConflict = true;
        }
      } else {
        // 多季剧集文件名常带当季播出年份，可能晚于第一季首播年（如亿万 2016 首播、S07 2023）
        if (vYear <= parsedYear && parsedYear - vYear <= seasonNum * 4 + 4) {
          score += 5;
        } else if (vYear > parsedYear + 1 || parsedYear - vYear > seasonNum * 4 + 8) {
          score -= 80;
          yearConflict = true;
        }
      }
    }
  }

  return {
    score,
    eligible: !yearConflict && score >= 50,
    yearConflict,
    tmdbMatched: false,
    titleMatched,
  };
}

export function pickBestVideoMatch(videos, parsed) {
  const expectedType = parsed?.episode != null ? "tv" : "movie";
  const all = Array.isArray(videos) ? videos : [];
  const typed = all.filter((v) => !v?.video_type || v.video_type === expectedType);
  if (!typed.length) {
    return { match: null, confidence: null, ambiguous: false, tied: [], typedCount: 0, rawCount: all.length };
  }

  const scored = typed
    .map((video) => ({ video, ...scoreVideoCandidate(video, parsed, { totalTypedCount: typed.length }) }))
    .filter((entry) => entry.eligible)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) {
    return { match: null, confidence: null, ambiguous: false, tied: [], typedCount: typed.length, rawCount: all.length };
  }

  const topScore = scored[0].score;
  const tied = scored.filter((entry) => entry.score === topScore);
  if (tied.length === 1) {
    return {
      match: tied[0].video,
      confidence: topScore >= 100 ? "high" : "medium",
      ambiguous: false,
      tied: [tied[0].video],
      typedCount: typed.length,
      rawCount: all.length,
    };
  }

  return {
    match: null,
    confidence: null,
    ambiguous: true,
    tied: tied.map((entry) => entry.video),
    typedCount: typed.length,
    rawCount: all.length,
  };
}

function formatCandidateList(videos) {
  return videos
    .slice(0, 4)
    .map((v) => {
      const y = getVideoYear(v);
      return `${v.video_title || "未命名"}${y ? ` (${y})` : ""}`;
    })
    .join(" / ");
}

function formatEpisodeTag(parsed) {
  const s = parsed?.season != null ? `S${String(parsed.season).padStart(2, "0")}` : "";
  const e = parsed?.episode != null ? `E${String(parsed.episode).padStart(2, "0")}` : "";
  return `${s}${e}` || "目标集";
}

export function createIdentifier(emosJson, { episodeMissRefreshCooldownMs = EPISODE_MISS_REFRESH_COOLDOWN_MS } = {}) {
  const episodeCache = new Map();
  const searchCache = new Map();

  function setEpisodeCache(id, episodes) {
    if (episodeCache.size >= EPISODE_CACHE_MAX) {
      const oldest = episodeCache.keys().next().value;
      if (oldest !== undefined) episodeCache.delete(oldest);
    }
    episodeCache.set(id, { at: Date.now(), episodes });
  }

  function getSearchCache(key) {
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
      searchCache.delete(key);
      return null;
    }
    return entry.items;
  }

  function setSearchCache(key, items) {
    if (!Array.isArray(items) || !items.length) return;
    if (searchCache.size >= SEARCH_CACHE_MAX) {
      const oldest = searchCache.keys().next().value;
      if (oldest !== undefined) searchCache.delete(oldest);
    }
    searchCache.set(key, { at: Date.now(), items });
  }

  async function searchVideos(cfg, query, type = "", pageSize = 20) {
    const baseKey = String(cfg?.apiBaseUrl || cfg?.uploadApiBaseUrl || "");
    const cacheKey = `q:${baseKey}:${type}:${pageSize}:${String(query || "").trim().toLowerCase()}`;
    const cached = getSearchCache(cacheKey);
    if (cached) return cached;

    const params = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_media: "" });
    if (type) params.set("type", type);
    let listError = null;
    let listItems = [];
    try {
      const list = await emosJson(cfg, "/api/video/list?" + params.toString());
      listItems = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    } catch (e) {
      if (e?.authFailed) throw e;
      listError = e;
    }
    if (listItems.length) {
      setSearchCache(cacheKey, listItems);
      return listItems;
    }

    const fallbackParams = new URLSearchParams({ title: query, page: "1", page_size: String(pageSize), with_genre: "1" });
    if (type) fallbackParams.set("type", type);
    try {
      const fallback = await emosJson(cfg, "/api/video/search?" + fallbackParams.toString());
      const items = Array.isArray(fallback?.items) ? fallback.items : Array.isArray(fallback) ? fallback : [];
      if (items.length) setSearchCache(cacheKey, items);
      return items;
    } catch (e) {
      if (e?.authFailed || listError?.authFailed) e.authFailed = true;
      throw e;
    }
  }

  async function searchVideosByTmdbId(cfg, tmdbId, type = "") {
    const id = parsePlainId(tmdbId);
    if (!id) return [];
    const baseKey = String(cfg?.apiBaseUrl || cfg?.uploadApiBaseUrl || "");
    const cacheKey = `tmdb:${baseKey}:${type}:${id}`;
    const cached = getSearchCache(cacheKey);
    if (cached) return cached;

    const params = new URLSearchParams({ tmdb_id: String(id), page: "1", page_size: "10", with_media: "" });
    if (type) params.set("type", type);
    try {
      const list = await emosJson(cfg, "/api/video/list?" + params.toString());
      const items = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
      const matched = items.filter((v) => Number(v?.tmdb_id) === id && (!type || !v.video_type || v.video_type === type));
      if (matched.length) setSearchCache(cacheKey, matched);
      return matched;
    } catch (e) {
      if (e?.authFailed) throw e;
      return [];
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

  async function resolveMatchedVideo(cfg, video, parsed, confidence = "high") {
    if (!video) return { target: null, reason: "" };
    if (parsed.episode != null) {
      const vid = parsePlainId(video.video_id);
      const cachedBefore = vid ? episodeCache.get(vid) : null;
      const fromCache = Boolean(cachedBefore && Date.now() - cachedBefore.at < EPISODE_CACHE_TTL_MS);
      let episodes = await fetchEpisodes(cfg, video.video_id);
      let match = findEpisodeMatch(episodes, parsed);
      if (!match && fromCache && Date.now() - cachedBefore.at >= episodeMissRefreshCooldownMs) {
        episodes = await fetchEpisodes(cfg, video.video_id, { forceRefresh: true });
        match = findEpisodeMatch(episodes, parsed);
      }
      if (!match) {
        return {
          target: null,
          reason: `已匹配剧集《${video.video_title || video.video_id}》，但未找到 ${formatEpisodeTag(parsed)}`,
        };
      }
      const itemId = parsePlainId(match.item_id) || parsePlainId(match.episode_id);
      if (!itemId) {
        return { target: null, reason: `剧集《${video.video_title || video.video_id}》缺少单集编号` };
      }
      return {
        target: {
          itemType: "ve",
          itemId,
          label: `${video.video_title || "电视剧"} S${String(match.season_number ?? parsed.season ?? 1).padStart(2, "0")}E${String(match.episode_number ?? parsed.episode).padStart(2, "0")}`,
          confidence,
          parsed,
        },
        reason: "",
      };
    }

    const itemId = parsePlainId(video.item_id) || parsePlainId(video.video_id);
    if (!itemId) {
      return { target: null, reason: `影片《${video.video_title || "未知"}》缺少目标编号` };
    }
    const year = getVideoYear(video);
    return {
      target: {
        itemType: "vl",
        itemId,
        label: `${video.video_title || "电影"}${year ? ` (${year})` : ""}`,
        confidence,
        parsed,
      },
      reason: "",
    };
  }

  async function tryResolveFromVideos(cfg, videos, parsed) {
    const picked = pickBestVideoMatch(videos, parsed);
    if (picked.match) {
      return await resolveMatchedVideo(cfg, picked.match, parsed, picked.confidence);
    }
    // 同名多部电视剧：若只有一部包含目标 SxxExx 集数，自动消歧
    if (picked.ambiguous && parsed.episode != null && picked.tied.length <= 4) {
      const epHits = [];
      for (const candidate of picked.tied) {
        const res = await resolveMatchedVideo(cfg, candidate, parsed, "medium");
        if (res.target) epHits.push(res.target);
      }
      if (epHits.length === 1) {
        return { target: epHits[0], reason: "" };
      }
    }
    if (picked.ambiguous) {
      return {
        target: null,
        ambiguous: true,
        reason: `存在多个同名候选，请人工确认：${formatCandidateList(picked.tied)}`,
      };
    }
    return { target: null, ambiguous: false, reason: "" };
  }

  async function identifyFileDetailed(cfg, fileName, context = {}) {
    const parsed = parseUploadFileName(fileName, context);
    if (parsed.directTarget) {
      return {
        target: { ...parsed.directTarget, label: "文件名中的目标编号", confidence: "high", parsed },
        reason: "",
        parsed,
      };
    }

    const expectedType = parsed.episode != null ? "tv" : "movie";
    const typeLabel = expectedType === "tv" ? "剧集" : "电影";
    let lastReason = "";

    // 1. 优先使用 tmdb_id 精确直查 EMOS（彻底绕过中英文译名差异与重名冲突）
    if (parsed.tmdbId) {
      const byTmdb = await searchVideosByTmdbId(cfg, parsed.tmdbId, expectedType);
      if (byTmdb.length) {
        const resolved = await resolveMatchedVideo(cfg, byTmdb[0], parsed, "high");
        if (resolved.target) return { ...resolved, parsed };
        if (resolved.reason) lastReason = resolved.reason;
      }
    }

    // 2. 依次用候选片名检索 EMOS（中文主片名优先，再回退英文/原名/完整名）
    const triedQueries = [];
    const triedNorms = new Set();
    for (const query of parsed.searchTitles.slice(0, 5)) {
      const norm = normalizeForCompare(query);
      if (!norm || triedNorms.has(norm)) continue;
      triedNorms.add(norm);
      triedQueries.push(query);

      const videos = await searchVideos(cfg, query, expectedType, 20);
      if (!videos.length) continue;

      const resolved = await tryResolveFromVideos(cfg, videos, parsed);
      if (resolved.target) return { ...resolved, parsed };
      if (resolved.ambiguous) {
        return { target: null, reason: resolved.reason, parsed };
      }
      if (resolved.reason) lastReason = resolved.reason;
    }

    // 3. 若配置了 TMDb Key 且上述未命中（典型场景：纯英文文件名且无中文目录），借 TMDb 换取 tmdb_id 与中文片名再查 EMOS
    if (cfg?.tmdbApiKey && parsed.searchTitles.length) {
      const enriched = await enrichMediaMetadata(cfg, {
        searchTitle: parsed.searchTitle,
        searchTitles: parsed.searchTitles,
        season: parsed.season,
        episode: parsed.episode,
        year: parsed.year,
      });
      if (enriched) {
        const enrichedParsed = {
          ...parsed,
          tmdbId: enriched.tmdbId || parsed.tmdbId,
          year: parsed.year || (Number(enriched.year) || null),
          searchTitles: [
            ...[enriched.series, enriched.name, enriched.originalTitle].filter(Boolean),
            ...parsed.searchTitles,
          ],
        };
        if (enriched.tmdbId) {
          const byTmdb = await searchVideosByTmdbId(cfg, enriched.tmdbId, expectedType);
          if (byTmdb.length) {
            const resolved = await resolveMatchedVideo(cfg, byTmdb[0], enrichedParsed, "high");
            if (resolved.target) return { ...resolved, parsed: enrichedParsed };
            if (resolved.reason) lastReason = resolved.reason;
          }
        }
        const localizedTitle = enriched.series || enriched.name || "";
        const locNorm = normalizeForCompare(localizedTitle);
        if (localizedTitle && locNorm && !triedNorms.has(locNorm)) {
          triedQueries.push(localizedTitle);
          const videos = await searchVideos(cfg, localizedTitle, expectedType, 20);
          if (videos.length) {
            const resolved = await tryResolveFromVideos(cfg, videos, enrichedParsed);
            if (resolved.target) return { ...resolved, parsed: enrichedParsed };
            if (resolved.reason) lastReason = resolved.reason;
          }
        }
      }
    }

    if (!parsed.searchTitles.length && !parsed.tmdbId) {
      return { target: null, reason: "未能从文件名或目录路径提取有效片名", parsed };
    }
    if (lastReason) {
      return { target: null, reason: lastReason, parsed };
    }
    const triedText = triedQueries.length ? `（已搜索：${triedQueries.slice(0, 3).join(" / ")}）` : "";
    const noCjkHint =
      triedQueries.length && !triedQueries.some(hasCjkText) && !cfg?.tmdbApiKey
        ? "；EMOS 仅按中文片名索引，可保留中文目录名或配置 tmdbApiKey"
        : "";
    return {
      target: null,
      reason: `EMOS 未找到匹配${typeLabel}${triedText}${noCjkHint}`,
      parsed,
    };
  }

  async function identifyFile(cfg, fileName, context = {}) {
    const res = await identifyFileDetailed(cfg, fileName, context);
    return res.target;
  }

  return { identifyFile, identifyFileDetailed, searchVideos, searchVideosByTmdbId, fetchSeasons, fetchEpisodes };
}
