const fs = require("node:fs");
const path = require("node:path");
const ADDON_BASE = (process.env.ADDON_BASE || "https://kkphim-stremio-addon-ymoc.onrender.com").replace(/\/+$/, "");
const SOURCE_BASE = (process.env.SOURCE_BASE || "https://phimapi.com").replace(/\/+$/, "");
const LIMIT = Math.max(1, Math.min(12, Number(process.env.AUDIT_LIMIT || 6)));
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 18000);
const now = new Date();

class HttpFailure extends Error {
  constructor(url, status, message) { super(message); this.url = url; this.status = status; }
}

async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "KKPhim-Catalog-Audit/1.0" },
      signal: controller.signal
    });
    const body = await response.text();
    if (!response.ok) throw new HttpFailure(url, response.status, body.slice(0, 240));
    try { return JSON.parse(body); }
    catch { throw new Error("Invalid JSON response from " + url); }
  } catch (error) {
    if (error.name === "AbortError") {
      const timeout = new Error("TIMEOUT after " + REQUEST_TIMEOUT_MS + "ms: " + url);
      timeout.code = "ETIMEDOUT";
      throw timeout;
    }
    throw error;
  } finally { clearTimeout(timer); }
}

function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function firstNumber(...values) {
  for (const value of values) { const n = Number(value); if (Number.isFinite(n) && n > 0) return n; }
  return null;
}
function getItems(payload) {
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.data?.items)) return payload.data.items;
  if (Array.isArray(payload?.data?.data?.items)) return payload.data.data.items;
  return [];
}
function idsOf(movie) {
  const tmdb = movie?.tmdb && typeof movie.tmdb === "object" ? movie.tmdb : {};
  const imdb = movie?.imdb && typeof movie.imdb === "object" ? movie.imdb : {};
  const imdbValue = typeof movie?.imdb === "string" ? movie.imdb : null;
  return {
    imdb: movie?.imdb_id || imdbValue || movie?.imdbId || tmdb?.imdb_id || imdb?.id || imdb?.imdb_id || null,
    tmdb: tmdb?.id || movie?.tmdb_id || movie?.tmdbId || null
  };
}
function classifyError(error) {
  if (error instanceof HttpFailure) {
    if (error.status === 404) return "HTTP_404";
    if (error.status === 429) return "HTTP_429";
    return "HTTP_" + error.status;
  }
  if (error.code === "ETIMEDOUT" || /timeout|timed out/i.test(error.message)) return "TIMEOUT";
  return "REQUEST_ERROR";
}

async function auditOne(type, item, catalogIds) {
  const slug = item?.slug;
  const row = {
    type, slug: slug || null, sourceName: item?.name || null,
    sourceOriginalName: item?.origin_name || null,
    sourceYear: firstNumber(item?.year, item?.release_year),
    catalogFound: false, addonName: null, addonYear: null, addonType: null,
    imdbId: null, tmdbId: null, titleMatch: null, yearMatch: null, typeMatch: null,
    streamCount: null, streamStatus: "NOT_TESTED", errors: []
  };
  if (!slug) {
    row.errors.push({ phase: "catalog_item", kind: "MISSING_SLUG", message: "Source catalog item has no slug" });
    return row;
  }
  const internalId = "kkphim:" + slug;
  row.catalogFound = catalogIds.has(internalId);

  let sourceDetail;
  try { sourceDetail = await getJson(SOURCE_BASE + "/phim/" + encodeURIComponent(slug)); }
  catch (error) {
    row.errors.push({ phase: "source_detail", kind: classifyError(error), status: error.status || null, message: error.message });
  }
  const movie = sourceDetail?.movie || {};
  row.sourceName = movie.name || row.sourceName;
  row.sourceOriginalName = movie.origin_name || row.sourceOriginalName;
  row.sourceYear = firstNumber(movie.year, movie.release_year, row.sourceYear);
  const ids = idsOf(movie);
  row.imdbId = ids.imdb;
  row.tmdbId = ids.tmdb;

  try {
    const payload = await getJson(ADDON_BASE + "/meta/" + type + "/" + encodeURIComponent(internalId) + ".json");
    const meta = payload?.meta || null;
    if (!meta) row.errors.push({ phase: "addon_meta", kind: "META_NOT_FOUND", message: "Addon returned meta:null" });
    else {
      row.addonName = meta.name || null;
      row.addonYear = firstNumber(meta.year, String(meta.releaseInfo || "").match(/\d{4}/)?.[0]);
      row.addonType = meta.type || null;
      const names = [row.sourceName, row.sourceOriginalName].filter(Boolean).map(normalize);
      row.titleMatch = names.includes(normalize(meta.name));
      row.yearMatch = !row.sourceYear || !row.addonYear || Math.abs(row.sourceYear - row.addonYear) <= 1;
      row.typeMatch = row.addonType === type;
    }
  } catch (error) {
    row.errors.push({ phase: "addon_meta", kind: classifyError(error), status: error.status || null, message: error.message });
  }

  const streamId = type === "series" ? internalId + ":0" : internalId;
  try {
    const payload = await getJson(ADDON_BASE + "/stream/" + type + "/" + encodeURIComponent(streamId) + ".json");
    row.streamCount = Array.isArray(payload?.streams) ? payload.streams.length : 0;
    row.streamStatus = row.streamCount > 0 ? "OK" : "NO_STREAM";
  } catch (error) {
    row.streamStatus = classifyError(error);
    row.errors.push({ phase: "addon_stream", kind: classifyError(error), status: error.status || null, message: error.message });
  }
  return row;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function mdTable(rows) {
  const header = "| Loại | Tên nguồn | Năm | IMDb / TMDB | Catalog | Đối chiếu | Stream |";
  const divider = "|---|---|---:|---|---|---|---|";
  const body = rows.map(row => {
    const ids = [row.imdbId, row.tmdbId ? "TMDB " + row.tmdbId : null].filter(Boolean).join(" / ") || "—";
    const checks = [
      row.titleMatch === null ? "tên ?" : row.titleMatch ? "tên ✓" : "tên ✗",
      row.yearMatch === null ? "năm ?" : row.yearMatch ? "năm ✓" : "năm ✗",
      row.typeMatch === null ? "loại ?" : row.typeMatch ? "loại ✓" : "loại ✗"
    ].join(", ");
    return "| " + row.type + " | " + (row.sourceName || row.slug || "—").replace(/\|/g, "\\|") +
      " | " + (row.sourceYear || "—") + " | " + ids + " | " + (row.catalogFound ? "Có" : "Không") +
      " | " + checks + " | " + row.streamStatus +
      (row.streamCount === null ? "" : " (" + row.streamCount + ")") + " |";
  });
  return [header, divider, ...body].join("\n");
}

async function main() {
  const report = {
    generatedAt: now.toISOString(), addonBase: ADDON_BASE, sourceBase: SOURCE_BASE,
    limitPerType: LIMIT,
    note: "Latest first-page items as returned by PhimAPI; source API does not expose a verified per-item addedAt timestamp in this audit.",
    catalogs: {}, rows: [], errors: []
  };

  for (const type of ["movie", "series"]) {
    const sourcePath = type === "movie" ? "/danh-sach/phim-le?page=1" : "/danh-sach/phim-bo?page=1";
    const catalogId = type === "movie" ? "kkphim-movie" : "kkphim-series";
    try {
      const pair = await Promise.all([
        getJson(SOURCE_BASE + sourcePath),
        getJson(ADDON_BASE + "/catalog/" + type + "/" + catalogId + ".json")
      ]);
      const sourceItems = getItems(pair[0]).slice(0, LIMIT);
      const metas = Array.isArray(pair[1]?.metas) ? pair[1].metas : [];
      const catalogIds = new Set(metas.map(meta => meta?.id).filter(Boolean));
      report.catalogs[type] = {
        sourceItemsReturned: getItems(pair[0]).length,
        sourceItemsAudited: sourceItems.length,
        addonCatalogItemsReturned: metas.length,
        sourceStatus: "OK", addonCatalogStatus: "OK"
      };
      report.rows.push(...await mapLimit(sourceItems, 2, item => auditOne(type, item, catalogIds)));
    } catch (error) {
      report.catalogs[type] = { sourceStatus: "ERROR", error: error.message, errorKind: classifyError(error) };
      report.errors.push({ phase: "catalog_" + type, kind: classifyError(error), status: error.status || null, message: error.message });
    }
  }

  const counts = {
    audited: report.rows.length,
    catalogMissing: report.rows.filter(row => !row.catalogFound).length,
    titleMismatch: report.rows.filter(row => row.titleMatch === false).length,
    yearMismatch: report.rows.filter(row => row.yearMatch === false).length,
    typeMismatch: report.rows.filter(row => row.typeMatch === false).length,
    streamOk: report.rows.filter(row => row.streamStatus === "OK").length,
    noStream: report.rows.filter(row => row.streamStatus === "NO_STREAM").length,
    http404: report.rows.filter(row => row.errors.some(error => error.kind === "HTTP_404")).length,
    http429: report.rows.filter(row => row.errors.some(error => error.kind === "HTTP_429")).length,
    timeout: report.rows.filter(row => row.errors.some(error => error.kind === "TIMEOUT")).length
  };
  report.summary = counts;

  const md = [
    "# KKPhim catalog audit", "",
    "- Generated: " + report.generatedAt,
    "- Addon: " + ADDON_BASE,
    "- Source: " + SOURCE_BASE,
    "- Limit: " + LIMIT + " newest items per type from the first source page",
    "- Note: " + report.note, "",
    "## Summary", "", JSON.stringify(counts, null, 2), "",
    "## Movie catalog", "", JSON.stringify(report.catalogs.movie || {}, null, 2), "",
    "## Series catalog", "", JSON.stringify(report.catalogs.series || {}, null, 2), "",
    "## Per-title results", "", mdTable(report.rows), "",
    "## Errors", "",
    report.errors.length || report.rows.some(row => row.errors.length)
      ? [...report.errors, ...report.rows.flatMap(row => row.errors.map(error => Object.assign({ slug: row.slug, title: row.sourceName }, error)))].map(error => "- " + JSON.stringify(error)).join("\n")
      : "No request errors recorded.", ""
  ].join("\n");

  const outputDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "catalog-audit.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outputDir, "catalog-audit.md"), md);
  console.log(md);
  if (!report.catalogs.movie?.sourceStatus || !report.catalogs.series?.sourceStatus) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
