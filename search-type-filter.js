// Search catalog type guard for Nuvio/Stremio.
// Loaded before index.js so search results are verified against KKPhim detail data.
// Known types are kept only in the correct catalog. Unknown/failed checks are kept
// using the result type when detail verification is unavailable.
const axios = require("axios");

const API = "https://phimapi.com";
const MAX_DETAIL_CONCURRENCY = 3;
const DETAIL_TYPE_CACHE_TTL = 5 * 60 * 1000;
const UNKNOWN_TYPE_CACHE_TTL = 30 * 1000;
const RATE_LIMIT_CACHE_TTL = 5 * 1000;

let activeDetailRequests = 0;
const detailRequestQueue = [];
const detailTypeCache = new Map();
const detailTypeInflight = new Map();

function withDetailLimit(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeDetailRequests += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeDetailRequests -= 1;
          const next = detailRequestQueue.shift();
          if (next) next();
        });
    };

    if (activeDetailRequests < MAX_DETAIL_CONCURRENCY) run();
    else detailRequestQueue.push(run);
  });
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

async function getDetailType(slug) {
  const now = Date.now();
  const cached = detailTypeCache.get(slug);
  if (cached && cached.expiresAt > now) return cached.type;
  if (cached) detailTypeCache.delete(slug);

  const pending = detailTypeInflight.get(slug);
  if (pending) return pending;

  const request = withDetailLimit(() =>
    axios.get(\`\${API}/phim/\${encodeURIComponent(slug)}\`, { timeout: 6000 })
  ).then(detail => {
    const type = actualType(detail.data?.movie, detail.data?.episodes || []);
    detailTypeCache.set(slug, {
      type,
      expiresAt: Date.now() + (type ? DETAIL_TYPE_CACHE_TTL : UNKNOWN_TYPE_CACHE_TTL)
    });
    return type;
  }).catch(error => {
    const status = error.response?.status;
    // Briefly damp repeated requests when the upstream API rate-limits us.
    if (status === 429) {
      detailTypeCache.set(slug, { type: null, expiresAt: Date.now() + RATE_LIMIT_CACHE_TTL });
      console.log(\`Search type check rate-limited: \${slug}\`);
    } else {
      console.log(\`Search type check failed: \${slug} - \${error.message}\`);
    }
    return null;
  }).finally(() => {
    if (detailTypeInflight.get(slug) === request) detailTypeInflight.delete(slug);
  });

  detailTypeInflight.set(slug, request);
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

      const type = await getDetailType(slug);

      // If KKPhim clearly identifies the type, show it only in the correct row.
      if (type) {
        if (type !== args.type) return null;
        return { ...meta, type };
      }

      // Unknown detail type or API failure: preserve the search result type.
      return fallback;
    })
  );

  return { ...result, metas: checked.filter(Boolean) };
};

module.exports.actualType = actualType;
