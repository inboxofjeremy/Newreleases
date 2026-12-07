import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMDB_KEY = process.env.TMDB_API_KEY;

if (!TMDB_KEY || TMDB_KEY.trim() === "") {
  console.error("\nERROR: TMDB_API_KEY environment variable is not defined or is empty.\n");
  process.exit(1);
}

// ===============================
// CONFIG
// ===============================
const CATALOG_DIR = path.join(__dirname, "catalog", "movie");
const META_DIR = path.join(__dirname, "meta", "movie");

const REGION = "US";
const DAYS_BACK = 180;
const DAYS_AHEAD = 7;
const MAX_PAGES = 100; // TMDB discover max is 500; 100 covers up to 2,000 candidates
const TMDB_CONCURRENCY = 8;
const MIN_VOTE_COUNT = 5;
const DIGITAL_RELEASE_TYPE = 4; // TMDB: 4 = Digital

const auditLogs = [];

// ===============================
// DATE HELPERS (UTC YYYY-MM-DD)
// ===============================
const isValidYmd = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

function offsetDays(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const DATE_FROM = offsetDays(-DAYS_BACK);
const TODAY = offsetDays(0);
const DATE_TO = offsetDays(DAYS_AHEAD);

// ===============================
// FETCH & CONCURRENCY HELPERS
// ===============================
async function fetchJSON(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function isWithinReleaseWindow(dateStr) {
  return isValidYmd(dateStr) && dateStr >= DATE_FROM && dateStr <= DATE_TO;
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  const out = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      out[i] = await workerFn(items[i], i);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  );
  return out;
}

function removeMetaDirIfPresent() {
  if (fs.existsSync(META_DIR)) {
    fs.rmSync(META_DIR, { recursive: true, force: true });
    console.log(`Removed legacy meta directory: ${META_DIR}`);
  }
}

// ===============================
// DIGITAL RELEASE CHECK
// ===============================
function extractEarliestDigitalDate(releaseDatesBlock, region = REGION) {
  const regionEntry = releaseDatesBlock?.results?.find(
    (r) => r.iso_3166_1 === region
  );
  if (!regionEntry?.release_dates?.length) return null;

  const digitalDates = regionEntry.release_dates
    .filter((d) => d.type === DIGITAL_RELEASE_TYPE && d.release_date)
    .map((d) => d.release_date.slice(0, 10))
    .filter(isValidYmd)
    .sort();

  return digitalDates[0] || null;
}

async function evaluateMovie(candidate) {
  const tmdbId = candidate.id;
  const fallbackTitle =
    candidate.title || candidate.original_title || `Movie ${tmdbId}`;

  const movie = await fetchJSON(
    `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${TMDB_KEY}&language=en-US&append_to_response=release_dates`
  );

  if (!movie) {
    return {
      kept: false,
      tmdbId,
      title: fallbackTitle,
      digitalDate: "-",
      reason: "Excluded: TMDB detail fetch failed",
    };
  }

  const title = movie.title || fallbackTitle;
  const itemId = movie.imdb_id || `tmdb:${movie.id}`;
  const digitalDate = extractEarliestDigitalDate(movie.release_dates, REGION);

  if (!digitalDate) {
    return {
      kept: false,
      tmdbId,
      id: itemId,
      title,
      digitalDate: "-",
      reason: `Excluded: No ${REGION} digital release date (type ${DIGITAL_RELEASE_TYPE})`,
    };
  }

  if (!isWithinReleaseWindow(digitalDate)) {
    const boundaryReason =
      digitalDate < DATE_FROM
        ? `Digital date ${digitalDate} older than ${DATE_FROM}`
        : `Digital date ${digitalDate} beyond +${DAYS_AHEAD}d lookahead (${DATE_TO})`;
    return {
      kept: false,
      tmdbId,
      id: itemId,
      title,
      digitalDate,
      reason: `Excluded: ${boundaryReason}`,
    };
  }

  const isUpcoming = digitalDate > TODAY;
  const detail = isUpcoming
    ? `Upcoming ${REGION} digital release (+${DAYS_AHEAD}d window)`
    : `Confirmed ${REGION} digital release`;

  return {
    kept: true,
    tmdbId,
    id: itemId,
    title,
    digitalDate,
    detail,
    movie,
  };
}

// ===============================
// FETCH DIGITAL MOVIES
// ===============================
async function fetchMovies() {
  const startedAt = Date.now();
  const discovered = [];

  console.log(
    `Discovering ${REGION} digital movies from TMDB (${DATE_FROM} to ${TODAY}, +${DAYS_AHEAD}d lookahead -> ${DATE_TO})...`
  );

  let totalPagesAvailable = 1;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const params = new URLSearchParams({
      api_key: TMDB_KEY,
      language: "en-US",
      with_original_language: "en",
      region: REGION,
      with_release_type: String(DIGITAL_RELEASE_TYPE),
      "release_date.gte": DATE_FROM,
      "release_date.lte": DATE_TO,
      "vote_count.gte": String(MIN_VOTE_COUNT),
      without_genres: "27",
      sort_by: "release_date.desc",
      page: String(page),
    });

    const j = await fetchJSON(
      `https://api.themoviedb.org/3/discover/movie?${params.toString()}`
    );
    if (!j?.results?.length) break;

    if (page === 1) {
      totalPagesAvailable = j.total_pages || 1;
      console.log(
        `TMDB discover matched ${j.total_results} raw results across ${totalPagesAvailable} pages (fetching up to ${Math.min(totalPagesAvailable, MAX_PAGES)} pages)...`
      );
      if (totalPagesAvailable > MAX_PAGES) {
        console.warn(
          `WARNING: Results truncated at MAX_PAGES=${MAX_PAGES} (${totalPagesAvailable - MAX_PAGES} pages skipped).`
        );
      }
    }

    discovered.push(...j.results);
    if (page >= totalPagesAvailable) break;
  }

  const uniqueCandidates = [];
  const seenCandidateIds = new Set();
  for (const m of discovered) {
    if (!m?.id) continue;
    if (seenCandidateIds.has(m.id)) {
      auditLogs.push({
        name: m.title || m.original_title || `Movie ${m.id}`,
        status: "DROPPED",
        digitalDate: isValidYmd(m.release_date) ? m.release_date : "-",
        poster: m.poster_path ? "yes" : "no",
        detail: `Excluded: Duplicate TMDB discovery ID (${m.id})`,
      });
      continue;
    }
    seenCandidateIds.add(m.id);
    uniqueCandidates.push(m);
  }

  console.log(
    `Discovered ${uniqueCandidates.length} unique candidate movies in ${((Date.now() - startedAt) / 1000).toFixed(1)}s. Evaluating US digital release dates...`
  );

  let completed = 0;
  let keptCount = 0;
  let droppedCount = 0;

  const evaluations = await mapWithConcurrency(
    uniqueCandidates,
    TMDB_CONCURRENCY,
    async (candidate) => {
      const res = await evaluateMovie(candidate);
      completed++;

      if (!res.kept) {
        droppedCount++;
      } else {
        keptCount++;
      }

      if (completed % 25 === 0 || completed === uniqueCandidates.length) {
        console.log(
          `TMDB evaluation progress: ${completed}/${uniqueCandidates.length} (kept=${keptCount}, dropped=${droppedCount}, elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s)`
        );
      }

      return res;
    }
  );

  const seenCatalogIds = new Set();
  const metas = [];

  for (const res of evaluations) {
    if (!res) continue;

    const poster = res.movie?.poster_path
      ? `https://image.tmdb.org/t/p/w500${res.movie.poster_path}`
      : null;

    if (!res.kept) {
      auditLogs.push({
        name: res.title,
        status: "DROPPED",
        digitalDate: res.digitalDate || "-",
        poster: poster ? "yes" : "no",
        detail: res.reason,
      });
      continue;
    }

    if (seenCatalogIds.has(res.id)) {
      auditLogs.push({
        name: res.title,
        status: "DROPPED",
        digitalDate: res.digitalDate || "-",
        poster: poster ? "yes" : "no",
        detail: `Excluded: Duplicate catalog ID (${res.id})`,
      });
      continue;
    }

    seenCatalogIds.add(res.id);
    const { movie, digitalDate, id: itemId, title } = res;

    metas.push({
      id: itemId,
      imdb_id: movie.imdb_id || undefined,
      tmdb_id: movie.id,
      type: "movie",
      name: title,
      genres: Array.isArray(movie.genres)
        ? movie.genres.map((g) => g?.name).filter(Boolean)
        : [],
      releaseInfo: digitalDate,
      description: movie.overview || "",
      poster,
      background: movie.backdrop_path
        ? `https://image.tmdb.org/t/p/original${movie.backdrop_path}`
        : null,
    });

    auditLogs.push({
      name: title,
      status: "KEPT",
      digitalDate,
      poster: poster ? "yes" : "no",
      detail: res.detail,
    });
  }

  metas.sort((a, b) => b.releaseInfo.localeCompare(a.releaseInfo));

  return { metas, startedAt };
}

// ===============================
// BUILD
// ===============================
async function build() {
  const startedAt = Date.now();
  removeMetaDirIfPresent();

  const { metas, startedAt: fetchStartedAt } = await fetchMovies();

  fs.mkdirSync(CATALOG_DIR, { recursive: true });
  const outFile = path.join(CATALOG_DIR, "new_releases.json");
  fs.writeFileSync(outFile, JSON.stringify({ metas }, null, 2));

  const keptTotal = auditLogs.filter((r) => r.status === "KEPT").length;
  const droppedTotal = auditLogs.filter((r) => r.status === "DROPPED").length;
  const elapsedSec = ((Date.now() - (fetchStartedAt || startedAt)) / 1000).toFixed(1);

  console.log("\n=================================================================================");
  console.log("            DIGITAL MOVIE CATALOG BUILD SUMMARY                                  ");
  console.log("=================================================================================");
  console.table(auditLogs);
  console.log("=================================================================================\n");
  console.log(
    `Wrote ${metas.length} movies to ${outFile} (kept=${keptTotal}, dropped=${droppedTotal}) in ${elapsedSec}s.`
  );
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
