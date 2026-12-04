const axios = require("axios");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { APIS: NGUONC_APIS, USER_AGENT: NGUONC_UA } = require("./config");

const responseCache = new Map();
function cachedRequest(key, ttlMs, loader) {
  const now = Date.now();
  const cached = responseCache.get(key);
  if (cached && cached.expiresAt > now) return cached.promise;
  const promise = Promise.resolve().then(loader).catch(error => {
    if (responseCache.get(key)?.promise === promise) responseCache.delete(key);
    throw error;
  });
  responseCache.set(key, { promise, expiresAt: now + ttlMs });
  if (responseCache.size > 300) {
    for (const [cacheKey, entry] of responseCache) {
      if (entry.expiresAt <= now) responseCache.delete(cacheKey);
      if (responseCache.size <= 240) break;
    }
  }
  return promise;
}
function normalizeText(value = "") {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function extractSeason(movie) {
  const value = [movie?.name, movie?.origin_name, movie?.slug].filter(Boolean).join(" ");
  const match = value.match(/(?:phần|phan|season|ss)\s*[-_. ]*([0-9]{1,2})\b/i);
  return match ? Number(match[1]) : null;
}

// =========================
// NGUONC FALLBACK (ISOLATED MODULE)
// =========================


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

async function requestNguoncWith429Retry(request, label) {
  try {
    return await request();
  } catch (error) {
    if (Number(error.response?.status) !== 429) throw error;
    const retryAfter = Number(error.response?.headers?.["retry-after"]);
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(2500, retryAfter * 1000)
      : 700;
    console.log(`NguonC rate limited (429) at ${label}; retrying once after ${waitMs}ms`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
    return await request();
  }
}

async function nguoncGet(path, timeout = 6000) {
  const ttl = path.startsWith("/films/search") ? 45_000 : path.startsWith("/film/") ? 5 * 60_000 : 30_000;
  return cachedRequest("nguonc:" + path, ttl, async () => {
    const relayUrl = String(process.env.NGUONC_RELAY_URL || "").replace(/\\/+$/, "");
    const relayKey = process.env.NGUONC_RELAY_KEY || "";
    if (relayUrl && relayKey) {
      try {
        const response = await requestNguoncWith429Retry(() => axios.get(relayUrl + "/proxy", {
          params: { path },
          timeout,
          headers: { "X-Relay-Key": relayKey, "Accept": "application/json,text/plain,*/*" }
        }), "Singapore relay");
        console.log(`NguonC relay Singapore OK: ${path}`);
        return response.data;
      } catch (error) {
        console.log(`NguonC relay failed (${error.response?.status || error.code || error.message}); falling back to direct API`);
      }
    }
    let lastError;
    for (const base of NGUONC_APIS) {
      try {
        const response = await requestNguoncWith429Retry(() => axios.get(base + path, {
          timeout,
          headers: {
            "User-Agent": NGUONC_UA,
            "Accept": "application/json,text/plain,*/*",
            "Referer": "https://phim.nguonc.com/"
          }
        }), base);
        return response.data;
      } catch (error) {
        lastError = error;
        console.log(`NguonC API ${base + path} failed: ${error.response?.status || error.code || error.message}`);
        // A second 429 means the upstream is still throttling us. Do not fan
        // the same request out to every origin and amplify the rate limit.
        if (Number(error.response?.status) === 429) break;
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
          console.log(`NguonC bootstrap ${playlistFormat} returned master playlist for ${slug}; HLS validation deferred to stream builder`);
          return { url: playlist, referer: embed, isHlsBootstrap: true };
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

// Lightweight HLS health check: verify the master playlist and one selected
// rendition playlist, without downloading video segments. Definitive dead/invalid
// responses are rejected; transient blocks/timeouts remain indeterminate so a
// temporary CDN/network issue does not hide a potentially playable stream.
async function probeNguonCHls(url, referer) {
  const headers = { referer: referer || "https://phim.nguonc.com/" };
  const deadline = Date.now() + 2500;
  const readPlaylist = async target => {
    const remaining = deadline - Date.now();
    if (remaining <= 150) throw new Error("HLS probe budget exhausted");
    const response = await nguoncHttp2(target, {
      headers,
      timeout: Math.min(1400, remaining),
      redirects: 3
    });
    const body = String(response.text || "").trim();
    if (!body.startsWith("#EXTM3U")) return { ok: false, definitive: true, reason: "not_hls" };
    return { ok: true, body };
  };
  try {
    const master = await readPlaylist(url);
    if (!master.ok) return master;
    const masterLines = master.body.split(String.fromCharCode(10)).map(line => line.trim());
    let variantUri = "";
    for (let i = 0; i < masterLines.length; i++) {
      if (!masterLines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
      for (let j = i + 1; j < masterLines.length; j++) {
        if (!masterLines[j] || masterLines[j].startsWith("#")) continue;
        variantUri = masterLines[j];
        break;
      }
      if (variantUri) break;
    }
    let firstVariantUrl = "";
    try { if (variantUri) firstVariantUrl = new URL(variantUri, url).toString(); } catch (_) {}
    if (!firstVariantUrl) {
      const hasMediaEntries = /#EXTINF:|#EXT-X-TARGETDURATION:|#EXT-X-MEDIA-SEQUENCE:/i.test(master.body);
      return hasMediaEntries ? { ok: true, checked: "media_playlist" } : { ok: false, definitive: true, reason: "empty_playlist" };
    }
    const rendition = await readPlaylist(firstVariantUrl);
    if (!rendition.ok) return { ...rendition, reason: "rendition_" + rendition.reason };
    const hasMediaEntries = /#EXTINF:|#EXT-X-TARGETDURATION:|#EXT-X-MEDIA-SEQUENCE:/i.test(rendition.body);
    if (!hasMediaEntries && !/#EXT-X-STREAM-INF:/i.test(rendition.body)) {
      return { ok: false, definitive: true, reason: "empty_rendition" };
    }
    return { ok: true, checked: "master_and_rendition" };
  } catch (error) {
    const status = Number(String(error.message || "").match(/HTTP[^0-9]*([0-9]{3})/)?.[1] || 0);
    if (status === 404 || status === 410) return { ok: false, definitive: true, reason: "http_" + status };
    console.log(`NguonC HLS probe indeterminate for ${url}: ${error.message}`);
    return { ok: null, definitive: false, reason: status ? "http_" + status : "network_or_timeout" };
  }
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

function nguoncAudioLabel(server, episode) {
  const hint = [server?.server_name, server?.name, episode?.name, episode?.label, episode?.lang, episode?.language]
    .filter(Boolean).join(" ").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase();
  if (/thuyet\\s*minh|long\\s*tieng|longtieng|\\bdub(?:bed)?\\b|\\bdubbing\\b/.test(hint)) return "Thuyết minh";
  if (/viet\\s*sub|vietsub|phu\\s*de|phude|\\bsub(?:title)?\\b/.test(hint)) return "Vietsub";
  return "Chưa rõ ngôn ngữ";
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
      let extracted = null;
      if (!url && embed) {
        extracted = await extractNguonCEmbed(embed, candidate.slug, moviePageUrl);
        if (extracted?.url) {
          url = extracted.url;
          referer = extracted.referer || referer;
        }
      }

      const displayName = movie?.name || candidate?.name || title || candidate.slug;
      if (url && /^https?:\/\//i.test(url)) {
        // Bootstrap URLs are HLS master playlists even when the CDN URL has no .m3u8 suffix.
        // Probe those as well as conventional .m3u8 links before exposing them to Stremio.
        const isHlsUrl = /\.m3u8(?:[?#]|$)/i.test(url) || extracted?.isHlsBootstrap === true;
        if (isHlsUrl) {
          const probe = await probeNguonCHls(url, referer);
          if (probe.definitive && !probe.ok) {
            console.log(`NguonC HLS link rejected for ${candidate.slug}: ${probe.reason}`);
            return [];
          }
          console.log(`NguonC HLS link check for ${candidate.slug}: ${probe.ok === true ? "ok" : "indeterminate"} (${probe.checked || probe.reason || "unknown"})`);
        }
        return [{
          name: displayName,
          title: `NguonC • ${nguoncAudioLabel(server, ep)} • ${server.server_name || "Server"}${ep.name && !/^full$/i.test(String(ep.name).trim()) ? ` • ${ep.name}` : ""}`,
          url,
          behaviorHints: {
            ...(isHlsUrl ? { filename: `${candidate.slug || "nguonc"}.m3u8` } : {}),
            proxyHeaders: { request: {
              "User-Agent": NGUONC_UA,
              "Referer": referer,
              "Origin": new URL(referer).origin
            } }
          }
        }];
      }
      if (embed && /^https?:\/\//i.test(embed)) {
        return [{
          name: displayName,
          title: `NguonC • ${nguoncAudioLabel(server, ep)} • ${server.server_name || "Server"}${ep.name && !/^full$/i.test(String(ep.name).trim()) ? ` • ${ep.name}` : ""} • Mở trình duyệt`,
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

module.exports = {
  resolveNguonCStreams,
  getNguonCDetail,
  buildNguonCStreams,
  syncNguonCCatalogIndex,
  refreshNguonCIndexHead,
  nguoncIndexState,
  nguoncCatalogIndex,
  NGUONC_INDEX_MAX_PAGES
};
