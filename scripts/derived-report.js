#!/usr/bin/env node
// Shows how every show in your watch history is classified for the Currently Watching and
// Completed rows, and why - so you can sanity-check the rules against your own library.
//   PMDB_KEY=pm-... TMDB_KEY=... node scripts/derived-report.js
// Keys are read from the environment only and never printed.

const derived = require('../src/derived');

(async () => {
  const pmdbKey = process.env.PMDB_KEY; const tmdbKey = process.env.TMDB_KEY;
  if (!pmdbKey || !tmdbKey) { console.error('Set PMDB_KEY and TMDB_KEY first (see the header of this file).'); process.exit(2); }
  const { shows, movies, complete } = await derived.explain(pmdbKey, tmdbKey);
  const pad = (s, n) => String(s == null ? '' : s).padEnd(n).slice(0, n);
  console.log(`${pad('SHOW', 36)} ${pad('WATCHED', 8)} ${pad('AIRED', 6)} ${pad('TMDB STATUS', 18)} ROW`);
  const label = { completed: 'Completed', watching: 'Currently Watching', dropped: '(dropped - hidden)' };
  for (const r of shows) console.log(`${pad(r.name || `#${r.tmdb_id}`, 36)} ${pad(r.watched_episodes, 8)} ${pad(r.aired ?? '?', 6)} ${pad(r.status, 18)} ${label[r.class]}`);
  const n = (c) => shows.filter((r) => r.class === c).length;
  console.log(`\n${shows.length} shows: ${n('watching')} currently watching, ${n('completed')} completed, ${n('dropped')} dropped (hidden).`);
  console.log(`${movies.length} movies in your history (all appear under Completed).`);
  if (!complete) console.log('Some TMDB lookups were still running, so a few shows may be shown as "Currently Watching" for now - run it again in a minute.');
})().catch((e) => { console.error('Failed:', String(e.message).replace(process.env.PMDB_KEY || '', '***').replace(process.env.TMDB_KEY || '', '***')); process.exit(1); });
