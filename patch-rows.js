#!/usr/bin/env node
// Adds (1) "load more" paging (Stremio's skip) and (2) the Currently Watching / Completed rows.
//  - src/addon.js:       catalogs declare `skip`; getCatalog takes an offset; derived rows get static manifest types
//  - server.js:          a catalog route that reads skip=<n>; the preview passes the TMDB key
//  - public/configure.html: the two new rows appear on the Lists / Configuration tabs (unticked)
//  - README.md / DEVELOPMENT.md: documented (best effort; never blocks)
// New files come from the zip: src/derived.js, src/lists.js (replaced), scripts/derived-report.js.
// Run from the project root:  node patch-rows.js
// Code edits are all-or-nothing and syntax-checked. Safe to re-run. Review with: git diff

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const L = (...lines) => lines.join('\n');

const CATALOG_ROUTE = "app.get('/:config/catalog/:type/:id.json', requireConfig, async (req, res) => {";

const patches = [
  {
    file: 'src/addon.js',
    forbid: ['.slice(0, MAX_CATALOG_ITEMS)'],   // paging must replace the fixed first-80 cut
    edits: [
      { name: 'derived rows get fixed manifest types (their data is never fetched just to build a manifest)',
        find: 'if (!source) return { catalogConfig: c, types: [] };',
        replace: L('if (!source) return { catalogConfig: c, types: [] };',
          '      // Derived rows are built from watch history; never do that work just to build a manifest.',
          "      if (source.kind === 'currently-watching') return { catalogConfig: c, types: ['series'] };",
          "      if (source.kind === 'completed') return { catalogConfig: c, types: ['movie', 'series'] };") },
      { name: 'catalogs declare skip (load more)',
        find: 'name: catalogDisplayName(c.name, type)',
        replace: L('name: catalogDisplayName(c.name, type),', "        extra: [{ name: 'skip' }]") },
      { name: 'getCatalog takes an offset',
        find: 'async function getCatalog(config, requestedId) {',
        replace: L('async function getCatalog(config, requestedId, opts = {}) {', '  const skip = Math.max(0, Number(opts.skip) || 0);') },
      { name: 'pass the TMDB key to the source reader (derived rows need it)',
        find: 'const { items: allItems } = await lists.getRawItems(config.pmdbKey, source);',
        replace: 'const { items: allItems } = await lists.getRawItems(config.pmdbKey, source, { tmdbKey: config.tmdbKey });' },
      { name: 'page through the items instead of always taking the first 80',
        find: '.slice(0, MAX_CATALOG_ITEMS);',
        replace: '.slice(skip, skip + MAX_CATALOG_ITEMS);' }
    ]
  },
  {
    file: 'server.js',
    edits: [
      { name: 'the configure-page preview passes the TMDB key',
        find: 'const { items: rawItems, total } = await lists.getRawItems(pmdbKey, source);',
        replace: 'const { items: rawItems, total } = await lists.getRawItems(pmdbKey, source, { tmdbKey });' },
      { name: 'catalog route that reads skip=<n>',
        find: CATALOG_ROUTE,
        replace: L(
          "// Stremio asks for the next page of a catalog as .../skip=<n>.json (any other extra is ignored).",
          "app.get('/:config/catalog/:type/:id/:extra.json', requireConfig, async (req, res) => {",
          '  try {',
          "    const extra = new URLSearchParams(req.params.extra || '');",
          "    const result = await getCatalog(req.pmdbConfig, req.params.id, { skip: Number(extra.get('skip')) || 0 });",
          '    res.json(result);',
          '  } catch (e) {',
          '    console.error(e);',
          '    res.status(500).json({ metas: [] });',
          '  }',
          '});',
          '',
          CATALOG_ROUTE) }
    ]
  },
  {
    file: 'public/configure.html',
    edits: [
      { name: 'the two new rows appear in the source list (unticked)',
        find: "{ id: 'watchlist', name: 'Watchlist', checked: true },",
        replace: L("{ id: 'watchlist', name: 'Watchlist', checked: true },",
          "      { id: 'currently-watching', name: 'Currently Watching', checked: false },",
          "      { id: 'completed', name: 'Completed', checked: false },") }
    ]
  },
  {
    file: 'README.md', optional: true,
    edits: [
      { name: 'README: built-in rows and paging', soft: true,
        find: '## Marking titles as watched in PublicMetaDB',
        replace: L(
          '## Built-in rows and "load more"',
          '',
          'Besides Continue Watching, your Watchlist and your own lists, two ready-made rows are built from your PublicMetaDB watch history, so you never have to keep a "watching" or "finished" list by hand. Tick them in the **Configuration** tab (they start unticked):',
          '',
          "- **Currently Watching** (series): every show you've started, newest first, except shows you dropped in PublicMetaDB or have finished. A show you're fully caught up on stays here for as long as it is still airing.",
          '- **Completed** (movies and series): movies you have watched, and series that have **ended** where you have watched **every episode that has aired**. Specials are not counted. If TMDB cannot say whether a show has ended, it stays under Currently Watching rather than being guessed.',
          '',
          'Lists are read in full (however long they are) and shown 80 at a time: scroll in Discover and Stremio loads the next 80. Both rows need your TMDB key, and are cached for a few minutes, so the first load after a while can take a few seconds. To see how your own shows are sorted, run `PMDB_KEY=... TMDB_KEY=... node scripts/derived-report.js`.',
          '',
          '## Marking titles as watched in PublicMetaDB') },
      { name: 'README: install it on its own', soft: true,
        find: '- The setting lives in your install link, like the badges.',
        replace: L('- **Install the addon on its own**, not through an aggregator such as AIOStreams. Aggregators do not pass playback or library events through, so only the start-of-play fallback reaches the addon and nothing is tracked by progress.',
          '- The setting lives in your install link, like the badges.') }
    ]
  },
  {
    file: 'DEVELOPMENT.md', optional: true,
    edits: [
      { name: 'DEVELOPMENT: lists, paging and derived rows', soft: true,
        find: '## Watch-state sync (`src/scrobble.js`)',
        replace: L(
          '## Lists, paging and the derived rows (`src/lists.js`, `src/derived.js`)',
          '',
          'PMDB returns every list newest-first, at most 100 items a page, with `total` and `totalPages`. `lists.js` reads every page (3 requests at a time, cap 30 pages) and fails the whole read if any page fails; the result is cached 30s and never caches a failure. History: the first versions read only page 1, so a list over 100 items silently lost everything older, and because the manifest picks which catalogs to advertise from the same data, a type that only existed on later pages (e.g. all the movies in a mixed Watchlist) was not even offered.',
          '',
          'Catalogs show 80 items per request and declare `skip`; Stremio asks for `.../catalog/:type/:id/skip=<n>.json` to load the next page, which `getCatalog(config, id, { skip })` slices.',
          '',
          '`currently-watching` and `completed` are derived sources (`src/derived.js`). Inputs: PMDB `GET /watched/shows` (`tmdb_id`, `watched_episodes`, `last_watched_at`), `GET /dropped`, `GET /watched` (history, read only for movies, asked with `media_type=movie` and retried without it if rejected), and TMDB `/tv/{id}` (`status`, season episode counts, `last_episode_to_air`; cached 12h).',
          '',
          'Rules: a series is Completed only when TMDB status is Ended or Canceled AND `watched_episodes` >= aired episodes (specials/season 0 excluded; aired = earlier seasons plus `last_episode_to_air`). Otherwise it is Currently Watching unless dropped; unknown TMDB info means Currently Watching, never a guess at Completed. A dropped show you actually finished still appears under Completed. Movies with any play are Completed. Assumes `watched_episodes` counts each episode once; `scripts/derived-report.js` shows every verdict so that can be checked against real data.',
          '',
          'The manifest never computes these rows: their types are fixed (series; movie+series). Results are cached 10 minutes, or 20 seconds when TMDB lookups were still outstanding at the 6 second deadline (they carry on in the background, so the next request is complete). Both rows share one read of the show list.',
          '',
          '## Watch-state sync (`src/scrobble.js`)') }
    ]
  }
];

function editState(text, e) {
  const count = text.split(e.find).length - 1;
  if (e.replace.includes(e.find)) return text.includes(e.replace) ? { applied: true } : { applied: false, count };
  if (count === 0 && text.includes(e.replace)) return { applied: true };
  return { applied: false, count };
}
function syntaxProblem(file, text) {
  try {
    if (file.endsWith('.html')) { const m = text.match(/<script>([\s\S]*?)<\/script>/); if (!m) return 'no <script> block found'; new vm.Script(m[1], { filename: file }); }
    else if (file.endsWith('.js')) new vm.Script(text, { filename: file });
    return null;
  } catch (e) { return e.message; }
}

const problems = []; const notes = []; const plan = [];
for (const p of patches) {
  const full = path.join(process.cwd(), p.file);
  if (!fs.existsSync(full)) { (p.optional ? notes : problems).push(`${p.file}: not found${p.optional ? ' (skipped)' : ' (run this from the project root)'}`); continue; }
  const original = fs.readFileSync(full, 'utf8');
  let text = original;
  for (const e of p.edits) {
    const st = editState(text, e);
    if (st.applied) { console.log(`  already applied: ${p.file} - ${e.name}`); continue; }
    if (st.count !== 1) {
      const msg = `${p.file} - ${e.name}: expected the anchor exactly once, found ${st.count}\n      anchor: ${e.find.split('\n')[0].slice(0, 90)}`;
      if (p.optional || e.soft) notes.push(msg + ' (skipped)'); else problems.push(msg);
      continue;
    }
    text = text.replace(e.find, () => e.replace);
    console.log(`  will apply:      ${p.file} - ${e.name}`);
  }
  for (const f of p.forbid || []) if (text.includes(f)) problems.push(`${p.file}: still contains "${f}" after patching - the file differs from what this patch expects`);
  if (text !== original && !p.optional) { const bad = syntaxProblem(p.file, text); if (bad) problems.push(`${p.file}: result would not parse (${bad})`); }
  plan.push({ full, file: p.file, text, original });
}
for (const need of ['src/derived.js', 'src/lists.js']) {
  if (!fs.existsSync(path.join(process.cwd(), need))) problems.push(`${need} is missing - unzip rows.zip into the project root first`);
}
if (problems.length) {
  console.log('\nCannot patch safely - nothing was changed:'); problems.forEach((x) => console.log('  - ' + x));
  console.log('\nSend me this output and I will adjust the patch to match your files.'); process.exit(1);
}
let wrote = 0;
for (const f of plan) if (f.text !== f.original) { fs.writeFileSync(f.full, f.text); wrote++; console.log('patched ' + f.file); }
if (notes.length) { console.log('\nNotes (nothing blocked):'); notes.forEach((n) => console.log('  - ' + n)); }
console.log(wrote ? `\nDone - ${wrote} file(s) patched. Review with: git diff` : '\nNothing to do - already patched.');
