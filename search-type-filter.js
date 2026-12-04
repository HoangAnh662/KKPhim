// Search catalog type guard for Nuvio/Stremio.
// Loaded before index.js so search results are verified against KKPhim detail data.
// Known types are kept only in the correct catalog. Unknown/failed checks are kept
// using the result type when detail verification is unavailable.
const axios = require("axios");

const API = "https://phimapi.com";
const TYPE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_TYPE_CACHE_ENTRIES = 1500;
const MAX_CONCURRENT_TYPE_CHECKS = 4;

const typeCache = new Map();
const pendingTypeChecks = new Map();
const typeCheckQueue = [];
let activeTypeChecks = 0;

function runTypeCheckQueue() {
  while (
    activeTypeChecks < MAX_CONCURRENT_TYPE_CHECKS &&
    typeCheckQueue.length
  ) {
    const run = typeCheckQueue.shift();
    activeTypeChecks++;
    Promise.resolve()
      .then(run.task)
      .then(run.resolve, run.reject)
      .finally(() => {
        activeTypeChecks--;
        runTypeCheckQueue();
      });
  }
}

function scheduleTypeCheck(task) {
  return new Promise((resolve, reject) => {
    typeCheckQueue.push({ task, resolve, reject });
    runTypeCheckQueue();
  });
}

function cacheType(slug, type) {
  typeCache.set(slug, {
    type,
    expiresAt: Date.now() + TYPE_CACHE_TTL_MS
  });

  if (typeCache.size > MAX_TYPE_CACHE_ENTRIES) {
    for (const [key, entry] of typeCache) {
      if (entry.expiresAt <= Date.now()) typeCache.delete(key);
      if (typeCache.size <= MAX_TYPE_CACHE_ENTRIES * 0.8) break;
    }
  }
}

function actualType(movie, episodes = []) {
  const raw = String(movie?.type || movie?.category || "").toLowerCase();
  if (["series", "tvshows", "phim-bo"].includes(raw)) return "series";
  if (["single", "movie", "phim-le"].includes(raw)) return "movie";
  if (["hoathinh", "hoat-hinh", "anime", "animation"].includes(raw)) {
    const tmdbType = String(movie?.tmdb?.type || "").toLowerCase();
    if (tmdbType === "tv") return "series";
    if (tmdbType === "movie") return "movie";
    const total = Number(String(movie?.episode_total || "").match(/^\s*(\d+)/)?.[1] || 0);
    const maxEpisodes = Math.max(0, ...episodes.map(server =>
      Array.isArray(server?.server_data) ? server.server_data.length : 0
    ));
    if (total > 1 || maxEpisodes > 1) return "series";
    if (total === 1 || /^full$/i.test(String(movie?.episode_current || "").trim())) return "movie";
  }
  return null;
}

async function getVerifiedType(slug) {
  const cached = typeCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) {
    return { verified: true, type: cached.type };
  }
  if (cached) typeCache.delete(slug);

  const pending = pendingTypeChecks.get(slug);
  if (pending) return pending;

  const request = scheduleTypeCheck(async () => {
    const detail = await axios.get(`${API}/phim/${encodeURIComponent(slug)}`, {
      timeout: 6000
    });
    const type = actualType(detail.data?.movie, detail.data?.episodes || []);
    // Cache only successful API responses. Never cache 429/timeouts as valid data.
    cacheType(slug, type);
    return { verified: true, type };
  }).finally(() => {
    pendingTypeChecks.delete(slug);
  });

  pendingTypeChecks.set(slug, request);
  return request;
}

module.exports = async function filterSearchResult(args, result) {
  const search = args?.extra?.search?.trim();

  if (!search || !Array.isArray(result?.metas) || !result.metas.length) {
    return result;
  }

  const checked = await Promise.all(
    result.metas.map(async meta => {
      // Preserve a known result type if the detail API is unavailable.
      // Never relabel a known movie as series (or the reverse).
      const fallback = meta.type === "movie" || meta.type === "series"
        ? (meta.type === args.type ? meta : null)
        : { ...meta, type: args.type };
      const slug = String(meta?.id || "").startsWith("kkphim:")
        ? String(meta.id).slice("kkphim:".length).split(":")[0]
        : "";

      // Never drop a search result just because its slug/type cannot be verified.
      if (!slug) return fallback;

      try {
        const verified = await getVerifiedType(slug);
        if (verified.type) {
          if (verified.type !== args.type) return null;
          return { ...meta, type: verified.type };
        }

        // Unknown detail type: preserve the search result type.
        return fallback;
      } catch (error) {
        console.log(`Search type check failed: ${slug} - ${error.message}`);
        // API failure must not move a known result into the wrong catalog.
        return fallback;
      }
    })
  );

  return { ...result, metas: checked.filter(Boolean) };
};

module.exports.actualType = actualType;
