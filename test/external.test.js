import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { collectWeek } from '../src/sources.js';
import { validateSubmission } from '../src/ingest.js';
import { createHandler } from '../src/server.js';
import { createStore } from '../src/store.js';
import { headlines, renderPage } from '../src/render.js';
import { weekRange } from '../src/week.js';
import {
  createExternalSources, csvRecords, exportDate, parseConsumed, parseCsv, parseLetterboxdFeed,
  parsePlaces, parsePurchases, parseTastingNotes, remindersCountsOnly, summarizeWeather, summarizeMovies, summarizeReminders, summarizeWine,
} from '../src/external.js';

const WEEK = weekRange('2026-11-30');
const PREV = weekRange('2026-11-23');

const item = ({ id, title, year, date, rating, rewatch = 'No', like = 'No', body }) => `<item>
 <title>${title}, ${year}${rating ? ' - ★★★★' : ''}</title>
 <link>https://letterboxd.com/someone/film/x/</link>
 <guid isPermaLink="false">${id}</guid>
 <pubDate>Tue, 8 Dec 2026 15:10:11 +1300</pubDate>
 <letterboxd:watchedDate>${date}</letterboxd:watchedDate>
 <letterboxd:rewatch>${rewatch}</letterboxd:rewatch>
 <letterboxd:filmTitle>${title}</letterboxd:filmTitle>
 <letterboxd:filmYear>${year}</letterboxd:filmYear>
 ${rating ? `<letterboxd:memberRating>${rating}</letterboxd:memberRating>` : ''}
 <letterboxd:memberLike>${like}</letterboxd:memberLike>
 <tmdb:movieId>1</tmdb:movieId>
 <description><![CDATA[ <p><img src="https://a.ltrbxd.com/x.jpg"/></p> ${body} ]]></description>
 <dc:creator>Someone</dc:creator>
</item>`;
const feed = (...items) => `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:letterboxd="https://letterboxd.com" xmlns:tmdb="https://themoviedb.org"><channel>
<title>Letterboxd - Someone</title>
${items.join('\n')}
<item><title>A list</title><guid isPermaLink="false">letterboxd-list-9</guid><description><![CDATA[<ul><li>x</li></ul>]]></description></item>
</channel></rss>`;
const FEED = feed(
  item({ id: 'letterboxd-review-3', title: 'Heat &amp; Dust', year: 1983, date: '2026-12-05', rating: '4.5', like: 'Yes', body: '<p>Slow, but the last act <i>lands</i>.</p><p>Worth it.</p>' }),
  item({ id: 'letterboxd-watch-2', title: 'Thief', year: 1981, date: '2026-12-01', rating: '4.0', rewatch: 'Yes', body: '<p>Watched on Tuesday December 1, 2026.</p>' }),
  item({ id: 'letterboxd-watch-1', title: 'Ronin', year: 1998, date: '2026-11-24', body: '<p>Watched on Tuesday November 24, 2026.</p>' }),
);

test('letterboxd: reads diary entries and skips lists', () => {
  const entries = parseLetterboxdFeed(FEED);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], { id: 'letterboxd-review-3', date: '2026-12-05', title: 'Heat & Dust', year: 1983, rating: 4.5,
    rewatch: false, liked: true, review: 'Slow, but the last act lands. Worth it.' });
  assert.equal(entries[1].review, null, 'the default "Watched on" line is not a review');
  assert.equal(entries[2].rating, null);
  const nested = parseLetterboxdFeed(feed(item({ id: 'n', title: 'X', year: 2000, date: '2026-12-01', body: '<p>fine <scr<b>ipt>alert(1)</scr</b>ipt> text</p>' })));
  assert.equal(nested[0].review, 'fine ipt>alert(1)ipt> text', 'no tag survives, even one split around another');
  assert.doesNotMatch(nested[0].review, /</);
  assert.throws(() => parseLetterboxdFeed('<html>blocked</html>'), /RSS/);
});

test('letterboxd: summarises the week against the one before', () => {
  const s = summarizeMovies(parseLetterboxdFeed(FEED), WEEK, PREV);
  assert.equal(s.status, 'ok');
  assert.deepEqual({ ...s.current, films: s.current.films.map((f) => f.title) },
    { count: 2, rewatches: 1, avgRating: 4.3, liked: 1, reviews: 1, films: ['Thief', 'Heat & Dust'] });
  assert.ok(!('id' in s.current.films[0]));
  assert.deepEqual(s.previous, { count: 1, rewatches: 0, avgRating: null });
  // A week before the oldest entry on hand is unknown, not a week with no films.
  assert.deepEqual(summarizeMovies(parseLetterboxdFeed(FEED), weekRange('2026-11-09'), weekRange('2026-11-02')), { status: 'out-of-range', oldestEntry: '2026-11-24' });
  assert.equal(summarizeMovies(parseLetterboxdFeed(FEED), weekRange('2026-11-23'), weekRange('2026-11-16')).previous, null);
  assert.equal(summarizeMovies([], WEEK, PREV).current.count, 0);
});

const CONSUMED = `"iConsumed","iWine","Type","Consumed","Size","ShortType","Value","ConsumptionNote","Vintage","Wine","Country","Region","Color","Varietal","MasterVarietal"\r
"1","10","Drank from my cellar","12/2/2026","750ml","Drank","85.5","With ""the"" roast,\nvery good","2016","Produttori del Barbaresco Barbaresco","Italy","Piedmont","Red","Nebbiolo","Nebbiolo"\r
"2","11","Drank from my cellar","12/5/2026","750ml","Drank","","","1001","Krug Champagne Grande Cuvée","France","Champagne","White - Sparkling","Champagne Blend","Champagne Blend"\r
"3","12","Drank from my cellar","11/25/2026","750ml","Drank","40.0041","","2020","Some Riesling","Germany","Mosel","White","Riesling","Riesling"\r
"4","13","Drank from my cellar","","750ml","Drank","40","","2020","Undated","Germany","Mosel","White","Riesling","Riesling"\r
`;
const PURCHASES = `"iWine","iPurchase","PurchaseDate","StoreName","Price","Quantity","Vintage","Wine","Country","Region","Color","Varietal"
"20","1","12/3/2026","A Shop","60","6","2022","Henri Germain Meursault","France","Burgundy","White","Chardonnay"
"21","2","11/24/2026","A Shop","$1,200.00","1","2019","Big Bottle","France","Bordeaux","Red","Cabernet"
`;
const NOTES = `"iNote","iWine","Type","Vintage","Wine","Country","Region","Varietal","TastingDate","Rating","TastingNotes","fLikeIt"
"1","10","Red","2016","Produttori del Barbaresco Barbaresco","Italy","Piedmont","Nebbiolo","12/2/2026","93","Roses and tar. Needs air.","True"
"2","99","White","2019","A Restaurant Chablis","France","Burgundy","Chardonnay","12/4/2026","","Tight and salty, by the glass.","False"
"3","98","Red","2010","Old One","Italy","Tuscany","Sangiovese","11/26/2026","88","Fading.",""
`;

test('cellartracker: parses the CSV exports', () => {
  assert.deepEqual(parseCsv('a,b\n"x, ""y""","line\nbreak"\n\n1,2'), [['a', 'b'], ['x, "y"', 'line\nbreak'], ['1', '2']]);
  assert.equal(exportDate('12/6/2026'), '2026-12-06');
  assert.equal(exportDate('2026-12-06 00:00:00'), '2026-12-06');
  assert.equal(exportDate('31/12/2026'), null);
  assert.equal(exportDate(''), null);
  const consumed = parseConsumed(CONSUMED);
  assert.equal(consumed.length, 3, 'a row without a date is dropped');
  assert.deepEqual(consumed[0], { date: '2026-12-02', iwine: '10', wine: 'Produttori del Barbaresco Barbaresco', vintage: 2016, color: 'Red',
    varietal: 'Nebbiolo', country: 'Italy', region: 'Piedmont', size: '750ml', how: 'Drank', value: 85.5, note: 'With "the" roast,\nvery good' });
  assert.equal(consumed[1].vintage, null, '1001 is non-vintage');
  assert.equal(consumed[1].value, null);
  assert.equal(parsePurchases(PURCHASES)[1].price, 1200);
  // A login page instead of the export must not read as "nothing consumed".
  assert.throws(() => csvRecords('<html><body>Please sign in</body></html>', ['Wine']), /check the CellarTracker login/);
});

test('cellartracker: summarises bottles opened and bought', () => {
  const s = summarizeWine({ consumed: parseConsumed(CONSUMED), purchases: parsePurchases(PURCHASES) }, WEEK, PREV);
  assert.equal(s.status, 'ok');
  assert.equal(s.current.bottles, 2);
  assert.equal(s.current.value, 85.5);
  assert.deepEqual(s.current.byColor, { Red: 1, 'White - Sparkling': 1 });
  assert.equal(s.current.purchasedBottles, 6);
  assert.equal(s.current.purchaseSpend, 360);
  assert.deepEqual(s.current.wines.map((w) => w.date), ['2026-12-02', '2026-12-05']);
  assert.ok(!('iwine' in s.current.wines[0]) && !('iwine' in s.current.purchases[0]));
  // Without the tasting-notes export, notes are unknown rather than none.
  assert.deepEqual([s.current.tastingNotes, s.current.tastedElsewhere, s.current.notes], [null, null, null]);
  assert.deepEqual(s.previous, { bottles: 1, value: 40, purchasedBottles: 1, purchaseSpend: 1200, tastingNotes: null, tastedElsewhere: null });
});

test('cellartracker: tasting notes, including wines that never were in the cellar', () => {
  const notes = parseTastingNotes(NOTES);
  assert.deepEqual(notes[1], { date: '2026-12-04', iwine: '99', wine: 'A Restaurant Chablis', vintage: 2019, color: 'White', varietal: 'Chardonnay',
    country: 'France', region: 'Burgundy', score: null, liked: false, note: 'Tight and salty, by the glass.' });
  assert.equal(notes[2].liked, null);
  const s = summarizeWine({ consumed: parseConsumed(CONSUMED), purchases: parsePurchases(PURCHASES), notes }, WEEK, PREV);
  assert.equal(s.current.bottles, 2, 'a note is not a bottle opened');
  assert.deepEqual([s.current.tastingNotes, s.current.tastedElsewhere], [2, 1]);
  assert.deepEqual(s.current.notes.map((n) => [n.wine, n.score, n.liked, n.fromCellar]), [
    ['Produttori del Barbaresco Barbaresco', 93, true, true],
    ['A Restaurant Chablis', null, false, false],
  ]);
  assert.ok(!('iwine' in s.current.notes[0]));
  assert.deepEqual([s.previous.tastingNotes, s.previous.tastedElsewhere], [1, 1]);
  assert.ok(!('notes' in s.previous));
});

const TOKEN = 'ingest-token-ingest-token-123';
const sha = (t) => createHash('sha256').update(t).digest('hex');
const reply = (body, status = 200) => ({ ok: status === 200, status, arrayBuffer: async () => Buffer.from(body, 'latin1') });

function call(handler, { method = 'GET', url, headers = {} } = {}) {
  return new Promise((resolve) => {
    const res = { writeHead(status, h) { this.status = status; this.headers = h; }, end(body) { resolve({ status: this.status, body }); } };
    handler({ method, url, headers, async* [Symbol.asyncIterator]() {} }, res);
  });
}

test('site: serves movies and wine in the weekly-summary envelope, from one download', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wr-ext-'));
  const config = { dataDir, ingestTokenSha256: sha(TOKEN), letterboxdUser: 'someone', cellartrackerUser: 'me', cellartrackerPassword: 'p@ss word' };
  const seen = [];
  let clock = Date.parse('2026-12-06T23:00:00Z');
  let down = false;
  let notesBody = NOTES;
  const fetchImpl = async (url, init) => {
    seen.push(url);
    assert.equal(init.redirect, 'error');
    if (down) throw new Error(`connect failed for ${url}`);
    if (url.startsWith('https://letterboxd.com/someone/rss/')) return reply(Buffer.from(FEED).toString('latin1'));
    const q = new URL(url).searchParams;
    assert.equal(q.get('User'), 'me');
    assert.equal(q.get('Password'), 'p@ss word');
    assert.equal(q.get('Format'), 'csv');
    if (q.get('Table') === 'Notes') return notesBody === null ? reply('<html>no</html>') : reply(notesBody);
    return reply(q.get('Table') === 'Consumed' ? CONSUMED : PURCHASES);
  };
  const external = createExternalSources(config, { fetchImpl, now: () => clock });
  const handler = createHandler(config, createStore(dataDir), { external, now: () => clock });
  const get = (app, week, token = TOKEN) => call(handler, { url: `/api/sources/${app}/weekly-summary?week=${week}`, headers: { authorization: `Bearer ${token}` } });

  assert.equal((await get('movies', '2026-11-30', 'wrong-token-wrong-token-1234')).status, 404);
  assert.equal((await get('spending', '2026-11-30')).status, 404);
  assert.equal((await get('movies', '2026-12-01')).status, 400);
  assert.equal((await call(handler, { method: 'POST', url: '/api/sources/wine/weekly-summary?week=2026-11-30', headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);

  const movies = JSON.parse((await get('movies', '2026-11-30')).body);
  assert.deepEqual([movies.version, movies.app, movies.week], [1, 'movies', { start: '2026-11-30', end: '2026-12-06' }]);
  assert.equal(movies.data.current.count, 2);
  assert.equal(movies.data.stale, false);

  const wine = JSON.parse((await get('wine', '2026-11-30')).body);
  assert.equal(wine.data.current.bottles, 2);
  assert.equal(wine.data.current.wines[1].wine, 'Krug Champagne Grande Cuvée', 'Windows-1252 export text is decoded');
  // The history weeks are answered from the stored copy.
  await get('wine', '2026-11-23');
  await get('movies', '2026-11-23');
  assert.equal(seen.length, 4, 'one feed and three tables, once');
  assert.equal(wine.data.current.tastedElsewhere, 1);

  // Later, with both sites down: the stored copy, flagged stale, and no password in any error.
  clock += 7 * 60 * 60 * 1000;
  down = true;
  const stale = JSON.parse((await get('wine', '2026-11-30')).body);
  assert.equal(stale.data.status, 'ok');
  assert.equal(stale.data.stale, true);
  const fresh = createExternalSources({ ...config, dataDir: await mkdtemp(path.join(tmpdir(), 'wr-ext-')) }, { fetchImpl, now: () => clock });
  const failed = await fresh('wine', '2026-11-30');
  assert.deepEqual(failed, { status: 'error', error: 'CellarTracker: request failed' });
  assert.equal((await fresh('movies', '2026-11-30')).error, 'Letterboxd: request failed');

  // An unreadable tasting-notes export costs only the notes.
  down = false;
  notesBody = null;
  const partial = await createExternalSources({ ...config, dataDir: await mkdtemp(path.join(tmpdir(), 'wr-ext-')) }, { fetchImpl, now: () => clock })('wine', '2026-11-30');
  assert.deepEqual([partial.status, partial.current.bottles, partial.current.notes], ['ok', 2, null]);

  // Not set up on the site: disabled, and nothing is fetched.
  const before = seen.length;
  const off = createExternalSources({ dataDir }, { fetchImpl });
  assert.deepEqual(await off('movies', '2026-11-30'), { status: 'disabled' });
  assert.deepEqual(await off('wine', '2026-11-30'), { status: 'disabled' });
  assert.equal(seen.length, before);
});

test('cellartracker: a stored copy from before tasting notes is downloaded again', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wr-ext-'));
  await mkdir(path.join(dataDir, 'external'));
  const clock = Date.parse('2026-12-06T23:00:00Z');
  await writeFile(path.join(dataDir, 'external', 'cellartracker.json'), JSON.stringify({ fetchedAt: new Date(clock - 60000).toISOString(), user: 'me', consumed: [], purchases: [] }));
  let calls = 0;
  const fetchImpl = async (url) => { calls += 1; const table = new URL(url).searchParams.get('Table'); return reply(table === 'Notes' ? NOTES : table === 'Consumed' ? CONSUMED : PURCHASES); };
  const external = createExternalSources({ dataDir, cellartrackerUser: 'me', cellartrackerPassword: 'p' }, { fetchImpl, now: () => clock });
  assert.equal((await external('wine', '2026-11-30')).current.tastingNotes, 2);
  await external('wine', '2026-11-23');
  assert.equal(calls, 3);
});

test('letterboxd: entries that scroll out of the feed are kept', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wr-ext-'));
  let clock = Date.parse('2026-12-06T23:00:00Z');
  let xml = FEED;
  const external = createExternalSources({ dataDir, letterboxdUser: 'someone' }, { fetchImpl: async () => reply(Buffer.from(xml).toString('latin1')), now: () => clock });
  assert.equal((await external('movies', '2026-11-23')).current.count, 1);
  clock += 60 * 60 * 1000;
  xml = feed(item({ id: 'letterboxd-watch-4', title: 'Collateral', year: 2004, date: '2026-12-06', body: '' }));
  assert.equal((await external('movies', '2026-11-30')).current.count, 3);
  assert.equal((await external('movies', '2026-11-23')).current.count, 1, 'Ronin is no longer in the feed');
});

test('routine: reads movies and wine from the review site', async () => {
  const config = loadConfig({ REVIEW_SITE_URL: 'https://review.example/', REVIEW_INGEST_TOKEN: 'ti' });
  assert.deepEqual(config.sources.movies, { url: 'https://review.example', token: 'ti', path: '/api/sources/movies/weekly-summary' });
  const calls = [];
  const review = await collectWeek(config, weekRange('2026-11-02'), { fetchImpl: async (url, init) => {
    calls.push([url, init.headers.Authorization]);
    const app = url.includes('/movies/') ? 'movies' : url.includes('/wine/') ? 'wine' : url.includes('/weather/') ? 'weather' : 'reminders';
    return { ok: true, status: 200, json: async () => ({ version: 1, app, week: { start: '2026-11-02', end: '2026-11-08' }, generatedAt: 'x', data: { status: 'ok', current: {} } }) };
  } });
  assert.deepEqual(calls, [
    ['https://review.example/api/sources/movies/weekly-summary?week=2026-11-02', 'Bearer ti'],
    ['https://review.example/api/sources/wine/weekly-summary?week=2026-11-02', 'Bearer ti'],
    ['https://review.example/api/sources/reminders/weekly-summary?week=2026-11-02', 'Bearer ti'],
    ['https://review.example/api/sources/weather/weekly-summary?week=2026-11-02', 'Bearer ti'],
  ]);
  assert.equal(review.sources.movies.status, 'ok');
  assert.deepEqual(loadConfig({}).sources.wine, { url: null, token: null, path: '/api/sources/wine/weekly-summary' });
});

test('page: Films and Wine sections, escaped, and absent when off', () => {
  const base = { macros: { status: 'disabled' }, workouts: { status: 'disabled' }, spending: { status: 'disabled' }, checklist: { status: 'disabled' }, planner: { status: 'disabled' } };
  const movies = summarizeMovies(parseLetterboxdFeed(FEED.replace('filmTitle>Thief', 'filmTitle>Thief &lt;script&gt;')), WEEK, PREV);
  const wine = summarizeWine({ consumed: parseConsumed(CONSUMED), purchases: parsePurchases(PURCHASES), notes: parseTastingNotes(NOTES) }, WEEK, PREV);
  const review = { week: WEEK, generatedAt: '2026-12-06T23:00:00Z', narrative: null, sources: { ...base, movies, wine } };
  const html = renderPage(review);
  assert.match(html, /<h2>Films<\/h2>/);
  assert.match(html, /Thief &lt;script&gt;/);
  assert.match(html, /★★★★½/);
  assert.match(html, /<h2>Wine<\/h2>/);
  assert.match(html, /2016 Produttori del Barbaresco Barbaresco/);
  assert.match(html, /6 × 2022 Henri Germain Meursault/);
  assert.match(html, /<h3>Tasting notes<\/h3>/);
  assert.match(html, /2019 A Restaurant Chablis <span class="tag">not from the cellar<\/span>/);
  assert.match(html, /93 points/);
  assert.match(html, /Roses and tar\. Needs air\./);
  assert.deepEqual(headlines(review), ['Films: 2 watched, average 4.3/5', 'Wine: 2 bottles opened, 6 bought']);
  const without = renderPage({ ...review, sources: { ...base, movies: { status: 'disabled' } } });
  assert.doesNotMatch(without, /Films|Wine/);
  assert.match(renderPage({ ...review, sources: { ...base, wine: { status: 'error', error: 'x' } } }), /Couldn&#39;t read CellarTracker/);
  // A review posted before these sources existed, or with them, is still valid.
  const submission = { review: { week: { start: WEEK.start, end: WEEK.end }, generatedAt: review.generatedAt, sources: { ...base } } };
  assert.ok(validateSubmission(submission));
  assert.equal(validateSubmission({ review: { ...submission.review, sources: { ...base, movies, wine } } }).review.sources.wine.current.bottles, 2);
});

test('portfolio: a regular app source with its own page section and a percent-only email line', async () => {
  const config = loadConfig({ PORTFOLIO_API_URL: 'https://p.example/', PORTFOLIO_SUMMARY_TOKEN: 'tp' });
  assert.deepEqual(config.sources.portfolio, { url: 'https://p.example', token: 'tp' });
  const base = { macros: { status: 'disabled' }, workouts: { status: 'disabled' }, spending: { status: 'disabled' }, checklist: { status: 'disabled' }, planner: { status: 'disabled' } };
  const portfolio = { status: 'ok', asOf: '2026-12-06', partialWeek: false,
    current: { since: '2026-11-29', netWorth: 1234567.89, change: -20500, changePct: -1.63, deposits: 5000, accountsAddedOrClosed: 0, market: -25500, income: 12,
      assets: 1500000, liabilities: 265432.11, byCategory: [], byAssetClass: [],
      movers: [{ name: 'Brokerage <b>', institution: 'X', category: 'Taxable', source: 'manual', value: 800000, change: -18000 }] },
    previous: null, monthToDate: { since: '2026-11-30', netWorth: 1234567.89, change: 4000, changePct: 0.33, deposits: 0, accountsAddedOrClosed: 0, market: 4000, income: 0 },
    quality: { accounts: 9, manualAccounts: 4, manualSharePct: 41.2, staleManual: [{ name: 'House', value: 500000, lastValued: '2026-09-01', daysOld: 96 }], staleLinked: [], staleValue: 500000,
      connectionProblems: [{ institution: 'Fidelity', status: 'login_required' }] } };
  const review = { week: WEEK, generatedAt: '2026-12-06T23:00:00Z', narrative: null, sources: { ...base, portfolio } };
  const html = renderPage(review);
  assert.match(html, /<h2>Portfolio<\/h2>/);
  assert.match(html, /\$1,234,568/);
  assert.match(html, /−\$20,500/);
  assert.match(html, /−1\.63%/);
  assert.match(html, /\+\$5,000 deposits/);
  assert.match(html, /1 account has no recent value \(\$500,000 in all\)/);
  assert.match(html, /Needs reconnecting: Fidelity/);
  assert.match(html, /Brokerage &lt;b&gt; <span class="tag">manual<\/span>/);
  assert.match(html, /Budget sheet are the definitive ones/);
  // The email line gives the direction only, never an amount.
  assert.deepEqual(headlines(review), ['Portfolio: −1.6% on the week']);
  // A week when accounts were added: no change or percentage is shown as performance.
  const setup = { ...review, sources: { ...base, portfolio: { ...portfolio, current: { ...portfolio.current, change: 4300000, changePct: 100.7, accountsAddedOrClosed: 4380000, market: -55000 } } } };
  const setupHtml = renderPage(setup);
  assert.match(setupHtml, /Market this week/);
  assert.match(setupHtml, /Accounts added or closed/);
  assert.doesNotMatch(setupHtml, /100\.7/);
  assert.deepEqual(headlines(setup), ['Portfolio: accounts were added or closed this week, so there is no clean change figure']);
  // Portfolio now leaves added accounts out of the change (and says so with netWorthChange): show it as the week's change.
  const clean = { ...review, sources: { ...base, portfolio: { ...portfolio, current: { ...portfolio.current, change: -80000, changePct: -6.5, netWorthChange: 4300000, accountsAddedOrClosed: 4380000, market: -85000 } } } };
  const cleanHtml = renderPage(clean);
  assert.match(cleanHtml, /This week/);
  assert.match(cleanHtml, /−6\.50%/);
  assert.match(cleanHtml, /moved the total by \+\$4,380,000, not counted as a gain or loss/);
  assert.doesNotMatch(cleanHtml, /4,300,000/);
  assert.deepEqual(headlines(clean), ['Portfolio: −6.5% on the week']);
  assert.doesNotMatch(renderPage({ ...review, sources: { ...base } }), /Portfolio/);
  assert.match(renderPage({ ...review, sources: { ...base, portfolio: { status: 'no-data', firstDay: null } } }), /no values for this week/);
  assert.equal(validateSubmission({ review: { week: { start: WEEK.start, end: WEEK.end }, generatedAt: review.generatedAt, sources: { ...base, portfolio } } }).review.sources.portfolio.asOf, '2026-12-06');
});

const SNAPSHOT = {
  reportedAt: '2026-12-05T15:00:00.000Z', timeZone: 'America/New_York',
  open: [
    { title: 'Renew passport', list: 'Personal', due: '2026-11-20', created: '2026-11-01T12:00:00.000Z' },
    { title: 'Call the roofer', list: 'Home', due: '2026-12-04T09:00', created: '2026-12-01T12:00:00.000Z' },
    { title: 'Buy gifts', list: 'Family', due: '2026-12-06', created: '2026-12-02T12:00:00.000Z' },
    { title: 'Someday', list: 'Personal', due: '', created: null },
  ],
  completed: [
    // 11:30 pm Sunday in New York is already Monday in UTC: it belongs to the earlier week.
    { title: 'Late Sunday', list: 'Home', due: '', created: null, completedAt: '2026-11-30T04:30:00.000Z' },
    { title: 'Book flights', list: 'Travel', due: '2026-11-30', created: '2026-11-25T12:00:00.000Z', completedAt: '2026-12-02T15:00:00.000Z' },
    { title: 'Order tree', list: 'Home', due: '2026-12-05', created: '2026-12-01T12:00:00.000Z', completedAt: '2026-12-03T15:00:00.000Z' },
  ],
};

test('reminders: a week from the phone\'s snapshot, in the phone\'s time zone', () => {
  const s = summarizeReminders(SNAPSHOT, WEEK, PREV);
  assert.equal(s.status, 'ok');
  assert.deepEqual({ ...s.current, completedItems: s.current.completedItems.map((r) => r.title) },
    { completed: 2, added: 3, completedLate: 1, byList: { Travel: 1, Home: 1 }, completedItems: ['Book flights', 'Order tree'] });
  assert.deepEqual(s.previous, { completed: 1, added: 1 });
  assert.deepEqual({ ...s.open, overdueItems: s.open.overdueItems.map((r) => [r.title, r.daysOverdue]), dueItems: s.open.dueItems.map((r) => r.title) },
    { asOf: '2026-12-05', count: 4, withDueDate: 3, overdue: 2, oldestOverdueDays: 15, dueThisWeek: 1,
      overdueItems: [['Renew passport', 15], ['Call the roofer', 1]], dueItems: ['Buy gifts'] });
  // An earlier week has completions only: Reminders keeps no history of what was open.
  const before = summarizeReminders(SNAPSHOT, PREV, weekRange('2026-11-16'));
  assert.deepEqual([before.current.completed, before.open], [1, null]);
  assert.deepEqual(summarizeReminders(SNAPSHOT, weekRange('2026-10-26'), weekRange('2026-10-19')), { status: 'out-of-range', oldestDay: '2026-11-05' });
  assert.equal(summarizeReminders(SNAPSHOT, weekRange('2026-11-09'), weekRange('2026-11-02')).previous, null);
  assert.equal(summarizeReminders(SNAPSHOT, weekRange('2026-12-07'), WEEK).status, 'no-data');
  assert.deepEqual(summarizeReminders(null, WEEK, PREV), { status: 'no-data' });
  assert.deepEqual(summarizeReminders({ reportedAt: 'x', open: [], completed: [] }, WEEK, PREV), { status: 'no-data' });
});

test('reminders: titles reach the routine but are never stored, shown or kept in history', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wr-ext-'));
  const config = { dataDir, ingestTokenSha256: sha(TOKEN), tasksUrl: 'https://tasks.example', tasksToken: 'tasks-token-0123456789' };
  const seen = [];
  let fail = null;
  const fetchImpl = async (url, init) => {
    seen.push([url, init.headers.Authorization, init.redirect]);
    if (fail) return { ok: false, status: fail };
    return { ok: true, status: 200, json: async () => ({ snapshot: SNAPSHOT }) };
  };
  let clock = Date.parse('2026-12-06T23:00:00Z');
  const external = createExternalSources(config, { fetchImpl, now: () => clock });
  const handler = createHandler(config, createStore(dataDir), { external, now: () => clock });
  const get = (week) => call(handler, { url: `/api/sources/reminders/weekly-summary?week=${week}`, headers: { authorization: `Bearer ${TOKEN}` } });
  const body = JSON.parse((await get('2026-11-30')).body);
  assert.deepEqual([body.app, body.data.status, body.data.current.completed], ['reminders', 'ok', 2]);
  assert.equal(body.data.open.overdueItems[0].title, 'Renew passport');
  await get('2026-11-23');
  assert.deepEqual(seen, [['https://tasks.example/api/review/reminders', 'Bearer tasks-token-0123456789', 'error']], 'one read serves the history weeks');
  // Nothing about reminders is written under the data directory.
  await assert.rejects(readdir(path.join(dataDir, 'external')), { code: 'ENOENT' });

  clock += 10 * 60 * 1000;
  fail = 404;
  assert.deepEqual(await external('reminders', '2026-11-30'), { status: 'error', error: 'Task Sidekick: HTTP 404' });
  assert.deepEqual(await createExternalSources({ dataDir }, { fetchImpl })('reminders', '2026-11-30'), { status: 'disabled' });

  const full = body.data;
  const counts = remindersCountsOnly(full);
  assert.ok(!('completedItems' in counts.current) && !('overdueItems' in counts.open) && !('dueItems' in counts.open));
  assert.equal(counts.open.overdue, 2);
  assert.ok(full.current.completedItems, 'the original is untouched');
  const base = { macros: { status: 'disabled' }, workouts: { status: 'disabled' }, spending: { status: 'disabled' }, checklist: { status: 'disabled' }, planner: { status: 'disabled' } };
  const stored = validateSubmission({ review: { week: { start: WEEK.start, end: WEEK.end }, generatedAt: '2026-12-06T23:00:00Z', sources: { ...base, reminders: full } } });
  assert.doesNotMatch(JSON.stringify(stored), /Renew passport|Book flights|Buy gifts/);

  const review = { week: WEEK, generatedAt: '2026-12-06T23:00:00Z', narrative: null, sources: { ...base, reminders: full } };
  const html = renderPage(review);
  assert.match(html, /<h2>Reminders<\/h2>/);
  assert.match(html, /oldest by 15 days/);
  assert.match(html, /1 still due this week/);
  assert.doesNotMatch(html, /Renew passport|Book flights/);
  assert.deepEqual(headlines(review), ['Reminders: 2 completed, 2 overdue']);
  assert.doesNotMatch(renderPage({ ...review, sources: { ...base, reminders: { status: 'disabled' } } }), /Reminders/);
});

test('weather: places, a week per place, and finished weeks fetched once', async () => {
  assert.deepEqual(parsePlaces('New York:40.71,-74.01; East Hampton: 40.96 , -72.19;bad;Nowhere:999,0'), [
    { name: 'New York', latitude: 40.71, longitude: -74.01 }, { name: 'East Hampton', latitude: 40.96, longitude: -72.19 }]);
  assert.deepEqual(parsePlaces(''), []);
  const daily = { time: ['2026-11-30', '2026-12-01', '2026-12-02'], temperature_2m_max: [41.6, 38.2, null], temperature_2m_min: [30.1, 29.4, 28],
    precipitation_sum: [0, 0.42, 0.05], weather_code: [1, 63, 71] };
  assert.deepEqual(summarizeWeather('New York', { daily }, '2026-12-01'), { name: 'New York', avgHigh: 40, avgLow: 30, wetDays: 1, days: [
    { date: '2026-11-30', high: 42, low: 30, precipIn: 0, sky: 'partly cloudy' },
    { date: '2026-12-01', high: 38, low: 29, precipIn: 0.42, sky: 'rain' }] });
  assert.throws(() => summarizeWeather('x', {}, '2026-12-01'), /Open-Meteo/);

  const dataDir = await mkdtemp(path.join(tmpdir(), 'wr-ext-'));
  let clock = Date.parse('2026-12-09T15:00:00Z');
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url));
    return reply(JSON.stringify({ daily }));
  };
  const external = createExternalSources({ dataDir, weatherPlaces: 'New York:40.71,-74.01; East Hampton:40.96,-72.19', timezone: 'America/New_York' }, { fetchImpl, now: () => clock });
  const past = await external('weather', '2026-11-30');
  assert.deepEqual([past.status, past.places.map((p) => p.name)], ['ok', ['New York', 'East Hampton']]);
  assert.equal(seen[0].hostname, 'api.open-meteo.com');
  assert.deepEqual([seen[0].searchParams.get('start_date'), seen[0].searchParams.get('end_date'), seen[0].searchParams.get('temperature_unit')], ['2026-11-30', '2026-12-06', 'fahrenheit']);
  clock += 24 * 60 * 60 * 1000;
  await external('weather', '2026-11-30');
  assert.equal(seen.length, 2, 'a finished week is kept');
  // The week in progress is fetched again once the copy is a few hours old.
  await external('weather', '2026-12-07');
  await external('weather', '2026-12-07');
  assert.equal(seen.length, 4);
  clock += 4 * 60 * 60 * 1000;
  await external('weather', '2026-12-07');
  assert.equal(seen.length, 6);
  assert.deepEqual(await external('weather', '2027-01-04'), { status: 'no-data' });
  assert.deepEqual(await createExternalSources({ dataDir, weatherPlaces: '' }, { fetchImpl })('weather', '2026-11-30'), { status: 'disabled' });
  assert.equal(loadConfig({}).weatherPlaces, 'New York:40.71,-74.01');
  assert.equal(loadConfig({ WEATHER_PLACES: '' }).weatherPlaces, '');
  // Context only: weather never gets a section or an email line of its own.
  const base = { macros: { status: 'disabled' }, workouts: { status: 'disabled' }, spending: { status: 'disabled' }, checklist: { status: 'disabled' }, planner: { status: 'disabled' } };
  const review = { week: WEEK, generatedAt: '2026-12-06T23:00:00Z', narrative: null, sources: { ...base, weather: past } };
  assert.doesNotMatch(renderPage(review), /Weather|New York/);
  assert.deepEqual(headlines(review), []);
});

test('letterboxd: a broken or hostile feed is parsed in linear time', () => {
  const entry = (description) => `<item><guid>g</guid><letterboxd:watchedDate>2026-12-01</letterboxd:watchedDate>`
    + `<letterboxd:filmTitle>Heat</letterboxd:filmTitle><description>${description}</description></item>`;
  const timed = (xml) => { const start = Date.now(); const entries = parseLetterboxdFeed(xml); return { entries, ms: Date.now() - start }; };
  // Each of these took minutes: every "<item>" or "<" was scanned to the end of the document.
  const unclosed = timed(`<rss>${'<item>'.repeat(300000)}`);
  assert.equal(unclosed.entries.length, 0);
  assert.ok(unclosed.ms < 1000, `unclosed items took ${unclosed.ms} ms`);
  const brackets = timed(`<rss>${entry(`<![CDATA[Fine ${'<'.repeat(300000)}]]>`)}`);
  assert.equal(brackets.entries.length, 1);
  assert.ok(brackets.ms < 1000, `unclosed brackets took ${brackets.ms} ms`);
  const escaped = timed(`<rss>${entry('&lt;'.repeat(300000))}`);
  assert.ok(escaped.ms < 1000, `escaped brackets took ${escaped.ms} ms`);
  // Ordinary and oddly nested markup still comes out as the same plain text.
  const [film] = parseLetterboxdFeed(`<rss>${entry('<![CDATA[<p><img src="x"/></p> <p>Still <scr<b>ipt>great</p> <p>a < b</p>]]>')}<item>cut off`);
  assert.equal(film.review, 'Still ipt>great a < b');
});
