const axios = require("axios");
const { APIS, USER_AGENT } = require("./config");

const cache = new Map();
function normalizeText(value = "") {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function extractItems(payload) {
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.data?.items)) return payload.data.items;
  if (Array.isArray(payload?.data?.data?.items)) return payload.data.data.items;
  return [];
}
function itemType(item, fallbackType = "movie") {
  const raw = normalizeText([item?.type, item?.category, item?.movie_type, item?.film_type,
    item?.type_name, item?.category_name].filter(Boolean).join(" "));
  if (/series|tv|phim\s*bo|tvshows/.test(raw)) return "series";
  if (/movie|single|phim\s*le/.test(raw)) return "movie";
  return fallbackType;
}
function posterUrl(value) {
  if (!value) return undefined;
  const url = String(value).trim();
  if (/^https?:\/\//i.test(url)) return url;
  return "https://phim.nguonc.com" + (url.startsWith("/") ? url : "/" + url);
}
async function get(path) {
  const key = path;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.promise;
  const promise = (async () => {
    let lastError;
    for (const base of APIS) {
      try {
        const response = await axios.get(base + path, {
          timeout: 6500,
          headers: {
            "User-Agent": USER_AGENT,
            "Accept": "application/json,text/plain,*/*",
            "Referer": "https://phim.nguonc.com/"
          }
        });
        return response.data;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("NguonC API unavailable");
  })().catch(error => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { promise, expiresAt: now + 45_000 });
  if (cache.size > 300) {
    for (const [cacheKey, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(cacheKey);
      if (cache.size <= 240) break;
    }
  }
  return promise;
}
function titleScore(item, query) {
  const wanted = normalizeText(query);
  const names = [item?.name, item?.original_name, item?.title].filter(Boolean).map(normalizeText);
  if (!wanted) return 0;
  let best = 0;
  for (const name of names) {
    if (name === wanted) best = Math.max(best, 1);
    else if (name.includes(wanted) || wanted.includes(name)) best = Math.max(best, 0.82);
    else {
      const a = new Set(name.split(" "));
      const b = new Set(wanted.split(" "));
      const overlap = [...a].filter(token => b.has(token)).length;
      const denominator = Math.max(a.size, b.size);
      if (denominator) best = Math.max(best, overlap / denominator);
    }
  }
  return best;
}
async function searchNguonCCatalog({ search, type }) {
  const query = String(search || "").trim();
  if (!query) return [];
  const normalized = normalizeText(query);
  const queries = [...new Set([query, normalized].filter(Boolean))];
  const results = await Promise.allSettled(queries.map(async keyword => ({
    keyword,
    payload: await get("/films/search?keyword=" + encodeURIComponent(keyword) + "&page=1")
  })));
  const bySlug = new Map();
  for (const result of results) {
    if (result.status !== "fulfilled") {
      console.log("NguonC search failed:", result.reason?.message || result.reason);
      continue;
    }
    const items = extractItems(result.value.payload);
    for (const item of items) {
      if (!item?.slug || itemType(item, type) !== type) continue;
      const score = titleScore(item, query);
      if (score < 0.35) continue;
      const previous = bySlug.get(String(item.slug));
      if (!previous || score > previous._score) bySlug.set(String(item.slug), { ...item, _score: score });
    }
  }
  return [...bySlug.values()].slice(0, 15).map(item => ({
    id: "nguonc:" + item.slug,
    type: itemType(item, type),
    name: item.name || item.title || item.original_name || item.slug,
    poster: posterUrl(item.poster_url || item.thumb_url || item.thumb || item.poster),
    description: [item.original_name, item.year, "NguonC"].filter(Boolean).join(" • "),
    releaseInfo: item.year ? String(item.year) : undefined
  }));
}

module.exports = { searchNguonCCatalog };
