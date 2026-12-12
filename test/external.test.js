import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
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
  parsePurchases, summarizeMovies, summarizeWine,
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

test('cellartracker: parses the CSV exports', () => {
  assert.deepEqual(parseCsv('a,b\n"x, ""y""","line\nbreak"\n\n1,2'), [['a', 'b'], ['x, "y"', 'line\nbreak'], ['1', '2']]);
  assert.equal(exportDate('12/6/2026'), '2026-12-06');
  assert.equal(exportDate('2026-12-06 00:00:00'), '2026-12-06');
  assert.equal(exportDate('31/12/2026'), null);
  assert.equal(exportDate(''), null);
  const consumed = parseConsumed(CONSUMED);
  assert.equal(consumed.length, 3, 'a row without a date is dropped');
  assert.deepEqual(consumed[0], { date: '2026-12-02', wine: 'Produttori del Barbaresco Barbaresco', vintage: 2016, color: 'Red',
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
  assert.deepEqual(s.previous, { bottles: 1, value: 40, purchasedBottles: 1, purchaseSpend: 1200 });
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
  const fetchImpl = async (url, init) => {
    seen.push(url);
    assert.equal(init.redirect, 'error');
    if (down) throw new Error(`connect failed for ${url}`);
    if (url.startsWith('https://letterboxd.com/someone/rss/')) return reply(Buffer.from(FEED).toString('latin1'));
    const q = new URL(url).searchParams;
    assert.equal(q.get('User'), 'me');
    assert.equal(q.get('Password'), 'p@ss word');
    assert.equal(q.get('Format'), 'csv');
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
  assert.equal(seen.length, 3, 'one feed and two tables, once');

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

  // Not set up on the site: disabled, and nothing is fetched.
  const before = seen.length;
  const off = createExternalSources({ dataDir }, { fetchImpl });
  assert.deepEqual(await off('movies', '2026-11-30'), { status: 'disabled' });
  assert.deepEqual(await off('wine', '2026-11-30'), { status: 'disabled' });
  assert.equal(seen.length, before);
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
    const app = url.includes('/movies/') ? 'movies' : 'wine';
    return { ok: true, status: 200, json: async () => ({ version: 1, app, week: { start: '2026-11-02', end: '2026-11-08' }, generatedAt: 'x', data: { status: 'ok', current: {} } }) };
  } });
  assert.deepEqual(calls, [
    ['https://review.example/api/sources/movies/weekly-summary?week=2026-11-02', 'Bearer ti'],
    ['https://review.example/api/sources/wine/weekly-summary?week=2026-11-02', 'Bearer ti'],
  ]);
  assert.equal(review.sources.movies.status, 'ok');
  assert.deepEqual(loadConfig({}).sources.wine, { url: null, token: null, path: '/api/sources/wine/weekly-summary' });
});

test('page: Films and Wine sections, escaped, and absent when off', () => {
  const base = { macros: { status: 'disabled' }, workouts: { status: 'disabled' }, spending: { status: 'disabled' }, checklist: { status: 'disabled' }, planner: { status: 'disabled' } };
  const movies = summarizeMovies(parseLetterboxdFeed(FEED.replace('filmTitle>Thief', 'filmTitle>Thief &lt;script&gt;')), WEEK, PREV);
  const wine = summarizeWine({ consumed: parseConsumed(CONSUMED), purchases: parsePurchases(PURCHASES) }, WEEK, PREV);
  const review = { week: WEEK, generatedAt: '2026-12-06T23:00:00Z', narrative: null, sources: { ...base, movies, wine } };
  const html = renderPage(review);
  assert.match(html, /<h2>Films<\/h2>/);
  assert.match(html, /Thief &lt;script&gt;/);
  assert.match(html, /★★★★½/);
  assert.match(html, /<h2>Wine<\/h2>/);
  assert.match(html, /2016 Produttori del Barbaresco Barbaresco/);
  assert.match(html, /6 × 2022 Henri Germain Meursault/);
  assert.deepEqual(headlines(review), ['Films: 2 watched, average 4.3/5', 'Wine: 2 bottles opened, 6 bought']);
  const without = renderPage({ ...review, sources: { ...base, movies: { status: 'disabled' } } });
  assert.doesNotMatch(without, /Films|Wine/);
  assert.match(renderPage({ ...review, sources: { ...base, wine: { status: 'error', error: 'x' } } }), /Couldn&#39;t read CellarTracker/);
  // A review posted before these sources existed, or with them, is still valid.
  const submission = { review: { week: { start: WEEK.start, end: WEEK.end }, generatedAt: review.generatedAt, sources: { ...base } } };
  assert.ok(validateSubmission(submission));
  assert.equal(validateSubmission({ review: { ...submission.review, sources: { ...base, movies, wine } } }).review.sources.wine.current.bottles, 2);
});
