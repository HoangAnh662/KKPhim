const filterSearchResult = require("./search-type-filter");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");
const express = require("express");
const axios = require("axios");
const http2 = require("http2");
const crypto = require("crypto");
const { spawn } = require("child_process");
const API = "https://phimapi.com";

// Small in-memory cache: reduces repeated API round-trips and coalesces
// simultaneous requests for the same resource. Failed requests are not cached.
const responseCache = new Map();
const missingKkphimSlugs = new Map();
const KKPHIM_MISSING_TTL_MS = 15 * 60_000;

function isKnownMissingKkphimSlug(slug) {
  const expiresAt = missingKkphimSlugs.get(slug);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    missingKkphimSlugs.delete(slug);
    return false;
  }
  return true;
}

function rememberMissingKkphimSlug(slug) {
  if (!slug) return;
  missingKkphimSlugs.set(slug, Date.now() + KKPHIM_MISSING_TTL_MS);
  if (missingKkphimSlugs.size > 1000) {
    const now = Date.now();
    for (const [key, expiresAt] of missingKkphimSlugs) {
      if (expiresAt <= now) missingKkphimSlugs.delete(key);
      if (missingKkphimSlugs.size <= 800) break;
    }
  }
}

function filterKnownMissingKkphimMetas(metas) {
  return (Array.isArray(metas) ? metas : []).filter(meta => {
    if (!meta?.id?.startsWith("kkphim:")) return true;
    const slug = meta.id.slice("kkphim:".length).split(":")[0];
    return !isKnownMissingKkphimSlug(slug);
  });
}

function cachedRequest(key, ttlMs, loader) {
  const now = Date.now();
  const existing = responseCache.get(key);
  if (existing && existing.expiresAt > now) return existing.promise;
  const promise = Promise.resolve().then(loader).catch(error => {
    if (responseCache.get(key)?.promise === promise) responseCache.delete(key);
    throw error;
  });
  responseCache.set(key, { promise, expiresAt: now + ttlMs });
  if (responseCache.size > 500) {
    for (const [cacheKey, entry] of responseCache) {
      if (entry.expiresAt <= now) responseCache.delete(cacheKey);
      if (responseCache.size <= 400) break;
    }
  }
  return promise;
}

// Cached GET wrapper for KKPhim/TMDB metadata and catalog APIs.
// Cache keys include query parameters; errors are never retained.
function cachedAxiosGet(url, config = {}, ttlOverride) {
  const params = config.params || {};
  const stableParams = Object.keys(params).sort().reduce((out, key) => {
    if (params[key] !== undefined && params[key] !== null) out[key] = params[key];
    return out;
  }, {});
  const key = "http:get:" + url + "?" + JSON.stringify(stableParams);
  let ttl = 60_000;
  if (/\/v1\/api\/tim-kiem/.test(url)) ttl = 60_000;
  else if (/\/danh-sach\/|\/v1\/api\/the-loai\//.test(url)) ttl = 2 * 60_000;
  else if (/\/phim\/|\/tmdb\/|\/imdb\/title\/|cinemeta\.strem\.io/.test(url)) ttl = 10 * 60_000;
  return cachedRequest(key, Number.isFinite(ttlOverride) ? ttlOverride : ttl, () => axios.get(url, config));
}

const GENRES = {
  "hanh-dong": "Hành động",
  "tinh-cam": "Tình cảm",
  "kinh-di": "Kinh dị",
  "vien-tuong": "Viễn tưởng",
  "hai-huoc": "Hài hước",
  "hinh-su": "Hình sự",
  "chien-tranh": "Chiến tranh",
  "phieu-luu": "Phiêu lưu",
  "hoat-hinh": "Hoạt hình",
  "gia-dinh": "Gia đình",
  "tai-lieu": "Tài liệu",
  "than-thoai": "Thần thoại",
  "phim-18": "Phim 18+",
  "bi-an": "Bí ẩn",
  "chinh-kich": "Chính kịch",
  "co-trang": "Cổ trang",
  "hoc-duong": "Học đường",
  "khoa-hoc": "Khoa học",
  "kinh-dien": "Kinh điển",
  "lich-su": "Lịch sử",
  "mien-tay": "Miền Tây",
  "phim-ngan": "Phim ngắn",
  "the-thao": "Thể thao",
  "tre-em": "Trẻ em",
  "tam-ly": "Tâm lý",
  "vo-thuat": "Võ thuật",
  "am-nhac": "Âm nhạc"
};
const manifest = {
  id: "org.kkphim.stremio",
  version: "1.2.7",
  name: "KKPhim",
  description: "Kho phim KKPhim – Phim Lẻ, Phim Bộ, Thuyết Minh và Vietsub.",
logo: "https://raw.githubusercontent.com/HoangAnh662/KKPhim/main/logo.png",
  stremioAddonsConfig: {
  issuer: "https://stremio-addons.net",
  signature: "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..Tq6L-iuX2mORRdfcq0gB0A.rIyAX0bP5vA3UCdMnoEFDRSqLTN6WaPgTrPPGtQqQs4DmIRYf2QfF4eSa9wd5x_deZ7TZqphcVhGnRoYUQQbwCbo1wh6WKiREbtq2l8cdFvkUWKmPokrw0ZXhN5wfFVb.W-nbuM8oysDzOvLhewzevw"
},
  resources: ["catalog", "meta", "stream"],
  types: ["movie", "series"],

behaviorHints: {
  configurable: true
},

catalogs: [
  {
    type: "movie",
    id: "kkphim-movie",
    name: "KKPhim - Phim lẻ",
    extra: [
  { name: "search", isRequired: false },
  { name: "skip", isRequired: false }
]
  },
  {
    type: "series",
    id: "kkphim-series",
    name: "KKPhim - Phim bộ",
    extra: [
  { name: "search", isRequired: false },
  { name: "skip", isRequired: false }
]
  }
],

  idPrefixes: ["kkphim:", "tt", "tmdb:"]
};

function normalizeImage(url) {
  if (!url) return undefined;
  return url.startsWith("http") ? url : `https://phimimg.com/${url.replace(/^\/+/, "")}`;
}

function normalizeType(movie, fallbackType = "movie") {
  const raw = String(movie?.type || movie?.category || "").toLowerCase();
  if (raw === "series" || raw === "tvshows" || raw === "phim-bo") return "series";
  if (raw === "single" || raw === "movie" || raw === "phim-le") return "movie";
  return fallbackType;
}


function uniqueServerEpisodes(servers) {
  if (!Array.isArray(servers)) return [];
  return servers.map(server => {
    const seen = new Set();
    const serverData = Array.isArray(server?.server_data) ? server.server_data : [];
    return {
      ...server,
      server_data: serverData.filter(ep => {
        const label = String(ep?.name || ep?.slug || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .trim()
          .toLowerCase();
        // Keep combined episodes distinct: "01-02" is not episode "01".
        const match = label.match(/^(?:(?:tap|episode|ep)\s*)?(\d+)(?:\s*[-–—]\s*(\d+))?$/);
        const key = match
          ? "number:" + Number(match[1]) + (match[2] ? "-" + Number(match[2]) : "")
          : (label ? "label:" + label : null);
        // Unnamed entries cannot safely be identified as duplicates.
        if (key === null) return true;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
    };
  });
}


function yearMatches(candidateYear, requestedYear) {
  const a = Number(candidateYear || 0);
  const b = Number(requestedYear || 0);
  return !a || !b || Math.abs(a - b) <= 1;
}

function normalizeText(value = "") {
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}


async function getCanonicalImdbMetadata(imdbId, type) {
  try {
    const metaType = type === "series" ? "series" : "movie";
    const response = await cachedAxiosGet(
      `https://v3-cinemeta.strem.io/meta/${metaType}/${encodeURIComponent(imdbId)}.json`,
      { timeout: 8000 }
    );
    const info = response.data?.meta || {};
    const title = info.name || "";
    const year = Number(info.year || String(info.releaseInfo || "").match(/\d{4}/)?.[0] || 0);
    let tmdbId = null;
    for (const link of Array.isArray(info.links) ? info.links : []) {
      const raw = String(link?.url || link?.id || link?.name || "");
      const match = raw.match(/tmdb[:/](\d+)/i);
      if (match) { tmdbId = match[1]; break; }
    }
    return { title, year, tmdbId };
  } catch (error) {
    console.log(`Cinemeta metadata unavailable for ${imdbId}: ${error.message}`);
    return null;
  }
}

const IMDB_MOVIE_ALIASES = {
  // A Chinese Odyssey Part Two: Cinderella (1995), IMDb tt0114996.
  // KKPhim commonly stores this title under its Vietnamese localized name.
  tt0114996: {
    year: 1995,
    titles: [
      "Đại Thoại Tây Du Phần II: Tiên Lý Kỳ Duyên",
      "Đại Thoại Tây Du 2: Tiên Lý Kỳ Duyên",
      "Tây Du Ký 2: Tiên Lý Kỳ Duyên",
      "A Chinese Odyssey Part Two: Cinderella",
      "A Chinese Odyssey Part Two - Cinderella",
      "Sai yau gei: Sin leui kei yun",
      "西遊記大結局之仙履奇緣",
      "大话西游之大圣娶亲"
    ]
  }
};

function isMatchingImdbMovie(response, imdbId, canonical) {
  const movie = response?.data?.movie;
  if (!movie) return false;
  const imdbValues = [movie.imdb_id, movie.imdb, movie.imdbId, movie.tmdb?.imdb_id, movie.tmdb?.imdb]
    .filter(Boolean).map(String);
  const explicitImdb = imdbValues.find(value => /tt\\d+/i.test(value));
  if (explicitImdb && explicitImdb.match(/tt\\d+/i)?.[0].toLowerCase() !== imdbId.toLowerCase()) return false;

  const candidateTmdb = String(movie.tmdb?.id || movie.tmdb_id || movie.tmdbId || "");
  if (canonical?.tmdbId && candidateTmdb === String(canonical.tmdbId)) return true;

  const knownAlias = IMDB_MOVIE_ALIASES[imdbId.toLowerCase()];
  if (knownAlias) {
    const actualYear = Number(movie.year || 0);
    const yearMatchesKnown = !actualYear || actualYear === knownAlias.year;
    const acceptedTitles = new Set(knownAlias.titles.map(normalizeText));
    const nameMatchesKnown = [movie.name, movie.origin_name]
      .filter(Boolean)
      .some(name => acceptedTitles.has(normalizeText(name)));
    if (nameMatchesKnown && yearMatchesKnown) {
      console.log(`KKPhim known IMDb alias verified: ${imdbId} -> ${movie.name || movie.origin_name} (${actualYear || "year unknown"})`);
      return true;
    }
  }

  // Some KKPhim records carry stale TMDB IDs. A canonical title and year
  // can still verify the film, but an explicit conflicting IMDb ID is rejected above.
  if (canonical?.title) {
    const wanted = normalizeText(canonical.title);
    const names = [movie.name, movie.origin_name].filter(Boolean);
    const nameMatches = names.some(name => normalizeText(name) === wanted);
    const hasBothYears = canonical.year && movie.year;
    const yearMatchesCanonical = !hasBothYears || Number(movie.year) === Number(canonical.year);
    if (candidateTmdb && canonical.tmdbId && candidateTmdb !== String(canonical.tmdbId)) {
      console.log(`KKPhim TMDB ID differs for ${imdbId}: expected=${canonical.tmdbId}, actual=${candidateTmdb}; title/year verification=${nameMatches && yearMatchesCanonical}`);
    }
    return nameMatches && yearMatchesCanonical;
  }
  return !canonical?.tmdbId || !candidateTmdb || candidateTmdb === String(canonical.tmdbId);
}

async function resolveImdbFallback(imdbId, type) {
  const metaType = type === "series" ? "series" : "movie";
  let info = {};
  try {
    const cinemeta = await cachedAxiosGet(
      `https://v3-cinemeta.strem.io/meta/${metaType}/${encodeURIComponent(imdbId)}.json`,
      { timeout: 8000 }
    );
    info = cinemeta.data?.meta || {};
  } catch (error) {
    console.log(`Cinemeta unavailable for ${imdbId}: ${error.message}`);
  }

  const title = info.name || "";
  const year = Number(
    info.year ||
    String(info.releaseInfo || "").match(/\d{4}/)?.[0] ||
    0
  );

  // Cinemeta metadata includes TMDB IDs in links for many titles.
  let tmdbId = null;
  const links = Array.isArray(info.links) ? info.links : [];
  for (const link of links) {
    const raw = String(link?.url || link?.id || link?.name || "");
    const match = raw.match(/tmdb[:/](\d+)/i);
    if (match) {
      tmdbId = match[1];
      break;
    }
  }

  if (tmdbId) {
    try {
      const byTmdb = await cachedAxiosGet(
        `${API}/tmdb/${type === "series" ? "tv" : "movie"}/${tmdbId}`,
        { timeout: 8000 }
      );
      if (byTmdb.data?.status && byTmdb.data?.episodes?.length) {
        console.log(`KKPhim TMDB match: ${imdbId} -> ${tmdbId}`);
        return byTmdb;
      }
    } catch (_) {}
  }

  // If Cinemeta did not expose TMDB ID, try KKPhim search as a final fallback.
  if (!title) return null;
  const wanted = normalizeText(title);
  const searchVariants = [...new Set([title, normalizeText(title)])];
  for (const keyword of searchVariants) {
    try {
      const search = await cachedAxiosGet(`${API}/v1/api/tim-kiem`, {
        params: { keyword, page: 1 }, timeout: 8000
      });
      const items = search.data?.data?.items || search.data?.items || [];
      const candidates = items.filter(item => {
        const itemYear = Number(item.year || 0);
        const yearOk = yearMatches(itemYear, year);
        const nameOk = [item.name, item.origin_name]
          .filter(Boolean)
          .some(name => normalizeText(name) === wanted);
        return item.slug && yearOk && nameOk;
      });
      for (const candidate of candidates.slice(0, 3)) {
        const detail = await cachedAxiosGet(
          `${API}/phim/${encodeURIComponent(candidate.slug)}`,
          { timeout: 8000 }
        );
        if (detail.data?.episodes?.length &&
            yearMatches(detail.data?.movie?.year, year) &&
            [detail.data?.movie?.name, detail.data?.movie?.origin_name]
              .some(name => normalizeText(name) === wanted)) {
          console.log(`KKPhim normalized title match: ${imdbId} -> ${candidate.slug}`);
          return detail;
        }
      }
    } catch (error) {
      console.log(`KKPhim title lookup failed: ${error.message}`);
    }
  }

  // Wikidata fallback disabled: avoid SPARQL latency and HTTP 429.
  // Primary Cinemeta/TMDB/title-search resolution remains unchanged.
  return null;
}


function extractSeason(movie) {
  const value = [movie?.name, movie?.origin_name, movie?.slug].filter(Boolean).join(" ");
  const match = value.match(/(?:phần|phan|season|ss)\s*[-_. ]*([0-9]{1,2})\b/i);
  return match ? Number(match[1]) : null;
}

function baseSeriesTitle(value) {
  return normalizeText(String(value || "")
    .replace(/\s*[\(\[]?\s*(?:phần|phan|season|ss)\s*[-_. ]*\d{1,2}\s*[\)\]]?/gi, " "));
}


const IMDB_SERIES_ALIASES = {
  tt0903747: ["Breaking Bad", "Tập Làm Người Xấu"],
  tt0944947: ["Game of Thrones", "Trò Chơi Vương Quyền"]
};

async function resolveKnownSeriesSeason(imdbId, season) {
  const aliases = IMDB_SERIES_ALIASES[imdbId];
  if (!aliases) return null;
  const normalizedAliases = aliases.map(baseSeriesTitle);
  for (const keyword of aliases) {
    try {
      const result = await cachedAxiosGet(`${API}/v1/api/tim-kiem`, {
        params: { keyword, page: 1 }, timeout: 6000
      });
      const items = result.data?.data?.items || result.data?.items || [];
      const matches = items.filter(item =>
        item.slug &&
        extractSeason(item) === season &&
        [item.name, item.origin_name].some(v =>
          normalizedAliases.includes(baseSeriesTitle(v))
        )
      );
      for (const item of matches.slice(0, 3)) {
        const detail = await cachedAxiosGet(
          `${API}/phim/${encodeURIComponent(item.slug)}`,
          { timeout: 6000 }
        );
        if (extractSeason(detail.data?.movie) === season &&
            Array.isArray(detail.data?.episodes) &&
            detail.data.episodes.length) {
          console.log(`KKPhim alias season match: ${imdbId} S${season} -> ${item.slug}`);
          return detail;
        }
      }
    } catch (error) {
      console.log(`KKPhim alias lookup failed: ${error.message}`);
    }
  }
  return null;
}

async function resolveMatchingSeason(sourceMovie, season) {
  if (!Number.isInteger(season) || season < 1 || season > 99) return null;
  const names = [sourceMovie?.origin_name, sourceMovie?.name]
    .filter(Boolean).map(baseSeriesTitle).filter(Boolean);
  if (!names.length) return null;
  const queries = [...new Set([sourceMovie?.origin_name, sourceMovie?.name]
    .filter(Boolean).map(v => String(v).replace(/\s*[\(\[]?\s*(?:phần|phan|season|ss)\s*[-_. ]*\d{1,2}\s*[\)\]]?/gi, "").trim()))];
  for (const keyword of queries.slice(0, 2)) {
    try {
      const result = await cachedAxiosGet(`${API}/v1/api/tim-kiem`, {
        params: { keyword, page: 1 }, timeout: 6000
      });
      const items = result.data?.data?.items || result.data?.items || [];
      const matches = items.filter(item =>
        extractSeason(item) === season &&
        [item.name, item.origin_name].some(v => names.includes(baseSeriesTitle(v))) &&
        item.slug
      );
      for (const item of matches.slice(0, 3)) {
        const detail = await cachedAxiosGet(`${API}/phim/${encodeURIComponent(item.slug)}`, { timeout: 6000 });
        if (extractSeason(detail.data?.movie) === season &&
            Array.isArray(detail.data?.episodes) && detail.data.episodes.length) {
          return detail;
        }
      }
    } catch (error) {
      console.log(`KKPhim season lookup failed: ${error.message}`);
    }
  }
  return null;
}



// =========================
// NGUONC FALLBACK (SERVER 2 TEST)
// =========================
const NGUONC_APIS = [
  "https://phim.nguonc.com/api",
  "https://nguonc.com/api"
];

const NGUONC_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

function nguoncItems(payload) {
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.data?.items)) return payload.data.items;
  if (Array.isArray(payload?.data?.data?.items)) return payload.data.data.items;
  return [];
}

function nguoncTitleScore(item, wantedNames) {
  const names = [item?.name, item?.original_name, item?.title].filter(Boolean);
  let best = 0;

  for (const name of names) {
    const candidate = normalizeText(name);
    if (!candidate) continue;

    for (const wantedName of wantedNames) {
      const wanted = normalizeText(wantedName);
      if (!wanted) continue;
      if (candidate === wanted) {
        best = Math.max(best, 1);
        continue;
      }
      if (candidate.includes(wanted)) {
        best = Math.max(best, 0.96);
        continue;
      }

      const wantedTokens = [...new Set(wanted.split(/\\s+/).filter(token => token.length > 1))];
      const candidateTokens = new Set(candidate.split(/\\s+/).filter(token => token.length > 1));
      if (wantedTokens.length < 2) continue;

      const matched = wantedTokens.filter(token => candidateTokens.has(token)).length;
      const coverage = matched / wantedTokens.length;
      const precision = matched / Math.max(candidateTokens.size, wantedTokens.length);
      const score = coverage * 0.82 + precision * 0.18;
      if (coverage >= 0.75) best = Math.max(best, score);
    }
  }
  return best;
}

function nguoncSearchQueries(names = [], year = "") {
  // Keep the first occurrence of each normalized title to avoid duplicate API
  // requests when aliases differ only by accents, punctuation or spacing.
  const seen = new Set();
  const queries = [...names].filter(Boolean).map(value => String(value).trim()).filter(Boolean)
    .filter(value => {
      const key = normalizeText(value);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const normalized = queries.map(normalizeText).join(" ");
  // NguonC uses this Vietnamese title for A Chinese Odyssey / Đại Thoại Tây Du.
  if (/dai thoai tay du|chinese odyssey|nguyet quang bao hap/.test(normalized)) {
    queries.push("Tây Du Ký 2 Đại Thoại Tây Du");
    queries.push("Tây Du Ký Đại Thoại Tây Du");
  }

  // NguonC indexes the 2017 sequel under the shorter Vietnamese title,
  // while TMDB/KKPhim may provide the full localized title and English title.
  // Add the verified alternate title as a search AND matching alias, but keep
  // the normal year validation below so the 2013 original cannot be selected.
  if (Number(year) === 2017 &&
      /tay du ky moi tinh ngoai truyen 2|journey to the west the demons strike back/.test(normalized)) {
    queries.push("Tây Du Ký: Mối Tình Ngoại Truyện");
  }

  return [...new Set(queries)];
}

function nguoncExternalIds(item) {
  const tmdb = item?.tmdb || {};
  const imdb = item?.imdb || {};
  const ids = [
    tmdb?.id, tmdb?.tmdb_id, item?.tmdb_id, item?.tmdbId,
    tmdb?.imdb_id, tmdb?.imdb, imdb?.id, imdb?.imdb_id,
    item?.imdb_id, item?.imdbId,
    typeof imdb === "string" ? imdb : null,
    typeof item?.imdb === "string" ? item.imdb : null
  ].filter(value => value !== undefined && value !== null && String(value).trim());
  return new Set(ids.map(value => String(value).trim().toLowerCase()));
}

function nguoncTitleAliases(movie, canonical = null) {
  const tmdb = movie?.tmdb || {};
  const values = [
    movie?.name, movie?.origin_name, movie?.title, movie?.original_title,
    tmdb?.name, tmdb?.original_name, tmdb?.title, tmdb?.original_title,
    canonical?.title
  ];
  return [...new Set(values.filter(value => typeof value === "string" && value.trim()).map(value => value.trim()))];
}

function nguoncWantedIds(imdbId, tmdbId, movie) {
  const ids = new Set(nguoncExternalIds(movie));
  if (imdbId) ids.add(String(imdbId).trim().toLowerCase());
  if (tmdbId) ids.add(String(tmdbId).trim().toLowerCase());
  return ids;
}

function nguoncHasMatchingId(item, wantedIds) {
  const candidateIds = nguoncExternalIds(item);
  return [...candidateIds].some(id => wantedIds.has(id));
}

function nguoncYearDistance(candidateYear, requestedYear) {
  const candidate = Number(candidateYear || 0);
  const requested = Number(requestedYear || 0);
  return candidate && requested ? Math.abs(candidate - requested) : 99;
}

function nguoncDirectSlugCandidates(names = []) {
  return [...new Set(names
    .filter(Boolean)
    .map(name => String(name)
      .replace(/đ/g, "d").replace(/Đ/g, "D")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\b(?:phan|season|mua|part)\s*\d+\b/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, ""))
    .filter(slug => slug.length >= 5))];
}

function nguoncSeason(item) {
  const explicit = Number(item?.season_number ?? item?.seasonNumber ?? item?.season);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  return extractSeason({
    name: item?.name || item?.title,
    origin_name: item?.original_name,
    slug: item?.slug
  });
}

function nguoncKnownType(item) {
  const raw = [
    item?.type, item?.category, item?.movie_type, item?.film_type,
    item?.type_name, item?.category_name
  ].filter(Boolean).join(" ").toLowerCase();
  if (!raw) return null;
  if (/series|tv|phim[\s_-]*bo|truyen[\s_-]*hinh|tv[\s_-]*show/.test(raw)) return "series";
  if (/movie|film|phim[\s_-]*le|single/.test(raw)) return "movie";
  return null;
}

// Re-check the actual detail payload before returning a stream. Search/index
// metadata alone is not sufficient proof that the resolved detail is the
// requested title, year, type, or season.
function validateNguonCDetail(movie, candidate, wantedNames, year, type, requestedSeason) {
  if (!movie || typeof movie !== "object") return { ok: false, reason: "missing detail" };

  const detailTitleScore = nguoncTitleScore(movie, wantedNames);
  if (detailTitleScore < 0.72) {
    return { ok: false, reason: `detail title mismatch (score=${detailTitleScore.toFixed(2)})` };
  }

  const detailYear = movie.year || movie.release_year || movie.releaseYear;
  const yearDistance = nguoncYearDistance(detailYear, year);
  if (yearDistance !== 99 && yearDistance > 1) {
    return { ok: false, reason: `detail year mismatch (requested=${year}, detail=${detailYear})` };
  }

  const detailType = nguoncKnownType(movie) || nguoncKnownType(candidate);
  if (type && detailType && detailType !== type) {
    return { ok: false, reason: `detail type mismatch (requested=${type}, detail=${detailType})` };
  }

  if (type === "series" && Number.isInteger(requestedSeason) && requestedSeason > 0) {
    const detailSeason = nguoncSeason({
      name: movie.name || movie.title,
      original_name: movie.original_name,
      slug: candidate?.slug,
      season: movie.season,
      season_number: movie.season_number
    });
    if (detailSeason !== null && detailSeason !== requestedSeason) {
      return { ok: false, reason: `detail season mismatch (requested=S${requestedSeason}, detail=S${detailSeason})` };
    }
  }

  return { ok: true, detailTitleScore, yearDistance, detailType };
}

async function nguoncGet(path, timeout = 6000) {
  const ttl = path.startsWith("/films/search") ? 45_000 : path.startsWith("/film/") ? 5 * 60_000 : 30_000;
  return cachedRequest("nguonc:" + path, ttl, async () => {
    let lastError;
    for (const base of NGUONC_APIS) {
      try {
        const response = await axios.get(base + path, {
          timeout,
          headers: {
            "User-Agent": NGUONC_UA,
            "Accept": "application/json,text/plain,*/*",
            "Referer": "https://phim.nguonc.com/"
          }
        });
        return response.data;
      } catch (error) {
        lastError = error;
        console.log(`NguonC API ${base + path} failed: ${error.response?.status || error.code || error.message}`);
      }
    }
    throw lastError || new Error("NguonC API unavailable");
  });
}

async function nguoncHttp2(url, { method = "GET", headers = {}, body = "", timeout = 9000, redirects = 2 } = {}) {
  const target = new URL(url);
  const args = ["--http2", "--compressed", "-sS", "-D", "-", "-o", "-", "-w", "\n__KKPHIM_STATUS__%{http_code}", "--max-time", String(Math.ceil(timeout / 1000))];
  if (method !== "GET") args.push("-X", method);
  const mergedHeaders = { "User-Agent": NGUONC_UA, "Accept": "*/*", ...headers };
  for (const [key, value] of Object.entries(mergedHeaders)) args.push("-H", `${key}: ${value}`);
  if (body) args.push("--data-binary", body);
  args.push(url);

  // Use asynchronous child_process.spawn so independent NguonC server
  // requests can overlap instead of blocking the Node.js event loop.
  const raw = await new Promise((resolve, reject) => {
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let timedOut = false;
    let overflow = false;
    const maxBytes = 8 * 1024 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout + 3000);

    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", chunk => {
      if (Buffer.concat(stderr).length < 16 * 1024) stderr.push(chunk);
    });
    child.on("error", error => {
      clearTimeout(timer);
      reject(new Error(`curl HTTP/2 failed: ${error.message}`));
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error("curl HTTP/2 timed out"));
      if (overflow) return reject(new Error("curl HTTP/2 response exceeded 8 MB"));
      if (code !== 0) return reject(new Error(`curl HTTP/2 failed: ${Buffer.concat(stderr).toString("utf8").slice(0, 400)}`));
      resolve(Buffer.concat(stdout).toString("utf8"));
    });
  });
  const marker = "\n__KKPHIM_STATUS__";
  const markerAt = raw.lastIndexOf(marker);
  if (markerAt < 0) throw new Error("curl HTTP/2 returned no status marker");
  const status = Number(raw.slice(markerAt + marker.length).trim());
  const response = raw.slice(0, markerAt);
  const headerEnd = response.indexOf("\r\n\r\n");
  if (headerEnd < 0) throw new Error("curl HTTP/2 returned malformed headers");
  const headerText = response.slice(0, headerEnd);
  const responseBody = response.slice(headerEnd + 4);
  const responseHeaders = {};
  for (const line of headerText.split(/\r?\n/).slice(1)) {
    const pos = line.indexOf(":");
    if (pos > 0) responseHeaders[line.slice(0, pos).trim().toLowerCase()] = line.slice(pos + 1).trim();
  }
  if ([301, 302, 303, 307, 308].includes(status) && responseHeaders.location && redirects > 0) {
    const next = new URL(responseHeaders.location, target).toString();
    const nextMethod = statusRedirectMethod(status, method);
    return nguoncHttp2(next, { method: nextMethod, headers, body: status === 303 || nextMethod === "GET" ? "" : body, timeout, redirects: redirects - 1 });
  }
  if (status < 200 || status >= 300) throw new Error(`HTTP/2 ${status}: ${responseBody.slice(0, 500)}`);
  return { status, text: responseBody, headers: responseHeaders };
}

function statusRedirectMethod(status, method) {
  return status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
}

function decryptNguonCBootstrap(envelope, apiUrl) {
  if (envelope?.format !== "aesgcm-v1") return envelope;
  const aad = Buffer.from("stream-bootstrap-v1\n" + apiUrl, "utf8");
  const key = crypto.createHash("sha256").update(aad).digest();
  const iv = Buffer.from(envelope.iv || "", "hex");
  const packed = Buffer.from(envelope.data || "", "base64");
  if (iv.length !== 12 || packed.length < 17) throw new Error("Bootstrap envelope malformed");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(packed.subarray(packed.length - 16));
  const plain = Buffer.concat([decipher.update(packed.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}

async function extractNguonCEmbed(embed, slug, moviePageUrl = "") {
  if (!embed || !/^https?:\/\//i.test(embed)) return null;
  try {
    const origin = new URL(embed).origin;
    const movieUrl = (typeof moviePageUrl === "string" && moviePageUrl.startsWith("http")) ? moviePageUrl : `https://phim.nguonc.com/phim/${encodeURIComponent(slug)}`;
    const movieOrigin = new URL(movieUrl).origin;
    const embedStartedAt = Date.now();
    const shell = await nguoncHttp2(embed, {
      headers: { "referer": movieUrl },
      timeout: 10000
    });
    const shellMs = Date.now() - embedStartedAt;
    const bootstrapMatch = shell.text.match(/<script[^>]+id=["']stream-bootstrap["'][^>]*>([\s\S]*?)<\/script>/i);
    if (bootstrapMatch) {
      const bootstrapMeta = JSON.parse(bootstrapMatch[1].trim());
      const apiUrl = bootstrapMeta.api;
      if (!apiUrl || new URL(apiUrl).origin !== origin) throw new Error("Invalid bootstrap API URL");

      for (const playlistFormat of ["hls", "aesgcm-v2"]) {
        const postBody = JSON.stringify({
          action: "bootstrap",
          referrer: movieUrl,
          frame_origins: [movieOrigin],
          request_grant: true,
          playlist_format: playlistFormat,
          pretty_url: true,
          path_chunks: true,
          bootstrap_format: "aesgcm-v1"
        });
        const bootstrapStartedAt = Date.now();
        const posted = await nguoncHttp2(apiUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "origin": origin,
            "referer": embed
          },
          body: postBody,
          timeout: 10000
        });
        const bootstrapMs = Date.now() - bootstrapStartedAt;
        let opened = decryptNguonCBootstrap(JSON.parse(posted.text), apiUrl);
        let playlist = opened?.preissued?.playlist || "";
        if (!playlist && opened?.bootstrap && !opened?.turnstileEnabled) {
          const issueStartedAt = Date.now();
          const issue = await nguoncHttp2(apiUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "origin": origin, "referer": embed },
            body: JSON.stringify({
              action: "issue",
              bootstrap: opened.bootstrap,
              turnstile_response: "",
              frame_origins: [movieOrigin],
              playlist_format: playlistFormat,
              pretty_url: true,
              path_chunks: true
            }),
            timeout: 10000
          });
          const issueMs = Date.now() - issueStartedAt;
          console.log(`[KKPHIM_PERF] nguonc-embed slug=${slug} shell=${shellMs}ms bootstrap=${bootstrapMs}ms issue=${issueMs}ms`);
          playlist = JSON.parse(issue.text)?.playlist || "";
        }
        if (playlist && /^https?:\/\//i.test(playlist)) {
          // Return the HLS master URL directly. Stremio/player selects the
          // rendition; KKPhim no longer downloads the playlist just to build
          // separate quality entries.
          console.log(`[KKPHIM_PERF] nguonc-embed slug=${slug} shell=${shellMs}ms bootstrap=${bootstrapMs}ms playlistProbe=skipped`);
          console.log(`NguonC bootstrap ${playlistFormat} returned master playlist for ${slug}`);
          return { url: playlist, referer: embed };
        }
        if (opened?.turnstileEnabled) {
          console.log("NguonC bootstrap requires Turnstile verification");
          break;
        }
      }
    }

    // Legacy StreamC data-obf format.
    const html = shell.text;
    const obf = html.match(/data-obf=["']([^"']+)["']/i);
    if (obf) {
      const decoded = JSON.parse(Buffer.from(obf[1], "base64").toString("utf8"));
      if (decoded?.sUb) return { url: `${origin}/${String(decoded.sUb).replace(/^\/+/, "")}.m3u8`, referer: origin + "/" };
    }
  } catch (error) {
    console.log(`NguonC HTTP/2/bootstrap resolve failed: ${error.message}`);
  }
  return null;
}

async function resolveNguonCMoviePageUrlUncached(slug) {
  const fallback = `https://phim.nguonc.com/phim/${encodeURIComponent(slug)}`;
  try {
    const response = await axios.get(fallback, {
      timeout: 9000,
      maxRedirects: 5,
      headers: {
        "User-Agent": NGUONC_UA,
        "Accept": "text/html,application/xhtml+xml,*/*",
        "Referer": "https://phim.nguonc.com/"
      }
    });
    const html = String(response.data || "");
    const finalUrl = response.request?.res?.responseUrl || response.config?.url || fallback;
    const canonicalMatch = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
      || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
    const ogMatch = html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i);
    const selected = canonicalMatch?.[1] || ogMatch?.[1] || finalUrl;
    return new URL(selected, finalUrl).toString();
  } catch (error) {
    console.log(`NguonC movie page lookup failed for ${slug}: ${error.message}`);
    return fallback;
  }
}

// The canonical movie page URL is stable. Cache it to avoid an extra HTML
// request before resolving embeds on repeated requests for the same title.
function resolveNguonCMoviePageUrl(slug) {
  return cachedRequest(
    "nguonc:movie-page-url:" + String(slug || ""),
    10 * 60_000,
    () => resolveNguonCMoviePageUrlUncached(slug)
  );
}

function parseNguoncHlsVariants(playlistText, playlistUrl) {
  const lines = String(playlistText || "").split(/\r?\n/).map(line => line.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = lines[i].slice("#EXT-X-STREAM-INF:".length);
    const resolution = attrs.match(/(?:^|,)RESOLUTION=(\d+)x(\d+)(?:,|$)/i);
    let uri = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j]) continue;
      if (lines[j].startsWith("#")) continue;
      uri = lines[j];
      break;
    }
    if (!uri || !resolution) continue;
    const width = Number(resolution[1]);
    const height = Number(resolution[2]);
    if (!width || !height) continue;
    let label = height >= 2160 ? "4K" : height >= 1440 ? "1440p" : height >= 1080 ? "1080p" : height >= 720 ? "720p" : height >= 480 ? "480p" : height + "p";
    try {
      variants.push({ url: new URL(uri, playlistUrl).toString(), label, height, width });
    } catch (_) {}
  }
  const unique = new Map();
  for (const variant of variants) {
    if (!unique.has(variant.label)) unique.set(variant.label, variant);
  }
  return [...unique.values()].sort((a, b) => b.height - a.height);
}

async function resolveNguoncHlsChoices(url, referer, playlistText = "") {
  try {
    // Reuse the playlist already fetched and validated during embed resolution.
    // This avoids a duplicate HTTP round-trip for bootstrap-generated HLS URLs.
    let text = playlistText;
    if (!text) {
      const response = await nguoncHttp2(url, {
        headers: { "referer": referer },
        timeout: 8000
      });
      text = response.text;
    }
    const variants = parseNguoncHlsVariants(text, url);
    if (variants.length) return variants;
  } catch (error) {
    console.log("NguonC HLS quality detection failed:", error.message);
  }
  return [{ url, label: "" }];
}


async function getNguonCDetail(slug) {
  const detail = await nguoncGet(`/film/${encodeURIComponent(slug)}`, 7000);
  return detail?.movie || detail?.data?.movie || detail?.data || detail;
}

const NGUONC_KNOWN_IMDB = {
  "tt0114996": "tay-du-ky-ii-tien-ly-ki-duyen"
};

async function resolveNguonCByImdbId(imdbId, type, episodeIndex = 0) {
  const slug = NGUONC_KNOWN_IMDB[String(imdbId || "").toLowerCase()];
  if (!slug) return [];
  const movie = await getNguonCDetail(slug);
  const actualImdbId = String(movie?.imdb?.id || movie?.imdb_id || "").toLowerCase();
  if (actualImdbId !== String(imdbId).toLowerCase()) {
    console.log(`NguonC IMDb verification failed: requested=${imdbId}, actual=${actualImdbId || "missing"}`);
    return [];
  }
  const candidate = { slug, name: movie.name || movie.title || slug };
  const streams = await buildNguonCStreams(candidate, movie, candidate.name, type, episodeIndex);
  console.log(`NguonC IMDb match ${imdbId} -> ${slug}, streams=${streams.length}`);
  return streams;
}

async function buildNguonCStreamsUncached(candidate, movie, title, type, episodeIndex = 0) {
  const servers = Array.isArray(movie?.episodes) ? movie.episodes : [];
  const apiMoviePageUrl = [movie?.url, movie?.link, movie?.movie_url, candidate?.url, candidate?.link]
    .find(value => typeof value === "string" && value.startsWith("http"));
  // Resolve the movie page once, then process independent server embeds in parallel.
  const moviePageUrl = apiMoviePageUrl || await resolveNguonCMoviePageUrl(candidate.slug);

  const serverResults = await Promise.all(servers.map(async server => {
    try {
      const episodes = Array.isArray(server?.items) ? server.items : (Array.isArray(server?.server_data) ? server.server_data : []);
      const ep = type === "movie"
        ? (episodes.find(item => item?.m3u8 || item?.link_m3u8 || item?.embed || item?.link_embed) || episodes[0])
        : episodes[episodeIndex];
      if (!ep) return [];

      let url = ep.m3u8 || ep.link_m3u8 || ep.hls || "";
      const directCandidate = ep.url || ep.link || ep.file || "";
      if (!url && /^https?:\/\//i.test(directCandidate) && /\.(m3u8|mp4)(?:[?#]|$)/i.test(directCandidate)) url = directCandidate;

      const embed = ep.embed || ep.link_embed || "";
      let referer = "https://phim.nguonc.com/";
      if (!url && embed) {
        const extracted = await extractNguonCEmbed(embed, candidate.slug, moviePageUrl);
        if (extracted?.url) {
          url = extracted.url;
          referer = extracted.referer || referer;
        }
      }

      const displayName = movie?.name || candidate?.name || title || candidate.slug;
      if (url && /^https?:\/\//i.test(url)) {
        return [{
          name: displayName,
          title: `NguonC • ${server.server_name || "Server"}${ep.name && !/^full$/i.test(String(ep.name).trim()) ? ` • ${ep.name}` : ""}`,
          url,
          behaviorHints: { proxyHeaders: { request: {
            "User-Agent": NGUONC_UA,
            "Referer": referer,
            "Origin": new URL(referer).origin
          } } }
        }];
      }
      if (embed && /^https?:\/\//i.test(embed)) {
        return [{
          name: displayName,
          title: `NguonC • ${server.server_name || "Server"}${ep.name && !/^full$/i.test(String(ep.name).trim()) ? ` • ${ep.name}` : ""} • Mở trình duyệt`,
          externalUrl: embed
        }];
      }
      return [];
    } catch (error) {
      console.log(`NguonC server resolve failed for ${server?.server_name || "Server"}: ${error.message}`);
      return [];
    }
  }));

  return serverResults.flat();
}

// Very short cache for successfully resolved streams. It speeds up repeat
// requests and coalesces concurrent Stremio requests without retaining signed
// HLS URLs long enough to risk serving stale links.
const nguoncResolvedStreams = new Map();
function buildNguonCStreams(candidate, movie, title, type, episodeIndex = 0) {
  const slug = String(candidate?.slug || "");
  const key = `nguonc:resolved:${slug}:${type}:${episodeIndex}`;
  const now = Date.now();
  const cached = nguoncResolvedStreams.get(key);
  if (cached && cached.expiresAt > now) {
    console.log(`NguonC resolved-stream cache hit: ${slug} ${type} episode=${episodeIndex + 1}`);
    return Promise.resolve(cached.streams);
  }
  if (cached) nguoncResolvedStreams.delete(key);

  const pendingKey = key + ":pending";
  const pending = nguoncResolvedStreams.get(pendingKey);
  if (pending) return pending;

  const promise = buildNguonCStreamsUncached(candidate, movie, title, type, episodeIndex)
    .then(streams => {
      if (streams.length) {
        nguoncResolvedStreams.set(key, { streams, expiresAt: Date.now() + 30_000 });
      }
      return streams;
    })
    .finally(() => nguoncResolvedStreams.delete(pendingKey));
  nguoncResolvedStreams.set(pendingKey, promise);

  if (nguoncResolvedStreams.size > 300) {
    for (const [cacheKey, entry] of nguoncResolvedStreams) {
      if (cacheKey.endsWith(":pending")) continue;
      if (!entry || entry.expiresAt <= now) nguoncResolvedStreams.delete(cacheKey);
      if (nguoncResolvedStreams.size <= 240) break;
    }
  }
  return promise;
}

// NguonC catalog index: built in the background from the paginated update feed.
// It is an additive lookup layer; existing KKPhim search and stream resolution stay intact.
const nguoncCatalogIndex = new Map();
const nguoncIndexState = {
  status: "idle",
  startedAt: null,
  completedAt: null,
  lastError: null,
  indexedPages: 0,
  totalPages: null,
  indexedMovies: 0,
  lastRefreshAt: null,
  syncPromise: null
};
// Keep the in-memory fallback index deliberately shallow; live search remains primary.
const NGUONC_INDEX_MAX_PAGES = Math.max(1, Math.min(5, Number(process.env.NGUONC_INDEX_MAX_PAGES || 5)));
const NGUONC_INDEX_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.NGUONC_INDEX_CONCURRENCY || 2)));

function nguoncPagination(payload) {
  const p = payload?.paginate || payload?.pagination || payload?.data?.paginate || {};
  return {
    currentPage: Number(p.current_page || p.currentPage || 1),
    totalPages: Number(p.total_page || p.totalPages || p.total_pages || 1),
    totalItems: Number(p.total_items || p.totalItems || 0)
  };
}

function ingestNguoncIndexItems(items) {
  let changed = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.slug) continue;
    const previous = nguoncCatalogIndex.get(String(item.slug));
    const merged = { ...(previous || {}), ...item, slug: String(item.slug) };
    nguoncCatalogIndex.set(merged.slug, merged);
    changed++;
  }
  nguoncIndexState.indexedMovies = nguoncCatalogIndex.size;
  return changed;
}

async function fetchNguoncIndexPage(page) {
  const payload = await nguoncGet(`/films/phim-moi-cap-nhat?page=${page}`, 9000);
  const items = nguoncItems(payload);
  ingestNguoncIndexItems(items);
  const pagination = nguoncPagination(payload);
  nguoncIndexState.indexedPages = Math.max(nguoncIndexState.indexedPages, Number(page) || 0);
  if (pagination.totalPages > 0) nguoncIndexState.totalPages = pagination.totalPages;
  nguoncIndexState.lastRefreshAt = new Date().toISOString();
  return { items, pagination };
}

function nguoncIndexScore(item, wantedNames) {
  const score = nguoncTitleScore(item, wantedNames);
  return score;
}

function findNguoncIndexedCandidates(wantedNames, year, type, requestedSeason, wantedIds) {
  const results = [];
  for (const item of nguoncCatalogIndex.values()) {
    if (!item?.slug) continue;
    // Keep the index lookup consistent with live search: never attach a movie
    // to a series (or a series to a movie), even when external IDs collide.
    const itemType = /series|tv|phim bo/i.test(String(item.type || item.category || "")) ? "series" : "movie";
    if (type && itemType !== type) continue;
    if (type === "series" && Number.isInteger(requestedSeason) && requestedSeason > 0) {
      const season = nguoncSeason(item);
      if (season !== null && season !== requestedSeason) continue;
    }
    const idMatch = wantedIds.size > 0 && nguoncHasMatchingId(item, wantedIds);
    const titleScore = nguoncIndexScore(item, wantedNames);
    // IDs are a ranking signal only; they must not bypass title validation.
    if (titleScore < 0.72) continue;
    const yearDistance = nguoncYearDistance(item.year, year);
    if (yearDistance !== 99 && yearDistance > 1) continue;
    const yearBonus = yearDistance === 0 ? 0.08 : yearDistance === 1 ? 0.04 : 0;
    results.push({
      ...item,
      _nguoncScore: (idMatch ? 2 : 0) + titleScore + yearBonus,
      _nguoncYearDistance: yearDistance,
      _nguoncIdMatch: idMatch,
      _fromNguoncIndex: true
    });
  }
  return results.sort((a, b) => b._nguoncScore - a._nguoncScore).slice(0, 8);
}

async function syncNguonCCatalogIndex({ full = false } = {}) {
  if (nguoncIndexState.syncPromise) return nguoncIndexState.syncPromise;
  nguoncIndexState.syncPromise = (async () => {
    nguoncIndexState.status = "syncing";
    nguoncIndexState.startedAt = new Date().toISOString();
    nguoncIndexState.lastError = null;
    try {
      const first = await fetchNguoncIndexPage(1);
      const totalPages = Math.max(1, first.pagination.totalPages || 1);
      const targetPages = full
        ? Math.min(totalPages, NGUONC_INDEX_MAX_PAGES)
        : Math.min(totalPages, 5);
      const pages = [];
      for (let page = 2; page <= targetPages; page++) pages.push(page);
      for (let offset = 0; offset < pages.length; offset += NGUONC_INDEX_CONCURRENCY) {
        const batch = pages.slice(offset, offset + NGUONC_INDEX_CONCURRENCY);
        const outcomes = await Promise.allSettled(batch.map(fetchNguoncIndexPage));
        for (let i = 0; i < outcomes.length; i++) {
          if (outcomes[i].status === "rejected") {
            console.log(`NguonC index page ${batch[i]} failed: ${outcomes[i].reason?.message || outcomes[i].reason}`);
          }
        }
        if (offset + NGUONC_INDEX_CONCURRENCY < pages.length) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      nguoncIndexState.status = targetPages < totalPages ? "partial" : "ready";
      nguoncIndexState.completedAt = new Date().toISOString();
      console.log(`NguonC index ${nguoncIndexState.status}: ${nguoncIndexState.indexedMovies} movie(s), ${nguoncIndexState.indexedPages}/${totalPages} page(s)`);
    } catch (error) {
      nguoncIndexState.status = nguoncCatalogIndex.size ? "partial" : "error";
      nguoncIndexState.lastError = error.message;
      console.log("NguonC index sync failed:", error.message);
    } finally {
      nguoncIndexState.syncPromise = null;
    }
  })();
  return nguoncIndexState.syncPromise;
}

async function refreshNguonCIndexHead() {
  try {
    for (let page = 1; page <= 5; page++) {
      await fetchNguoncIndexPage(page);
    }
    if (nguoncIndexState.status !== "syncing") nguoncIndexState.status = "ready";
    console.log(`NguonC index refreshed: ${nguoncIndexState.indexedMovies} movie(s)`);
  } catch (error) {
    nguoncIndexState.lastError = error.message;
    console.log("NguonC index refresh failed:", error.message);
  }
}

async function resolveNguonCStreams(title, year, type, episodeIndex = 0, originalTitle = "", requestedSeason = null, aliasNames = [], wantedIds = new Set()) {
  const perfStartedAt = Date.now();
  const perf = { searchMs: 0, indexMs: 0, detailMs: 0, playbackMs: 0, queries: 0, candidates: 0, streams: 0 };
  if (!title && !originalTitle && !aliasNames.length) return [];
  const queries = nguoncSearchQueries([title, originalTitle, ...aliasNames], year);
  const candidatesBySlug = new Map();

  // Keep the proven live-search path as the primary resolver.
  // The catalog index is added only as a supplemental source after live search.
  const searchStartedAt = Date.now();
  perf.queries = queries.length;
  const searchResults = await Promise.allSettled(
    queries.map(async query => ({
      query,
      payload: await nguoncGet(`/films/search?keyword=${encodeURIComponent(query)}&page=1`, 6000)
    }))
  );
  perf.searchMs = Date.now() - searchStartedAt;
  for (let index = 0; index < searchResults.length; index++) {
    const result = searchResults[index];
    const query = queries[index];
    if (result.status !== "fulfilled") {
      console.log(`NguonC search failed for "${query}": ${result.reason?.message || result.reason}`);
      continue;
    }
    const items = nguoncItems(result.value.payload);
    console.log(`NguonC search "${query}" -> ${items.length} result(s)`);
    for (const item of items) {
      if (!item?.slug) continue;
      if (type === "series" && Number.isInteger(requestedSeason) && requestedSeason > 0) {
        const candidateSeason = nguoncSeason(item);
        if (candidateSeason !== requestedSeason) {
          console.log(`NguonC season rejected "${item.slug}" for "${title}": requested=S${requestedSeason}, candidate=${candidateSeason ?? "unknown"}`);
          continue;
        }
      }
      const idMatch = wantedIds.size > 0 && nguoncHasMatchingId(item, wantedIds);
      const titleScore = nguoncTitleScore(item, queries);
      if (!idMatch && titleScore < 0.72) continue;
      const yearDistance = nguoncYearDistance(item.year, year);
      // Do not pair remakes/reboots with the wrong release year. If both
      // sides provide a year, only accept the same year (or a one-year
      // metadata discrepancy); title similarity alone is not sufficient.
      if (yearDistance !== 99 && yearDistance > 1) {
        console.log(`NguonC rejected "${item.slug}" for "${title}": year mismatch requested=${year}, candidate=${item.year}`);
        continue;
      }
      const yearBonus = yearDistance === 0 ? 0.08 : yearDistance === 1 ? 0.04 : 0;
      const score = (idMatch ? 2 : 0) + titleScore + yearBonus;
      const previous = candidatesBySlug.get(item.slug);
      if (!previous || score > previous._nguoncScore) {
        candidatesBySlug.set(item.slug, { ...item, _nguoncScore: score, _nguoncYearDistance: yearDistance, _nguoncIdMatch: idMatch });
      }
    }
  }

  // A verified live-search hit with matching external ID, title and year
  // is already a high-confidence result. Avoid scanning the entire in-memory
  // catalog index (10k+ rows) on this hot path; keep the index as fallback /
  // supplemental discovery when live search did not find a strong match.
  const hasStrongLiveMatch = [...candidatesBySlug.values()].some(item =>
    item._nguoncIdMatch && item._nguoncScore >= 2.7
  );
  const indexStartedAt = Date.now();
  const indexedCandidates = hasStrongLiveMatch ? [] : findNguoncIndexedCandidates(
    [title, originalTitle, ...aliasNames],
    year,
    type,
    requestedSeason,
    wantedIds
  );
  perf.indexMs = Date.now() - indexStartedAt;
  for (const item of indexedCandidates) {
    const titleScore = nguoncIndexScore(item, [title, originalTitle, ...aliasNames]);
    if (titleScore < 0.72) continue;
    const previous = candidatesBySlug.get(item.slug);
    if (!previous || item._nguoncScore > previous._nguoncScore) {
      candidatesBySlug.set(item.slug, { ...item, _fromNguoncIndex: true });
    }
  }
  if (indexedCandidates.length) {
    console.log(`NguonC index supplemental candidates for "${title}": ${indexedCandidates.length}`);
  }

  const candidates = [...candidatesBySlug.values()]
    .sort((a, b) => b._nguoncScore - a._nguoncScore)
    .slice(0, 8);

  if (!candidates.length) {
    // Search endpoints can omit a title that is directly accessible by its
    // NguonC slug. Try normalized title slugs after removing season suffixes.
    const directSlugs = nguoncDirectSlugCandidates([title, originalTitle, ...aliasNames]);
    for (const slug of directSlugs) {
      try {
        const movie = await getNguonCDetail(slug);
        if (!movie) continue;
        const detailNameScore = nguoncTitleScore(movie, [title, originalTitle, ...aliasNames]);
        const idMatch = wantedIds.size > 0 && nguoncHasMatchingId(movie, wantedIds);
        const yearDistance = nguoncYearDistance(movie.year, year);
        if (!idMatch && detailNameScore < 0.72) continue;
        if (yearDistance !== 99 && yearDistance > 1) continue;
        const detailSeason = nguoncSeason({
          name: movie.name || movie.title,
          original_name: movie.original_name,
          slug,
          season: movie.season,
          season_number: movie.season_number
        });
        if (type === "series" && Number.isInteger(requestedSeason) && requestedSeason > 0 &&
            detailSeason !== null && detailSeason !== requestedSeason) continue;
        candidates.push({
          slug,
          name: movie.name || movie.title || slug,
          year: movie.year,
          _nguoncScore: (idMatch ? 2 : 0) + detailNameScore,
          _nguoncYearDistance: yearDistance,
          _nguoncIdMatch: idMatch,
          _directSlug: true
        });
        candidatesBySlug.set(slug, candidates[candidates.length - 1]);
        console.log(`NguonC direct slug fallback matched: ${slug}`);
        break;
      } catch (error) {
        console.log(`NguonC direct slug lookup failed "${slug}": ${error.message}`);
      }
    }
  }
  if (!candidates.length) {
    console.log(`[KKPHIM_PERF] nguonc total=${Date.now() - perfStartedAt}ms search=${perf.searchMs}ms index=${perf.indexMs}ms queries=${perf.queries} candidates=0 streams=0 result=no_match`);
    console.log(`NguonC no title match: "${title}" / "${originalTitle}", year=${year || "unknown"}`);
    return [];
  }
  perf.candidates = candidates.length;
  console.log(`NguonC ranked candidates: ${candidates.map(item => `${item.slug}(${item._nguoncScore.toFixed(2)},idMatch=${!!item._nguoncIdMatch},yearDiff=${item._nguoncYearDistance})`).join(", ")}`);

  // Fetch details in small ranked batches. The previous implementation waited
  // for all candidates (up to 8) before attempting playback, even if the top
  // candidate was already playable. Two-at-a-time preserves ranking while
  // allowing playback to start without waiting for low-ranked candidates.
  const DETAIL_BATCH_SIZE = 2;
  for (let batchStart = 0; batchStart < candidates.length; batchStart += DETAIL_BATCH_SIZE) {
    const batch = candidates.slice(batchStart, batchStart + DETAIL_BATCH_SIZE);
    const detailStartedAt = Date.now();
    const detailResults = await Promise.allSettled(batch.map(candidate =>
      getNguonCDetail(candidate.slug)
    ));
    perf.detailMs += Date.now() - detailStartedAt;

    for (let offset = 0; offset < detailResults.length; offset++) {
      const candidateIndex = batchStart + offset;
      const candidate = candidates[candidateIndex];
      const result = detailResults[offset];
      if (result.status === "rejected") {
        console.log(`NguonC detail failed for ${candidate.slug}: ${result.reason?.message || result.reason}`);
        continue;
      }
      const movie = result.value;
      const detailValidation = validateNguonCDetail(
        movie,
        candidate,
        [title, originalTitle, ...aliasNames],
        year,
        type,
        requestedSeason
      );
      if (!detailValidation.ok) {
        console.log(`NguonC detail rejected "${candidate.slug}" for "${title}": ${detailValidation.reason}`);
        continue;
      }
      console.log(`NguonC detail "${candidate.slug}" validated (titleScore=${detailValidation.detailTitleScore.toFixed(2)}, type=${detailValidation.detailType || "unknown"}) -> ${Array.isArray(movie?.episodes) ? movie.episodes.length : 0} server(s)`);
      try {
        const playbackStartedAt = Date.now();
        const streams = await buildNguonCStreams(candidate, movie, title, type, episodeIndex);
        perf.playbackMs += Date.now() - playbackStartedAt;
        if (streams.length) {
          perf.streams = streams.length;
          console.log(`[KKPHIM_PERF] nguonc total=${Date.now() - perfStartedAt}ms search=${perf.searchMs}ms index=${perf.indexMs}ms detail=${perf.detailMs}ms playback=${perf.playbackMs}ms queries=${perf.queries} candidates=${perf.candidates} streams=${perf.streams} detailBatches=${Math.ceil((candidateIndex + 1) / DETAIL_BATCH_SIZE)} result=ok`);
          console.log(`NguonC matched "${title}" -> ${candidate.slug}, returned ${streams.length} stream(s)`);
          return streams;
        }
        console.log(`NguonC candidate has no playable/embed stream: ${candidate.slug}`);
      } catch (error) {
        console.log(`NguonC stream resolve failed for ${candidate.slug}: ${error.message}`);
      }
    }
  }
  console.log(`[KKPHIM_PERF] nguonc total=${Date.now() - perfStartedAt}ms search=${perf.searchMs}ms index=${perf.indexMs}ms detail=${perf.detailMs}ms playback=${perf.playbackMs}ms queries=${perf.queries} candidates=${perf.candidates} streams=0 result=unplayable`);
  return [];
}

const builder = new addonBuilder(manifest);


// =========================
// CATALOG
// =========================

builder.defineCatalogHandler(async ({
  type, id, extra }) => {
  try {
    const search = extra?.search?.trim();
// =====================
// CATALOG THỂ LOẠI
// =====================
if (id?.startsWith("genre-")) {
  const genre = id.replace("genre-", "");

  if (!GENRES[genre]) {
    return { metas: [] };
  }

  const skip = Number(extra?.skip || 0);
  const ITEMS_PER_PAGE = 24;
  const page =
    Math.floor(skip / ITEMS_PER_PAGE) + 1;

  const response = await cachedAxiosGet(
    `${API}/v1/api/the-loai/${genre}`,
    { params: { page } }
  );

  const items =
    response.data?.data?.items ||
    response.data?.items ||
    [];

  const metas = items.map(movie => ({
    id: `kkphim:${movie.slug}`,
    type: normalizeType(movie, "movie"),
    name: movie.name,
    poster: normalizeImage(movie.poster_url),
    description: movie.origin_name || ""
  }));

  return { metas: filterKnownMissingKkphimMetas(metas) };
}
    // =========================
    // SEARCH
    // =========================
    if (search) {
      const response = await cachedAxiosGet(`${API}/v1/api/tim-kiem`, {
        params: {
          keyword: search,
          page: 1
        }
      });

      const items =
        response.data?.data?.items ||
        response.data?.items ||
        [];

      const metas = items.map(movie => ({
        id: `kkphim:${movie.slug}`,
        type: filterSearchResult.actualType(movie) || normalizeType(movie, "movie"),
        name: movie.name,
        poster: normalizeImage(movie.poster_url),
        description: movie.origin_name || ""
      }));

      const filteredKkphim = await filterSearchResult({ type, extra }, { metas });
      const safeKkphimMetas = filterKnownMissingKkphimMetas(filteredKkphim.metas);
      let nguoncMetas = [];
      try {
        const relatedKkphim = items.filter(movie =>
          [movie.name, movie.origin_name].some(value =>
            value && (normalizeText(value).includes(normalizeText(search)) || normalizeText(search).includes(normalizeText(value)))
          )
        );
        const nguoncQueries = nguoncSearchQueries([
          search,
          ...relatedKkphim.flatMap(movie => [movie.name, movie.origin_name])
        ]);
        const wantedExternalIds = new Set(relatedKkphim.flatMap(movie => [...nguoncExternalIds(movie)]));
        const uniqueNguonc = new Map();
        const catalogQueries = nguoncQueries.slice(0, 6);
        const catalogSearches = await Promise.allSettled(catalogQueries.map(async nguoncQuery => ({
          query: nguoncQuery,
          payload: await nguoncGet(`/films/search?keyword=${encodeURIComponent(nguoncQuery)}&page=1`, 6000)
        })));
        for (let queryIndex = 0; queryIndex < catalogSearches.length; queryIndex++) {
          const result = catalogSearches[queryIndex];
          const nguoncQuery = catalogQueries[queryIndex];
          if (result.status !== "fulfilled") {
            console.log(`NguonC catalog search failed "${nguoncQuery}": ${result.reason?.message || result.reason}`);
            continue;
          }
          const nguoncResults = nguoncItems(result.value.payload);
          console.log(`NguonC catalog search "${nguoncQuery}" -> ${nguoncResults.length} result(s)`);
          for (const item of nguoncResults) {
            if (!item?.slug) continue;
            const idMatch = wantedExternalIds.size > 0 && nguoncHasMatchingId(item, wantedExternalIds);
            const titleScore = nguoncTitleScore(item, nguoncQueries);
            if (!idMatch && titleScore < 0.55) continue;
            const itemType = /series|tv|phim bo/i.test(String(item.type || item.category || "")) ? "series" : "movie";
            if (type && itemType !== type) continue;
            const previous = uniqueNguonc.get(item.slug);
            if (!previous || (idMatch && !previous._idMatch) || titleScore > (previous._titleScore || 0)) {
              uniqueNguonc.set(item.slug, { ...item, _idMatch: idMatch, _titleScore: titleScore });
            }
          }
        }
        // Direct known-slug fallback: NguonC search API may return zero results
        // even though the movie page and detail endpoint exist.
        const normalizedSearch = normalizeText(search);
        if (/dai thoai tay du|chinese odyssey|tien ly ki duyen/.test(normalizedSearch)) {
          const knownSlug = "tay-du-ky-ii-tien-ly-ki-duyen";
          if (!uniqueNguonc.has(knownSlug)) {
            try {
              const knownMovie = await getNguonCDetail(knownSlug);
              if (knownMovie) {
                uniqueNguonc.set(knownSlug, {
                  slug: knownSlug,
                  name: knownMovie.name || "Tây Du Ký II (Tiên Lý Kì Duyên)",
                  original_name: knownMovie.original_name || "A Chinese Odyssey II Cinderella",
                  year: knownMovie.year || 1995,
                  poster_url: knownMovie.poster_url || knownMovie.thumb_url || knownMovie.thumb || knownMovie.poster,
                  _directSlug: true
                });
                console.log("NguonC direct slug fallback matched:", knownSlug);
              }
            } catch (error) {
              console.log("NguonC direct slug fallback failed:", error.message);
            }
          }
        }
        nguoncMetas = [...uniqueNguonc.values()].slice(0, 10).map(item => ({
          id: `nguonc:${item.slug}`,
          type: /series|tv|phim bo/i.test(String(item.type || item.category || "")) ? "series" : "movie",
          name: item.name || item.title || item.original_name || item.slug,
          poster: normalizeImage(item.poster_url || item.thumb_url || item.thumb || item.poster),
          description: [item.original_name, item.year, "NguonC"].filter(Boolean).join(" • ")
        }));
      } catch (error) {
        console.log(`NguonC catalog search failed for "${search}": ${error.message}`);
      }
      return { metas: [...safeKkphimMetas, ...nguoncMetas] };
    }

    // =========================
    // CATALOG BÌNH THƯỜNG
    // =========================
    const endpoint =
  type === "series"
    ? `${API}/danh-sach/phim-bo`
    : `${API}/danh-sach/phim-le`;

// KKPhim hiện trả khoảng 24 phim / trang
const ITEMS_PER_PAGE = 24;

const skip = Number(extra?.skip || 0);

// Xác định trang KKPhim cần lấy
const page = Math.floor(skip / ITEMS_PER_PAGE) + 1;

const response = await cachedAxiosGet(endpoint, {
  params: { page }
});

const items = response.data?.items || [];

// Loại phim trùng slug
const uniqueItems = Array.from(
  new Map(
    items.map(movie => [movie.slug, movie])
  ).values()
);

const kkphimMetas = uniqueItems.map(movie => ({
  id: `kkphim:${movie.slug}`,
  type,
  name: movie.name,
  poster: normalizeImage(movie.poster_url),
  description: movie.origin_name || ""
}));

// Mix a small number of fresh NguonC titles into the SAME default catalog
// row, so clients see them beside KKPhim without opening a separate catalog.
// Keep KKPhim as the majority and avoid obvious same-title/year duplicates.
const nguoncItemsForType = [...nguoncCatalogIndex.values()]
  .filter(item => (nguoncKnownType(item) || "movie") === type)
  .sort((a, b) => {
    const at = Date.parse(a.updated_at || a.modified || a.created_at || 0) || 0;
    const bt = Date.parse(b.updated_at || b.modified || b.created_at || 0) || 0;
    return bt - at;
  });
const mixedNguoncMetas = [];
for (const item of nguoncItemsForType) {
  const name = item.name || item.title || item.original_name || item.slug;
  const duplicate = kkphimMetas.some(meta =>
    nguoncTitleScore(item, [meta.name, meta.description].filter(Boolean)) >= 0.88 &&
    (!item.year || !meta.description || String(meta.description).includes(String(item.year)))
  );
  if (duplicate) continue;
  mixedNguoncMetas.push({
    id: `nguonc:${item.slug}`,
    type,
    name,
    poster: normalizeImage(item.poster_url || item.thumb_url || item.thumb || item.poster),
    description: [item.original_name, item.year, "NguonC"].filter(Boolean).join(" • ")
  });
  if (mixedNguoncMetas.length >= 8) break;
}
const metas = [
  ...kkphimMetas.slice(0, 16),
  ...mixedNguoncMetas,
  ...kkphimMetas.slice(16)
].slice(0, 24);

return { metas: filterKnownMissingKkphimMetas(metas) };

  } catch (error) {
    console.error("Catalog error:", error.message);
    return { metas: [] };
  }
});

// =========================
// META
// =========================

builder.defineMetaHandler(async ({ type, id }) => {

  try {

    // META của addon chỉ quản lý các ID nội bộ kkphim:<slug>.
    // IMDb/TMDB IDs thuộc metadata addon khác; không được biến chúng thành slug KKPhim.
    if (id?.startsWith("nguonc:")) {
      const slug = id.slice("nguonc:".length).split(":")[0];
      if (!slug) return { meta: null };
      const movie = await getNguonCDetail(slug);
      if (!movie) return { meta: null };
      const poster = normalizeImage(movie.poster_url || movie.thumb_url || movie.thumb || movie.poster);
      const meta = {
        id,
        type,
        name: movie.name || movie.title || slug,
        poster,
        background: normalizeImage(movie.thumb_url || movie.poster_url || movie.thumb),
        description: movie.description || movie.content || "",
        releaseInfo: movie.year ? String(movie.year) : undefined
      };
      if (type === "series") {
        const servers = Array.isArray(movie.episodes) ? movie.episodes : [];
        const bestServer = servers.reduce((best, server) =>
          (Array.isArray(server?.items) ? server.items.length : 0) >
          (Array.isArray(best?.items) ? best.items.length : 0) ? server : best, servers[0] || {});
        const items = Array.isArray(bestServer?.items) ? bestServer.items : (Array.isArray(bestServer?.server_data) ? bestServer.server_data : []);
        meta.videos = items.map((ep, index) => ({
          id: `${id}:${index}`,
          title: ep.name || `Tập ${index + 1}`,
          thumbnail: meta.background || meta.poster,
          season: 1,
          episode: index + 1
        }));
      }
      return { meta };
    }

    if (!id || !id.startsWith("kkphim:")) {
      return { meta: null };
    }

    const slug = id.slice("kkphim:".length).split(":")[0];

    if (!slug || isKnownMissingKkphimSlug(slug)) {
      return { meta: null };
    }

    const response = await cachedAxiosGet(
      `${API}/phim/${encodeURIComponent(slug)}`
    );

    const movie = response.data.movie;

    if (!movie) {
      rememberMissingKkphimSlug(slug);
      return { meta: null };
    }
    missingKkphimSlugs.delete(slug);

    const meta = {
      id,
      type,
      name: movie.name,
      poster: normalizeImage(movie.poster_url),
      background: normalizeImage(movie.thumb_url),
      description: movie.content || "",
      releaseInfo: movie.year
        ? String(movie.year)
        : undefined
    };


    // SERIES / PHIM BỘ

    if (type === "series") {

      const episodes = [];

      const servers = uniqueServerEpisodes(response.data.episodes);

      if (servers.length > 0) {

        const bestServer = servers.reduce((best, server) => {
          const count = Array.isArray(server?.server_data) ? server.server_data.length : 0;
          const bestCount = Array.isArray(best?.server_data) ? best.server_data.length : 0;
          return count > bestCount ? server : best;
        }, servers[0]);

        (bestServer.server_data || []).forEach((ep, index) => {
          episodes.push({
            id: `${id}:${index}`,
            title: ep.name || `Tập ${index + 1}`,
            thumbnail: meta.background || meta.poster,
            season: 1,
            episode: index + 1
          });
        });

      }

      meta.videos = episodes;

    }

    return { meta };

  } catch (error) {

    if (id?.startsWith("kkphim:") && error.response?.status === 404) {
      const slug = id.slice("kkphim:".length).split(":")[0];
      rememberMissingKkphimSlug(slug);
      console.log(`KKPhim marked missing slug after 404: ${slug}`);
    }
    console.error("Meta error:", JSON.stringify({ id, type, status: error.response?.status || null, url: error.config?.url || null, message: error.message }));

    return { meta: null };

  }

});


// =========================
// STREAM
// =========================

builder.defineStreamHandler(async ({ type, id }) => {
  const streamStartedAt = Date.now();
  try {
    let response;
    let episodeIndex = 0;
    let requestedImdbId = null;
    let requestedTmdbId = null;
    let canonicalMeta = null;

    if (id.startsWith("nguonc:")) {
      const parts = id.split(":");
      const slug = parts[1];
      episodeIndex = parts.length >= 3 ? Number(parts[2]) : 0;
      const movie = await getNguonCDetail(slug);
      if (!movie) return { streams: [] };
      const candidate = { slug, name: movie.name || movie.title || slug };
      const streams = await buildNguonCStreams(candidate, movie, candidate.name, type, episodeIndex);
      return { streams };
    }

    // =====================================
    // PHIM MỞ TỪ CATALOG KKPHIM
    // =====================================
    if (id.startsWith("kkphim:")) {
      const parts = id.split(":");
      const slug = parts[1];

      episodeIndex =
        parts.length >= 3
          ? Number(parts[2])
          : 0;

      response = await cachedAxiosGet(
        `${API}/phim/${slug}`
      );
    }

    // TMDB catalog: resolve directly by TMDB ID, without title guessing.
    else if (id.startsWith("tmdb:")) {
      const match = id.match(/^tmdb:(\d+)(?::(\d+):(\d+))?$/);
      if (!match) return { streams: [] };
      const [, tmdbId, season, episode] = match;
      requestedTmdbId = tmdbId;
      if (type === "series") {
        if (!season || !episode || Number(season) < 1 || Number(episode) < 1) {
          return { streams: [] };
        }
        episodeIndex = Number(episode) - 1;
      }
      try {
        response = await cachedAxiosGet(
          `${API}/tmdb/${type === "series" ? "tv" : "movie"}/${tmdbId}`,
          { timeout: 8000 }
        );
      } catch (error) {
        if (error.response?.status === 404) return { streams: [] };
        throw error;
      }
      if (!response.data?.status || !response.data?.episodes?.length) {
        return { streams: [] };
      }
      if (type === "series") {
        const actualSeason = Number(response.data.movie?.tmdb?.season);
        if (Number.isInteger(actualSeason) && actualSeason > 0 && actualSeason !== Number(season)) {
          return { streams: [] };
        }
      }
    }

    // =====================================
    // PHIM TỪ TÌM KIẾM STREMIO / IMDB
    // =====================================
    else if (id.startsWith("tt")) {
      const parts = id.split(":");
      const imdbId = parts[0];
      requestedImdbId = imdbId;
      if (parts.length >= 3) {
        const episodeNumber = Number(parts[2]);
        if (!isNaN(episodeNumber) && episodeNumber > 0) episodeIndex = episodeNumber - 1;
      }

      const canonical = type === "movie" ? await getCanonicalImdbMetadata(imdbId, type) : null;
      canonicalMeta = canonical;
      try {
        response = await cachedAxiosGet(
          `${API}/imdb/title/${encodeURIComponent(imdbId)}`,
          { params: { type: type === "series" ? "tv" : "movie" }, timeout: 8000 }
        );
      } catch (directError) {
        if (directError.response?.status !== 404) throw directError;
        response = await resolveImdbFallback(imdbId, type);
        if (!response && type === "series") {
          response = await resolveKnownSeriesSeason(imdbId, Number(parts[1]));
        }
        if (!response) {
          console.log(`No KKPhim match for IMDb: ${imdbId}; trying NguonC ID fallback`);
          const nguoncStreams = await resolveNguonCByImdbId(imdbId, type, episodeIndex);
          return { streams: nguoncStreams };
        }
      }

      // KKPhim may return HTTP 200 with metadata for a different movie.
      // Verify identity before using any of its streams.
      if (type === "movie" && response && !isMatchingImdbMovie(response, imdbId, canonical)) {
        console.log(`KKPhim IMDb mismatch: ${imdbId} -> ${response.data?.movie?.name || "unknown"}; retrying fallback`);
        response = await resolveImdbFallback(imdbId, type);
        if (!isMatchingImdbMovie(response, imdbId, canonical)) {
          console.log(`No verified KKPhim movie match for IMDb: ${imdbId}; trying NguonC ID fallback`);
          const nguoncStreams = await resolveNguonCByImdbId(imdbId, type, episodeIndex);
          return { streams: nguoncStreams };
        }
      }
      if (!response) return { streams: [] };
    }

    else {
      return { streams: [] };
    }

    // IMDb series: prevent returning a different season when KKPhim
    // resolves a season-specific title (e.g. Part 4 for season 1).
    // Conservative guard: it does not guess a replacement season.
    if (type === "series" && id.startsWith("tt")) {
      const parts = id.split(":");
      const requestedSeason = Number(parts[1]);
      const requestedEpisode = Number(parts[2]);
      if (!Number.isInteger(requestedSeason) || requestedSeason < 1 ||
          !Number.isInteger(requestedEpisode) || requestedEpisode < 1) {
        return { streams: [] };
      }
      if (!response.data?.episodes?.length) {
        const aliasMatch = await resolveKnownSeriesSeason(parts[0], requestedSeason);
        if (aliasMatch) response = aliasMatch;
      }
      const movie = response.data?.movie || {};
      const seasonText = [movie.name, movie.origin_name, movie.slug]
        .filter(Boolean).join(" ");
      const seasonMatch = seasonText.match(
        /(?:phần|phan|season|ss)\s*[-_. ]*([0-9]{1,2})\b/i
      );
      if (seasonMatch && Number(seasonMatch[1]) !== requestedSeason) {
        console.log(`KKPhim season mismatch: ${id} -> ${movie.name}`);
        const matching = await resolveMatchingSeason(movie, requestedSeason);
        if (!matching) {
          const aliasMatch = await resolveKnownSeriesSeason(parts[0], requestedSeason);
          if (!aliasMatch) return { streams: [] };
          response = aliasMatch;
        } else {
          response = matching;
        }
      }
    }

    const servers = type === "series"
      ? uniqueServerEpisodes(response.data.episodes)
      : response.data.episodes || [];

    if (!servers.length) {
      return { streams: [] };
    }
const movieName =
  response.data.movie?.name ||
  response.data.movie?.origin_name ||
  "KKPhim";
    const movieYear = response.data.movie?.year || "";
    const quality =
  response.data.movie?.quality || "";

const displayName =
  movieYear ? `${movieName} • ${movieYear}` : movieName;
    const streams = [];

for (const server of servers) {
  const episode = server.server_data?.[episodeIndex];

  if (!episode) continue;

  const serverName =
  (server.server_name || "Server")
    .replace(/Lồng Tiếng/gi, "Thuyết Minh");
  
const qualityRaw = response.data.movie?.quality || "";

let resolution = "";

if (/4K|2160/i.test(qualityRaw)) {
  resolution = "4K";
} else if (/FHD|1080/i.test(qualityRaw)) {
  resolution = "1080p";
} else if (/HD|720/i.test(qualityRaw)) {
  resolution = "720p";
} else if (/480/i.test(qualityRaw)) {
  resolution = "480p";
}
  if (episode.link_m3u8) {
    streams.push({
  name: displayName,
  title: `KKPhim • ${serverName}${resolution ? ` • ${resolution}` : ""}`,
  url: episode.link_m3u8
});
  }
}
    
// NguonC là nguồn bổ sung riêng để kiểm thử trên nhánh server 2.
try {
  const requestedNguonSeason = type === "series"
    ? (id.startsWith("tmdb:") ? Number(id.split(":")[2]) : id.startsWith("tt") ? Number(id.split(":")[1]) : null)
    : null;
  const sourceMovie = response.data.movie || {};
  const aliasNames = nguoncTitleAliases(sourceMovie, canonicalMeta);
  const wantedNguoncIds = nguoncWantedIds(requestedImdbId, requestedTmdbId, sourceMovie);
  const nguoncStreams = await resolveNguonCStreams(
    movieName,
    movieYear,
    type,
    episodeIndex,
    sourceMovie.origin_name || "",
    requestedNguonSeason,
    aliasNames,
    wantedNguoncIds
  );
  for (const stream of nguoncStreams) {
    streams.push(stream);
  }
  console.log(`[KKPHIM_PERF] stream idType=${id.split(":")[0]} type=${type} total=${Date.now() - streamStartedAt}ms kkphimStreams=${streams.length - nguoncStreams.length} nguoncStreams=${nguoncStreams.length} result=${streams.length ? "ok" : "empty"}`);
} catch (nguoncError) {
  console.log("NguonC stream fallback error:", nguoncError.message);
}
return { streams };

  } catch (error) {
    console.log(`[KKPHIM_PERF] stream idType=${String(id || "").split(":")[0]} type=${type} total=${Date.now() - streamStartedAt}ms result=error`);
    console.error(
      "Stream error:",
      error.response?.status || "",
      error.message
    );

    return { streams: [] };
  }
});


// =========================
// START SERVER
// =========================

const port = process.env.PORT || 7000;

const app = express();

// =====================
// TRANG CẤU HÌNH KKPHIM
// =====================

app.get("/configure", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">

<title>Cấu hình KKPhim</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  font-family: Arial, sans-serif;
  color: #fff;

  background:
    linear-gradient(
      rgba(7, 5, 20, 0.78),
      rgba(7, 5, 20, 0.94)
    ),
    url("https://raw.githubusercontent.com/HoangAnh662/KKPhim/main/background.jpg");

  background-size: cover;
  background-position: center;
  background-attachment: fixed;
}

.page {
  min-height: 100vh;
  padding: 35px 16px;
  display: flex;
  justify-content: center;
}

.container {
  width: 100%;
  max-width: 850px;
}

.logo {
  text-align: center;
  margin-bottom: 18px;
}

.logo img {
  width: 105px;
  height: 105px;
  border-radius: 22px;
}

.panel {
  background: rgba(15, 10, 35, 0.88);
  border: 1px solid #873cff;
  border-radius: 25px;
  padding: 25px;
  backdrop-filter: blur(12px);
  box-shadow: 0 0 40px rgba(122, 50, 255, .22);
}

h1 {
  text-align: center;
  margin: 0 0 8px;
  font-size: 30px;
}

.subtitle {
  text-align: center;
  color: #c8c2dc;
  margin-bottom: 28px;
  line-height: 1.5;
}

.section-title {
  color: #c75cff;
  font-size: 20px;
  font-weight: bold;
  margin: 20px 0 12px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 12px;
}

.option {
  background: rgba(35, 28, 62, .85);
  border: 1px solid rgba(157, 80, 255, .4);
  border-radius: 14px;
  padding: 16px;
  display: flex;
  align-items: center;
  gap: 12px;
  cursor: pointer;
}

.option:hover {
  border-color: #b44cff;
}

.option input {
  width: 21px;
  height: 21px;
  accent-color: #a73cff;
}

.option span {
  font-size: 16px;
}

.default {
  border-color: #963cff;
}

.divider {
  height: 1px;
  background: rgba(255,255,255,.13);
  margin: 25px 0;
}

.genre-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.select-all {
  border: 1px solid #8242e8;
  border-radius: 10px;
  background: rgba(80,40,130,.35);
  color: white;
  padding: 9px 13px;
  cursor: pointer;
}

.install {
  width: 100%;
  margin-top: 28px;
  padding: 17px;
  border: 0;
  border-radius: 14px;

  background: linear-gradient(
    90deg,
    #bd2cff,
    #5c3cff
  );

  color: white;
  font-size: 18px;
  font-weight: bold;
  cursor: pointer;
  box-shadow: 0 8px 25px rgba(129,55,255,.35);
}

.note {
  text-align: center;
  color: #aaa2bf;
  margin-top: 14px;
  font-size: 13px;
}

@media (max-width: 600px) {
  .grid {
    grid-template-columns: repeat(2, 1fr);
  }

  .panel {
    padding: 18px;
  }

  h1 {
    font-size: 25px;
  }
} 
/* Phim lẻ + Phim bộ luôn nằm cùng 1 hàng */
.grid:has(.default) {
  grid-template-columns: repeat(2, 1fr);
}

/* Các thể loại bên dưới nhỏ gọn */
#genres {
  gap: 10px;
}

#genres .option {
  padding: 8px 8px;
  min-height: 52px;
  font-size: 14px;
  min-width: 0;
}

#genres .option input {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}

#genres .option span {
  white-space: nowrap;
  font-size: 14px;
}
.install-btn {
  width: 100%;
  padding: 18px;
  border: none;
  border-radius: 22px;
  background: linear-gradient(90deg, #1296f3, #304ffe);
  color: white;
  font-size: 18px;
  font-weight: 700;
  cursor: pointer;
}
</style>
</head>

<body>

<div class="page">
<div class="container">

  <div class="logo">
    <img
      src="https://raw.githubusercontent.com/HoangAnh662/KKPhim/main/logo.png"
      alt="KKPhim"
    >
  </div>

  <div class="panel">

    <h1>⚙️ Cấu hình KKPhim</h1>

    <div class="subtitle">
      Chọn các danh mục bạn muốn hiển thị trong Stremio.<br>
      Mặc định chỉ có Phim lẻ và Phim bộ.
    </div>

    <div class="section-title">
      Danh mục cơ bản
    </div>

    <div class="grid">

       <label class="option default">
  <input type="checkbox" id="movie" value="movie" checked>
  <span>🎞️ Phim lẻ</span>
</label>

<label class="option default">
  <input type="checkbox" id="series" value="series" checked>
  <span>🎬 Phim bộ</span>
</label>

    </div>

    <div class="divider"></div>

    <div class="genre-head">

      <div class="section-title">
        Thể loại tùy chọn
      </div>

      <button
        class="select-all"
        type="button"
        onclick="toggleAll()">
        ✓ Chọn tất cả
      </button>

    </div>

    <div class="grid" id="genres">

      <label class="option">
        <input type="checkbox" value="hanh-dong">
        <span>🔥 Hành động</span>
      </label>

      <label class="option">
        <input type="checkbox" value="tinh-cam">
        <span>❤️ Tình cảm</span>
      </label>

      <label class="option">
        <input type="checkbox" value="kinh-di">
        <span>👻 Kinh dị</span>
      </label>

      <label class="option">
        <input type="checkbox" value="vien-tuong">
        <span>🪐 Viễn tưởng</span>
      </label>

      <label class="option">
        <input type="checkbox" value="hai-huoc">
        <span>😄 Hài hước</span>
      </label>

      <label class="option">
        <input type="checkbox" value="hinh-su">
        <span>🛡️ Hình sự</span>
      </label>

      <label class="option">
        <input type="checkbox" value="chien-tranh">
        <span>🪖 Chiến tranh</span>
      </label>

      <label class="option">
        <input type="checkbox" value="phieu-luu">
        <span>🧭 Phiêu lưu</span>
      </label>

      <label class="option">
        <input type="checkbox" value="hoat-hinh">
        <span>🐻 Hoạt hình</span>
      </label>

      <label class="option">
        <input type="checkbox" value="gia-dinh">
        <span>🏠 Gia đình</span>
      </label>

      <label class="option">
        <input type="checkbox" value="tai-lieu">
        <span>📄 Tài liệu</span>
      </label>

      <label class="option">
        <input type="checkbox" value="than-thoai">
        <span>🔱 Thần thoại</span>
      </label>

      <label class="option">
        <input type="checkbox" value="phim-18">
        <span>🔞 Phim 18+</span>
      </label>

      <label class="option">
        <input type="checkbox" value="bi-an">
        <span>🕵️ Bí ẩn</span>
      </label>

      <label class="option">
        <input type="checkbox" value="chinh-kich">
        <span>🎭 Chính kịch</span>
      </label>

      <label class="option">
        <input type="checkbox" value="co-trang">
        <span>🏯 Cổ trang</span>
      </label>

      <label class="option">
        <input type="checkbox" value="hoc-duong">
        <span>🎓 Học đường</span>
      </label>

      <label class="option">
        <input type="checkbox" value="khoa-hoc">
        <span>🔬 Khoa học</span>
      </label>

      <label class="option">
        <input type="checkbox" value="kinh-dien">
        <span>🎞️ Kinh điển</span>
      </label>

      <label class="option">
        <input type="checkbox" value="lich-su">
        <span>📜 Lịch sử</span>
      </label>

      <label class="option">
        <input type="checkbox" value="mien-tay">
        <span>🤠 Miền Tây</span>
      </label>

      <label class="option">
        <input type="checkbox" value="phim-ngan">
        <span>⏱️ Phim ngắn</span>
      </label>

      <label class="option">
        <input type="checkbox" value="the-thao">
        <span>⚽ Thể thao</span>
      </label>

      <label class="option">
        <input type="checkbox" value="tre-em">
        <span>🧸 Trẻ em</span>
      </label>

      <label class="option">
        <input type="checkbox" value="tam-ly">
        <span>🧠 Tâm lý</span>
      </label>

      <label class="option">
        <input type="checkbox" value="vo-thuat">
        <span>🥋 Võ thuật</span>
      </label>

      <label class="option">
        <input type="checkbox" value="am-nhac">
        <span>🎵 Âm nhạc</span>
      </label>

    </div>

    <button
      class="install"
      type="button"
      onclick="installAddon()">
      🧩 CÀI VÀO STREMIO →
    </button>
<div style="margin-top:16px;">
  <button class="install-btn" onclick="copyManifest()">
    📋 SAO CHÉP ĐƯỜNG DẪN MANIFEST
  </button>
</div>
    <div class="note">
      Sau khi chọn xong, nhấn nút để cài addon vào Stremio.
    </div>

  </div>
</div>
</div>

<script>
let allSelected = false;
const savedConfig = new URLSearchParams(window.location.search)
  .get("selected");

if (savedConfig) {
  const saved = savedConfig.split(",");

  const movie = document.getElementById("movie");
  const series = document.getElementById("series");

  movie.checked = saved.includes("movie");
  series.checked = saved.includes("series");

  document.querySelectorAll("#genres input").forEach(input => {
    input.checked = saved.includes(input.value);
  });
}
function toggleAll() {
  allSelected = !allSelected;

  document
    .querySelectorAll("#genres input")
    .forEach(input => {
      input.checked = allSelected;
    });
}
function copyManifest() {
  const selected = [];

  if (document.getElementById("movie").checked) {
    selected.push("movie");
  }

  if (document.getElementById("series").checked) {
    selected.push("series");
  }

  document.querySelectorAll("#genres input:checked")
    .forEach(input => selected.push(input.value));

  const config = selected.join(",");

  const url =
    "https://kkphim-stremio-addon-ymoc.onrender.com/config/" +
    config +
    "/manifest.json";

  navigator.clipboard.writeText(url);

  const msg = document.createElement("div");
msg.innerHTML = "✅ ĐÃ SAO CHÉP!";
msg.style.cssText = "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#22183d;color:white;padding:18px 28px;border:2px solid #a83cff;border-radius:18px;font-size:18px;font-weight:700;z-index:9999;box-shadow:0 0 25px #8b2cff;white-space:nowrap;";

document.body.appendChild(msg);

setTimeout(() => {
  msg.remove();
}, 1800);
}
function installAddon() {
  const selected = [];

  if (document.getElementById("movie").checked) {
    selected.push("movie");
  }

  if (document.getElementById("series").checked) {
    selected.push("series");
  }

  document.querySelectorAll("#genres input:checked")
    .forEach(input => selected.push(input.value));

  const config = selected.join(",");

  window.location.href =
    "stremio://kkphim-stremio-addon-ymoc.onrender.com/config/" +
    config +
    "/manifest.json";
}
</script>

</body>
</html>
  `);
});
// =====================
// MANIFEST THEO CẤU HÌNH
// =====================
app.get("/config/:genres/configure", (req, res) => {
  res.redirect("/configure?selected=" + encodeURIComponent(req.params.genres));
});
app.get("/config/:genres/manifest.json", (req, res) => {
  const selected = req.params.genres.split(",");

  const showMovie = selected.includes("movie");
  const showSeries = selected.includes("series");

  const selectedGenres = selected.filter(
    item => GENRES[item]
  );

  const catalogs = [];

  if (showMovie) {
    catalogs.push(manifest.catalogs[0]);
  }

  if (showSeries) {
    catalogs.push(manifest.catalogs[1]);
  }

  selectedGenres.forEach(genre => {
    catalogs.push({
      type: "movie",
      id: `genre-${genre}`,
      name: `KKPhim - ${GENRES[genre]}`,
      extra: [
        { name: "skip", isRequired: false }
      ]
    });
  });

  const customManifest = {
    ...manifest,
    catalogs
  };

  res.json(customManifest);
});
app.get("/nguonc-index-status", (req, res) => {
  res.json({
    ...nguoncIndexState,
    syncPromise: undefined,
    indexedMovies: nguoncCatalogIndex.size,
    configuredMaxPages: NGUONC_INDEX_MAX_PAGES
  });
});

// Các route catalog / meta / stream hiện tại
// Route cho addon đã cấu hình
app.use("/config/:genres", (req, res, next) => {
  getRouter(builder.getInterface())(req, res, next);
});
app.get("/", (req, res) => {
  res.redirect("/configure");
});

// =========================
// NGUONC-ONLY EXPERIMENTAL ADDON
// Isolated resolver: catalog search, metadata and streams use NguonC only.
// Existing KKPhim + NguonC addon routes remain unchanged.
const nguoncOnlyManifest = {
  id: "org.kkphim.nguonc.only",
  version: "1.0.0",
  name: "NguonC Only (Test)",
  description: "Addon thử nghiệm chỉ tìm kiếm và phát phim từ NguonC.",
  resources: ["catalog", "meta", "stream"],
  types: ["movie", "series"],
  idPrefixes: ["nguonc:"],
  catalogs: [
    { type: "movie", id: "nguonc-only-movie", name: "NguonC Only - Phim lẻ", extra: [{ name: "search", isRequired: false }, { name: "skip", isRequired: false }] },
    { type: "series", id: "nguonc-only-series", name: "NguonC Only - Phim bộ", extra: [{ name: "search", isRequired: false }, { name: "skip", isRequired: false }] }
  ]
};
const nguoncOnlyBuilder = new addonBuilder(nguoncOnlyManifest);

nguoncOnlyBuilder.defineCatalogHandler(async ({ type, extra }) => {
  const search = String(extra?.search || "").trim();
  try {
    if (search) {
      const queries = nguoncSearchQueries([search]).slice(0, 4);
      const results = await Promise.allSettled(queries.map(query =>
        nguoncGet(`/films/search?keyword=${encodeURIComponent(query)}&page=1`, 6000)
      ));
      const unique = new Map();
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        for (const item of nguoncItems(result.value)) {
          if (!item?.slug) continue;
          const itemType = nguoncKnownType(item) || "movie";
          if (itemType !== type) continue;
          const score = nguoncTitleScore(item, queries);
          if (score < 0.55) continue;
          const previous = unique.get(String(item.slug));
          if (!previous || score > previous._score) unique.set(String(item.slug), { ...item, _score: score });
        }
      }
      return { metas: [...unique.values()].sort((a,b)=>b._score-a._score).slice(0,30).map(item => ({
        id: `nguonc:${item.slug}`,
        type,
        name: item.name || item.title || item.original_name || item.slug,
        poster: normalizeImage(item.poster_url || item.thumb_url || item.thumb || item.poster),
        description: [item.original_name, item.year, "NguonC"].filter(Boolean).join(" • ")
      })) };
    }
    const skip = Math.max(0, Number(extra?.skip || 0));
    const items = [...nguoncCatalogIndex.values()].filter(item =>
      (nguoncKnownType(item) || "movie") === type
    ).slice(skip, skip + 24);
    return { metas: items.map(item => ({
      id: `nguonc:${item.slug}`,
      type,
      name: item.name || item.title || item.original_name || item.slug,
      poster: normalizeImage(item.poster_url || item.thumb_url || item.thumb || item.poster),
      description: [item.original_name, item.year, "NguonC"].filter(Boolean).join(" • ")
    })) };
  } catch (error) {
    console.log(`NguonC-only catalog error: ${error.message}`);
    return { metas: [] };
  }
});

nguoncOnlyBuilder.defineMetaHandler(async ({ type, id }) => {
  try {
    if (!id?.startsWith("nguonc:")) return { meta: null };
    const slug = id.slice("nguonc:".length).split(":")[0];
    const movie = await getNguonCDetail(slug);
    if (!movie) return { meta: null };
    const poster = normalizeImage(movie.poster_url || movie.thumb_url || movie.thumb || movie.poster);
    const background = normalizeImage(movie.thumb_url || movie.poster_url || movie.thumb);
    const meta = {
      id, type,
      name: movie.name || movie.title || slug,
      poster, background,
      description: movie.description || movie.content || "",
      releaseInfo: movie.year ? String(movie.year) : undefined
    };
    if (type === "series") {
      const servers = Array.isArray(movie.episodes) ? movie.episodes : [];
      const best = servers.reduce((a,b) =>
        (Array.isArray(b?.items) ? b.items.length : Array.isArray(b?.server_data) ? b.server_data.length : 0) >
        (Array.isArray(a?.items) ? a.items.length : Array.isArray(a?.server_data) ? a.server_data.length : 0) ? b : a, servers[0] || {});
      const eps = Array.isArray(best?.items) ? best.items : (Array.isArray(best?.server_data) ? best.server_data : []);
      meta.videos = eps.map((ep,index) => ({
        id: `${id}:${index}`,
        title: ep.name || `Tập ${index + 1}`,
        thumbnail: background || poster,
        season: nguoncSeason(movie) || 1,
        episode: index + 1
      }));
    }
    return { meta };
  } catch (error) {
    console.log(`NguonC-only meta error: ${error.message}`);
    return { meta: null };
  }
});

nguoncOnlyBuilder.defineStreamHandler(async ({ type, id }) => {
  const startedAt = Date.now();
  try {
    if (!id?.startsWith("nguonc:")) return { streams: [] };
    const parts = id.split(":");
    const slug = parts[1];
    const episodeIndex = parts.length >= 3 ? Math.max(0, Number(parts[2]) || 0) : 0;
    const movie = await getNguonCDetail(slug);
    if (!movie) return { streams: [] };
    const candidate = { slug, name: movie.name || movie.title || slug };
    const streams = await buildNguonCStreams(candidate, movie, candidate.name, type, episodeIndex);
    console.log(`[NGUONC_ONLY_PERF] slug=${slug} type=${type} total=${Date.now()-startedAt}ms streams=${streams.length}`);
    return { streams };
  } catch (error) {
    console.log(`[NGUONC_ONLY_PERF] id=${id} total=${Date.now()-startedAt}ms error=${error.message}`);
    return { streams: [] };
  }
});

app.use("/nguonc-only", getRouter(nguoncOnlyBuilder.getInterface()));
app.use("/", getRouter(builder.getInterface()));

app.listen(port, () => {
  console.log(`KKPhim addon running on port ${port}`);
  // Start catalog indexing after the HTTP server is accepting requests.
  setTimeout(() => syncNguonCCatalogIndex({ full: false }), 1500);
  const refreshTimer = setInterval(refreshNguonCIndexHead, 10 * 60_000);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();
});