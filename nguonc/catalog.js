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
    const relayUrl = String(process.env.NGUONC_RELAY_URL || "").replace(/\\/+$/, "");
    const relayKey = process.env.NGUONC_RELAY_KEY || "";

    // Use the Singapore relay first in production. The Virginia Render
    // instance can be challenged by Cloudflare when calling NguonC directly.
    if (relayUrl && relayKey) {
      try {
        const response = await axios.get(relayUrl + "/proxy", {
          params: { path },
          timeout: 6500,
          headers: {
            "X-Relay-Key": relayKey,
            "Accept": "application/json,text/plain,*/*"
          }
        });
        console.log("NguonC catalog relay Singapore OK:", path);
        return response.data;
      } catch (error) {
        console.log(
          "NguonC catalog relay failed (" +
          (error.response?.status || error.code || error.message) +
          "); trying direct API fallback"
        );
      }
    }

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
  const wantedTokens = wanted.split(" ").filter(Boolean);
  const names = [item?.name, item?.original_name, item?.title]
    .filter(Boolean).map(normalizeText);
  if (!wanted || !wantedTokens.length) return 0;
  let best = 0;
  for (const name of names) {
    if (!name) continue;
    if (name === wanted) {
      best = Math.max(best, 1);
      continue;
    }
    // Match complete words/phrases only. Avoid false positives such as
    // "Avatar" matching "Avataro Sentai Donbrothers".
    if ((` ${name} `).includes(` ${wanted} `)) {
      best = Math.max(best, 0.92);
      continue;
    }
    const nameTokens = name.split(" ").filter(Boolean);
    const nameSet = new Set(nameTokens);
    const wantedSet = new Set(wantedTokens);
    const overlap = [...wantedSet].filter(token => nameSet.has(token)).length;
    if (!overlap) continue;
    const recall = overlap / wantedSet.size;
    const precision = overlap / nameSet.size;
    best = Math.max(best, recall * (0.75 + 0.25 * precision));
  }
  return best;
}
function searchVariants(query) {
  const normalized = normalizeText(query);
  const variants = [String(query || "").trim(), normalized].filter(Boolean);

  // In this NguonC integration, the short Vietnamese title "Mối Tình
  // Ngoại Truyện" refers to the sequel (2017): Tây Du Ký 2.
  // Keep the 2013 original separate and only search it when its English
  // title is explicitly requested.
  const sequelQuery = /moi tinh ngoai truyen/.test(normalized) ||
    /journey to the west the demons strike back|demons strike back|\\b2017\\b|\\b2\\b|phan 2|part 2/.test(normalized);
  const originalQuery = /journey to the west conquering the demons|conquering the demons|\\b2013\\b/.test(normalized);

  if (sequelQuery) {
    variants.push("Tây Du Ký 2: Mối Tình Ngoại Truyện");
    variants.push("Tây Du Ký: Mối Tình Ngoại Truyện 2");
    variants.push("Journey to the West: The Demons Strike Back");
    variants.push("Journey to the West The Demons Strike Back");
  }

  if (originalQuery) {
    variants.push("Tây Du Ký: Mối Tình Ngoại Truyện (2013)");
    variants.push("Journey to the West: Conquering the Demons");
    variants.push("Journey to the West Conquering the Demons");
  }

  if (/dai thoai tay du|chinese odyssey|nguyet quang bao hap/.test(normalized)) {
    variants.push("Tây Du Ký 2 Đại Thoại Tây Du");
    variants.push("Tây Du Ký Đại Thoại Tây Du");
    variants.push("A Chinese Odyssey");
  }

  return [...new Set(variants.map(value => value.trim()).filter(Boolean))];
}
async function searchNguonCCatalog({ search, type }) {
  const query = String(search || "").trim();
  if (!query) return [];
  const queries = searchVariants(query);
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
      const score = Math.max(...queries.map(keyword => titleScore(item, keyword)));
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
