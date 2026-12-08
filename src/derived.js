// Built-in rows derived from PublicMetaDB's watch history, so nobody has to keep
// "currently watching" / "completed" lists by hand.
//
//   Currently Watching  (series)         shows you've started, haven't dropped, and haven't finished
//   Completed           (movies+series)  movies you've watched, and shows that have ENDED where you've
//                                        watched every episode that has aired
//
// A show moves to Completed only when BOTH are true: TMDB says it has ended (status Ended or
// Canceled) AND watched_episodes >= the number of aired episodes. An ongoing show you're fully
// caught up on therefore stays in Currently Watching until it ends. Specials (season 0) are not
// counted. If TMDB can't say (lookup failed / not found), the show stays in Currently Watching.
//
// Data (all from the documented API):
//   GET /api/external/watched/shows   one row per show: { tmdb_id, watched_episodes, last_watched_at }
//   GET /api/external/dropped         shows you dropped (excluded from Currently Watching)
//   GET /api/external/watched         full history, only read for movies (Completed row)
//   TMDB /tv/{id}                     status + episode counts, cached 12h
//
// Results are cached 10 minutes (20 seconds if some TMDB lookups were still outstanding, so the
// next request picks up the finished lookups). Failures are never cached.

const crypto = require('crypto');

const PMDB_API = 'https://publicmetadb.com/api/external';
const TMDB_TV = 'https://api.themoviedb.org/3/tv';
const PER_PAGE = 100;
const MAX_PAGES = 60;          // history is paged 100 at a time: 6,000 plays
const PAGE_CONCURRENCY = 3;
const INFO_CONCURRENCY = 6;
const RESULT_TTL_MS = 10 * 60 * 1000;
const INFO_TTL_MS = 12 * 60 * 60 * 1000;

const settings = { infoDeadlineMs: 6000, retryDelayMs: 300, partialTtlMs: 20 * 1000 };
const infoCache = new Map();   // tmdbId -> { info, expires }   (info may be null = not found)
const infoInflight = new Map();
const baseCache = new Map();   // pmdb key digest -> { promise, expires }
const movieCache = new Map();
const resultCache = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const digest = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);

function httpError(status, nonRetryable) {
  const e = new Error(`HTTP ${status}`); // deliberately no URL: TMDB urls carry the api key
  e.status = status; e.nonRetryable = !!nonRetryable;
  return e;
}

// Retries network errors, timeouts, 429 and 5xx (3 tries). Other 4xx fail at once.
async function fetchJson(url, headers) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(settings.retryDelayMs * 3 ** (attempt - 1));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.status === 429 || res.status >= 500) { lastErr = httpError(res.status); continue; }
      if (!res.ok) throw httpError(res.status, true);
      return await res.json();
    } catch (e) {
      if (e.nonRetryable) throw e;
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// Reads every page of a paginated PMDB endpoint (page 1 first, order preserved).
async function pmdbPaged(pmdbKey, path, query = '') {
  const headers = { Authorization: `Bearer ${pmdbKey}` };
  const get = (page) => fetchJson(`${PMDB_API}${path}?${query}${query ? '&' : ''}page=${page}&perPage=${PER_PAGE}`, headers);
  const first = await get(1);
  const total = first.total ?? (first.items || []).length;
  let totalPages = first.totalPages || Math.ceil(total / PER_PAGE) || 1;
  if (totalPages > MAX_PAGES) {
    console.warn(`[derived] ${path}: ${totalPages} pages, reading only the first ${MAX_PAGES}`);
    totalPages = MAX_PAGES;
  }
  const rest = [];
  for (let p = 2; p <= totalPages; p++) rest.push(p);
  const fetched = new Array(rest.length);
  let next = 0;
  async function worker() {
    while (next < rest.length) { const i = next++; fetched[i] = (await get(rest[i])).items || []; }
  }
  await Promise.all(Array.from({ length: Math.min(PAGE_CONCURRENCY, rest.length) }, worker));
  return [...(first.items || []), ...fetched.flat()];
}

// ---- TMDB: has the show ended, and how many episodes have aired? --------------------------
function summarizeShow(d) {
  const seasons = (d.seasons || []).filter((s) => s.season_number > 0).sort((a, b) => a.season_number - b.season_number);
  const ended = d.status === 'Ended' || d.status === 'Canceled';
  const last = d.last_episode_to_air;
  let aired = 0;
  if (last && last.season_number > 0) {
    for (const s of seasons) {
      if (s.season_number < last.season_number) aired += s.episode_count || 0;
      else if (s.season_number === last.season_number) aired += last.episode_number || 0;
    }
  } else if (ended) {
    aired = seasons.reduce((n, s) => n + (s.episode_count || 0), 0);
  }
  return { name: d.name || '', status: d.status || '', ended, aired };
}

function getInfo(tmdbId, tmdbKey) {
  const hit = infoCache.get(tmdbId);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.info);
  if (infoInflight.has(tmdbId)) return infoInflight.get(tmdbId);
  const p = (async () => {
    try {
      const d = await fetchJson(`${TMDB_TV}/${tmdbId}?api_key=${encodeURIComponent(tmdbKey)}`, {});
      const info = summarizeShow(d);
      infoCache.set(tmdbId, { info, expires: Date.now() + INFO_TTL_MS });
      return info;
    } catch (e) {
      if (e.status === 404) { infoCache.set(tmdbId, { info: null, expires: Date.now() + INFO_TTL_MS }); return null; }
      throw e;
    } finally {
      infoInflight.delete(tmdbId);
    }
  })();
  infoInflight.set(tmdbId, p);
  return p;
}

// Looks up every show with limited concurrency, but only waits `deadlineMs`; lookups that are
// still running carry on in the background and fill the cache for the next request.
async function resolveInfos(ids, tmdbKey, deadlineMs) {
  const out = new Map();
  const queue = [...ids];
  let finished = false;
  const work = (async () => {
    async function worker() {
      while (queue.length) {
        const id = queue.shift();
        try { out.set(id, await getInfo(id, tmdbKey)); } catch (e) { /* left unresolved */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(INFO_CONCURRENCY, queue.length) }, worker));
    finished = true;
  })();
  let timer;
  await Promise.race([work, new Promise((r) => { timer = setTimeout(r, deadlineMs); })]);
  clearTimeout(timer);
  const snapshot = new Map(out);
  return { infos: snapshot, complete: finished && snapshot.size === ids.length };
}

// ---- classification -------------------------------------------------------------------
function classify(showRows, infos, droppedIds) {
  const watching = []; const completed = []; const rows = [];
  for (const s of showRows) {
    const info = infos.get(s.tmdb_id) || null;
    const watched = s.watched_episodes || 0;
    let cls;
    if (info && info.ended && info.aired > 0 && watched >= info.aired) cls = 'completed';
    else if (droppedIds.has(s.tmdb_id)) cls = 'dropped';
    else cls = 'watching';
    const row = { tmdb_id: s.tmdb_id, media_type: 'tv', last_watched_at: s.last_watched_at || '', watched_episodes: watched };
    (cls === 'completed' ? completed : cls === 'watching' ? watching : []).push(row);
    rows.push({ ...row, name: info ? info.name : '', status: info ? info.status : '(unknown)', aired: info ? info.aired : null, class: cls });
  }
  const byRecent = (a, b) => (a.last_watched_at < b.last_watched_at ? 1 : a.last_watched_at > b.last_watched_at ? -1 : 0);
  watching.sort(byRecent); completed.sort(byRecent);
  return { watching, completed, rows };
}

// ---- data assembly ----------------------------------------------------------------------
function cached(map, key, ttlOf, make) {
  const hit = map.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const entry = { promise: null, expires: Date.now() + settings.partialTtlMs };
  entry.promise = make().then((v) => { entry.expires = Date.now() + ttlOf(v); return v; }, (e) => { map.delete(key); throw e; });
  map.set(key, entry);
  return entry.promise;
}

function base(pmdbKey, tmdbKey) {
  return cached(baseCache, digest(pmdbKey), (v) => (v.complete ? RESULT_TTL_MS : settings.partialTtlMs), async () => {
    const [shows, dropped] = await Promise.all([
      pmdbPaged(pmdbKey, '/watched/shows'),
      pmdbPaged(pmdbKey, '/dropped').catch((e) => { console.warn(`[derived] could not read dropped shows (${e.message}); continuing without them`); return []; })
    ]);
    const droppedIds = new Set(dropped.filter((d) => d.media_type === 'tv' || d.media_type == null).map((d) => d.tmdb_id));
    const showRows = shows.filter((s) => s.tmdb_id != null && (s.watched_episodes || 0) > 0);
    const { infos, complete } = await resolveInfos(showRows.map((s) => s.tmdb_id), tmdbKey, settings.infoDeadlineMs);
    return { ...classify(showRows, infos, droppedIds), complete };
  });
}

// The history endpoint has no documented movie filter, so ask for one and fall back if the API
// rejects it; either way the result is filtered to movies here.
function movies(pmdbKey) {
  return cached(movieCache, digest(pmdbKey), () => RESULT_TTL_MS, async () => {
    let items;
    try { items = await pmdbPaged(pmdbKey, '/watched', 'media_type=movie'); }
    catch (e) { if (e.status === 400 || e.status === 422) items = await pmdbPaged(pmdbKey, '/watched'); else throw e; }
    const latest = new Map();
    for (const it of items) {
      if (it.media_type !== 'movie' || it.tmdb_id == null) continue;
      const at = it.watched_at || '';
      if (!latest.has(it.tmdb_id) || at > latest.get(it.tmdb_id)) latest.set(it.tmdb_id, at);
    }
    return [...latest].map(([tmdb_id, last_watched_at]) => ({ tmdb_id, media_type: 'movie', last_watched_at }));
  });
}

async function getItems(pmdbKey, kind, tmdbKey) {
  if (!tmdbKey) throw new Error('a TMDB key is needed to build this row');
  const key = `${digest(pmdbKey)}|${kind}`;
  const hit = resultCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const entry = { promise: null, expires: Date.now() + settings.partialTtlMs };
  entry.promise = (async () => {
    const b = await base(pmdbKey, tmdbKey);
    let items;
    if (kind === 'currently-watching') items = b.watching;
    else {
      const m = await movies(pmdbKey);
      items = [...b.completed, ...m].sort((x, y) => (x.last_watched_at < y.last_watched_at ? 1 : x.last_watched_at > y.last_watched_at ? -1 : 0));
    }
    entry.expires = Date.now() + (b.complete ? RESULT_TTL_MS : settings.partialTtlMs);
    return { items, total: items.length };
  })().catch((e) => { resultCache.delete(key); throw e; });
  resultCache.set(key, entry);
  return entry.promise;
}

// For scripts/derived-report.js: every show with its verdict and why.
async function explain(pmdbKey, tmdbKey) {
  const b = await base(pmdbKey, tmdbKey);
  const m = await movies(pmdbKey);
  return { shows: b.rows, movies: m, complete: b.complete };
}

module.exports = {
  getItems, explain,
  _internal: {
    summarizeShow, classify, settings,
    reset() { [infoCache, infoInflight, baseCache, movieCache, resultCache].forEach((x) => x.clear()); }
  }
};
