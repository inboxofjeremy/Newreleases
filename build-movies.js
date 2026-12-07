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

function hasActiveDigitalProvider(watchProvidersBlock, region = REGION) {
  const usProviders = watchProvidersBlock?.results?.[region];
  if (!usProviders) return false;

  const channels = [
    ...(usProviders.flatrate || []), // Subscription streaming (Netflix, Max, etc.)
    ...(usProviders.rent || []),     // VOD rental (Apple TV, Prime, etc.)
    ...(usProviders.buy || []),      // Digital purchase (EST)
    ...(usProviders.free || []),     // Free streaming
    ...(usProviders.ads || []),      // Ad-supported streaming (Tubi, Pluto, etc.)
  ];

  return channels.length > 0;
}

async function fetchVerifiedDigitalMovie(id) {
  const movie = await fetchJSON(
    `https://api.themoviedb.org/3/movie/${id}?api_key=${TMDB_KEY}&language=en-US&append_to_response=release_dates,watch/providers`
  );
  if (!movie) return null;

  const digitalDate = extractEarliestDigitalDate(movie.release_dates, REGION);
  if (!digitalDate || !isWithinReleaseWindow(digitalDate)) {
    return null;
  }

  // Already released (<= today): require active US digital/VOD/streaming provider.
  // Upcoming (today + 1 to +7 days): confirmed US digital date is sufficient
  // since JustWatch/providers often populate on release day.
  if (
    digitalDate <= TODAY &&
    !hasActiveDigitalProvider(movie["watch/providers"], REGION)
  ) {
    return null;
  }

  return { digitalDate, movie };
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
      } catch {
        out[idx] = null;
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

  const uniqueIds = [...new Set(discovered.map((m) => m?.id).filter(Boolean))];

  const resolved = await pMap(uniqueIds, async (id) => {
    const data = await fetchVerifiedDigitalMovie(id);
    if (!data) return null;

    const { digitalDate, movie } = data;
    const itemId = movie.imdb_id || `tmdb:${movie.id}`;
    const title = movie.title || movie.original_title || `Movie ${movie.id}`;
    const poster = movie.poster_path
      ? `https://image.tmdb.org/t/p/w500${movie.poster_path}`
      : null;

    return {
      catalogEntry: {
        id: itemId,
        type: "movie",
        name: title,
        description: movie.overview || "",
        poster,
        releaseInfo: digitalDate,
      },
      meta: {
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
      },
    };
  });

  const seenIds = new Set();
  const catalog = [];
  const metasById = new Map();

  for (const entry of resolved) {
    if (!entry) continue;
    const { catalogEntry, meta } = entry;
    if (seenIds.has(catalogEntry.id)) continue;
    seenIds.add(catalogEntry.id);
    catalog.push(catalogEntry);
    metasById.set(catalogEntry.id, meta);
  }

  catalog.sort((a, b) => b.releaseInfo.localeCompare(a.releaseInfo));

  return { catalog, metasById };
}

// ===============================
// BUILD
// ===============================
async function build() {
  console.log(
    `Fetching ${REGION} digital/VOD/streaming releases (${DATE_FROM} to ${DATE_TO}, +${DAYS_AHEAD}d lookahead)…`
  );

  const { catalog, metasById } = await fetchMovies();

  fs.mkdirSync("./catalog/movie", { recursive: true });
  fs.mkdirSync("./meta/movie", { recursive: true });

  fs.writeFileSync(
    "./catalog/movie/new_releases.json",
    JSON.stringify({ metas: catalog }, null, 2)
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

  console.log(`Done. Wrote ${catalog.length} digital releases.`);
}

build();
