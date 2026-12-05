// Shared PhimAPI client: bounded concurrency, short-lived response cache,
// in-flight request deduplication, and gentle handling of HTTP 429.
const axios = require("axios");

const API_HOST = "phimapi.com";
const MAX_CONCURRENT = 4;
const MAX_CACHE_ENTRIES = 500;
const cache = new Map();
const pending = new Map();
let active = 0;
let blockedUntil = 0;
const waitQueue = [];

function isPhimApi(url) {
  try {
    return new URL(url, "https://phimapi.com").hostname === API_HOST;
  } catch (_) {
    return false;
  }
}

function stableParams(params) {
  if (!params || typeof params !== "object") return "";
  return Object.keys(params).sort().flatMap(key => {
    const value = params[key];
    if (value === undefined || value === null) return [];
    return (Array.isArray(value) ? value : [value])
      .map(item => encodeURIComponent(key) + "=" + encodeURIComponent(String(item)));
  }).join("&");
}

function cacheTtl(url) {
  const path = new URL(url, "https://phimapi.com").pathname;
  if (path.includes("/v1/api/tim-kiem")) return 2 * 60 * 1000;
  if (path.startsWith("/danh-sach/") || path.startsWith("/v1/api/the-loai/")) return 3 * 60 * 1000;
  if (path.startsWith("/phim/")) return 5 * 60 * 1000;
  if (path.startsWith("/tmdb/") || path.startsWith("/imdb/")) return 3 * 60 * 1000;
  return 0;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return;
  }
  await new Promise(resolve => waitQueue.push(resolve));
}

function release() {
  const next = waitQueue.shift();
  if (next) next();
  else active = Math.max(0, active - 1);
}

async function withLimit(task) {
  await acquire();
  try {
    return await task();
  } finally {
    release();
  }
}

function retryDelay(error, attempt) {
  const header = error.response?.headers?.["retry-after"];
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.min(5000, Math.max(500, seconds * 1000));
    const dateDelay = Date.parse(header) - Date.now();
    if (Number.isFinite(dateDelay) && dateDelay > 0) return Math.min(5000, dateDelay);
  }
  return Math.min(4000, 700 * (2 ** attempt));
}

async function fetchWithRetry(url, config) {
  return withLimit(async () => {
    for (let attempt = 0; ; attempt++) {
      const cooldown = blockedUntil - Date.now();
      if (cooldown > 0) await sleep(cooldown);
      try {
        return await axios.get(url, config);
      } catch (error) {
        if (error.response?.status !== 429 || attempt >= 2) throw error;
        const delay = retryDelay(error, attempt);
        blockedUntil = Math.max(blockedUntil, Date.now() + delay);
        console.warn(`PhimAPI rate limited (429); retry ${attempt + 1}/2 after ${delay}ms`);
      }
    }
  });
}

async function get(url, config = {}) {
  if (!isPhimApi(url)) return axios.get(url, config);
  const { noCache, ...requestConfig } = config;
  if (noCache) return fetchWithRetry(url, requestConfig);

  const ttl = cacheTtl(url);
  const key = String(url) + "?" + stableParams(config.params);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.response;
  }
  if (cached) cache.delete(key);
  if (pending.has(key)) return pending.get(key);

  const request = fetchWithRetry(url, requestConfig)
    .then(response => {
      if (ttl > 0 && response?.status >= 200 && response.status < 300) {
        cache.set(key, { response, expiresAt: Date.now() + ttl });
        while (cache.size > MAX_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value);
        }
      }
      return response;
    })
    .finally(() => pending.delete(key));

  pending.set(key, request);
  return request;
}

module.exports = { get };
