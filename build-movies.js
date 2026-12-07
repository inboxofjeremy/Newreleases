import fs from "fs";

// ===============================
// CONFIG
// ===============================
const TMDB_KEY = process.env.TMDB_API_KEY;
if (!TMDB_KEY) {
  throw new Error("Missing TMDB_API_KEY environment variable.");
}

const REGION = "US";
const DAYS_BACK = 180;
const DAYS_AHEAD = 7;
const MAX_PAGES = 20;
const TMDB_CONCURRENCY = 8;
const MIN_VOTE_COUNT = 5;
const DIGITAL_RELEASE_TYPE = 4; // TMDB: 4 = Digital

// ===============================
// DATE HELPERS (UTC YYYY-MM-DD)
// ===============================
function offsetDays(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const DATE_FROM = offsetDays(-DAYS_BACK);
const TODAY = offsetDays(0);
const DATE_TO = offsetDays(DAYS_AHEAD);

// ===============================
// FETCH HELPERS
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  return dateStr >= DATE_FROM && dateStr <= DATE_TO;
}

// ===============================
// DIGITAL + WATCH PROVIDER CHECK
// ===============================
function extractEarliestDigitalDate(releaseDatesBlock, region = REGION) {
  const regionEntry = releaseDatesBlock?.results?.find(
    (r) => r.iso_3166_1 === region
  );
  if (!regionEntry?.release_dates?.length) return null;

  const digitalDates = regionEntry.release_dates
    .filter((d) => d.type === DIGITAL_RELEASE_TYPE && d.release_date)
    .map((d) => d.release_date.slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();

  return digitalDates[0] || null;
}

function getActiveDigitalProviders(watchProvidersBlock, region = REGION) {
  const usProviders = watchProvidersBlock?.results?.[region];
  if (!usProviders) return [];

  const buckets = [
    ["flatrate", usProviders.flatrate || []],
    ["rent", usProviders.rent || []],
    ["buy", usProviders.buy || []],
    ["free", usProviders.free || []],
    ["ads", usProviders.ads || []],
  ];

  const found = [];
  for (const [type, list] of buckets) {
    for (const p of list) {
      found.push(`${p.provider_name} (${type})`);
    }
  }
  return found;
}

async function evaluateMovie(candidate) {
  const id = candidate.id;
  const fallbackTitle =
    candidate.title || candidate.original_title || `Movie ${id}`;

  const movie = await fetchJSON(
    `https://api.themoviedb.org/3/movie/${id}?api_key=${TMDB_KEY}&language=en-US&append_to_response=release_dates,watch/providers`
  );

  if (!movie) {
    return {
      kept: false,
      tmdbId: id,
      title: fallbackTitle,
      reason: "TMDB detail fetch failed",
    };
  }

  const title = movie.title || fallbackTitle;
  const itemId = movie.imdb_id || `tmdb:${movie.id}`;
  const digitalDate = extractEarliestDigitalDate(movie.release_dates, REGION);

  if (!digitalDate) {
    return {
      kept: false,
      tmdbId: id,
      id: itemId,
      title,
      reason: `No ${REGION} digital release date (type ${DIGITAL_RELEASE_TYPE})`,
    };
  }

  if (!isWithinReleaseWindow(digitalDate)) {
    return {
      kept: false,
      tmdbId: id,
      id: itemId,
      title,
      digitalDate,
      reason:
        digitalDate < DATE_FROM
          ? `Digital date ${digitalDate} older than ${DATE_FROM}`
          : `Digital date ${digitalDate} beyond ${DAYS_AHEAD}-day lookahead (${DATE_TO})`,
    };
  }

  const providers = getActiveDigitalProviders(movie["watch/providers"], REGION);
  const isUpcoming = digitalDate > TODAY;

  if (!isUpcoming && providers.length === 0) {
    return {
      kept: false,
      tmdbId: id,
      id: itemId,
      title,
      digitalDate,
      reason: `Released (${digitalDate}), but no active ${REGION} digital/VOD/streaming providers listed`,
    };
  }

  const reason = isUpcoming
    ? `Upcoming ${REGION} digital release within ${DAYS_AHEAD}-day lookahead (${digitalDate})`
    : `Verified ${REGION} digital release (${digitalDate}) on ${providers.slice(0, 3).join(", ")}${providers.length > 3 ? ` +${providers.length - 3} more` : ""}`;

  return {
    kept: true,
    tmdbId: id,
    id: itemId,
    title,
    digitalDate,
    providers,
    reason,
    movie,
  };
}

// ===============================
// CONCURRENCY
// ===============================
async function pMap(list, fn, concurrency = TMDB_CONCURRENCY) {
  const out = new Array(list.length);
  let i = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= list.length) break;
      try {
        out[idx] = await fn(list[idx], idx);
      } catch (err) {
        out[idx] = {
          kept: false,
          tmdbId: list[idx]?.id ?? null,
          title: list[idx]?.title || "Unknown",
          reason: `Unexpected error: ${err?.message || "unknown"}`,
        };
      }
    }
  });

  await Promise.all(workers);
  return out;
}

// ===============================
// FETCH DIGITAL / VOD / STREAMING MOVIES
// ===============================
async function fetchMovies() {
  const discovered = [];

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

    discovered.push(...j.results);
    if (page >= j.total_pages) break;
  }

  // Deduplicate candidates while keeping metadata for logging
  const candidateMap = new Map();
  let discoveryDuplicates = 0;
  for (const m of discovered) {
    if (!m?.id) continue;
    if (candidateMap.has(m.id)) {
      discoveryDuplicates++;
      continue;
    }
    candidateMap.set(m.id, m);
  }

  const evaluations = await pMap([...candidateMap.values()], evaluateMovie);

  const seenIds = new Set();
  const catalog = [];
  const metasById = new Map();
  const keptLog = [];
  const droppedLog = [];

  for (const res of evaluations) {
    if (!res) continue;

    if (!res.kept) {
      droppedLog.push({
        tmdbId: res.tmdbId,
        id: res.id || null,
        title: res.title,
        digitalDate: res.digitalDate || null,
        reason: res.reason,
      });
      continue;
    }

    if (seenIds.has(res.id)) {
      droppedLog.push({
        tmdbId: res.tmdbId,
        id: res.id,
        title: res.title,
        digitalDate: res.digitalDate,
        reason: `Duplicate catalog ID (${res.id})`,
      });
      continue;
    }

    seenIds.add(res.id);
    const { movie, digitalDate, id: itemId, title } = res;
    const poster = movie.poster_path
      ? `https://image.tmdb.org/t/p/w500${movie.poster_path}`
      : null;

    catalog.push({
      id: itemId,
      type: "movie",
      name: title,
      description: movie.overview || "",
      poster,
      releaseInfo: digitalDate,
    });

    metasById.set(itemId, {
      meta: {
        id: itemId,
        type: "movie",
        name: title,
        description: movie.overview || "",
        poster,
        background: movie.backdrop_path
          ? `https://image.tmdb.org/t/p/original${movie.backdrop_path}`
          : null,
        released: digitalDate,
        imdb_id: movie.imdb_id || null,
        imdb: movie.imdb_id || null,
      },
    });

    keptLog.push({
      tmdbId: res.tmdbId,
      id: itemId,
      title,
      digitalDate,
      providers: res.providers,
      reason: res.reason,
    });
  }

  catalog.sort((a, b) => b.releaseInfo.localeCompare(a.releaseInfo));
  keptLog.sort((a, b) => b.digitalDate.localeCompare(a.digitalDate));

  // Tally drop reasons for quick summary
  const dropSummary = {};
  for (const item of droppedLog) {
    const bucket = item.reason.split(" (")[0].replace(/\d{4}-\d{2}-\d{2}/g, "<date>");
    dropSummary[bucket] = (dropSummary[bucket] || 0) + 1;
  }

  const auditLog = {
    generatedAt: new Date().toISOString(),
    window: {
      region: REGION,
      dateFrom: DATE_FROM,
      today: TODAY,
      dateTo: DATE_TO,
      daysAhead: DAYS_AHEAD,
    },
    counts: {
      discoveredRaw: discovered.length,
      discoveryDuplicatesSkipped: discoveryDuplicates,
      evaluated: candidateMap.size,
      kept: keptLog.length,
      dropped: droppedLog.length,
    },
    dropSummary,
    kept: keptLog,
    dropped: droppedLog,
  };

  return { catalog, metasById, auditLog };
}

// ===============================
// BUILD
// ===============================
async function build() {
  console.log(
    `Fetching ${REGION} digital/VOD/streaming releases (${DATE_FROM} to ${DATE_TO}, +${DAYS_AHEAD}d lookahead)…`
  );

  const { catalog, metasById, auditLog } = await fetchMovies();

  fs.mkdirSync("./catalog/movie", { recursive: true });
  fs.mkdirSync("./meta/movie", { recursive: true });

  fs.writeFileSync(
    "./catalog/movie/new_releases.json",
    JSON.stringify({ metas: catalog }, null, 2)
  );

  fs.writeFileSync(
    "./catalog/movie/build_log.json",
    JSON.stringify(auditLog, null, 2)
  );

  await pMap(catalog, async (item) => {
    const meta = metasById.get(item.id);
    if (!meta) return;

    const safeFilename = item.id.includes(":")
      ? item.id.replace(":", "_")
      : item.id;

    fs.writeFileSync(
      `./meta/movie/${safeFilename}.json`,
      JSON.stringify(meta, null, 2)
    );
  });

  console.log(`\n=== BUILD SUMMARY ===`);
  console.log(`Kept:    ${auditLog.counts.kept}`);
  console.log(`Dropped: ${auditLog.counts.dropped}`);
  console.log(`Drop breakdown:`, auditLog.dropSummary);
  console.log(`\nFull audit log written to ./catalog/movie/build_log.json`);
}

build();
