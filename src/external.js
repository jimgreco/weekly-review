// Two sources that have no app of their own: the owner's Letterboxd diary
// (`movies`) and CellarTracker cellar (`wine`). The review site fetches them,
// keeps a copy under DATA_DIR/external, and answers the routine in the same
// envelope as the apps' weekly-summary endpoints (docs/weekly-summary-contract.md).
//
// They live on the site, not in the routine, for two reasons: the routine's
// cloud environment only reaches the owner's own hosts, and the CellarTracker
// export takes the account password in its query string, which must never be
// in a routine session. The routine reads both with the ingest token.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mean, round } from './stats.js';
import { addDays, weekRange } from './week.js';

export const EXTERNAL_APPS = ['movies', 'wine'];

const LETTERBOXD_TTL_MS = 30 * 60 * 1000;
// CellarTracker asks export clients to go easy; a collect with history asks
// for nine weeks in a row, and all of them are answered from one download.
const CELLARTRACKER_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20000;
const MAX_TEXT = 400;
const MAX_LISTED = 40;
const MAX_NOTE = 700;

const clip = (text, max = MAX_TEXT) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

// ---- Letterboxd: the public RSS feed of the diary ----

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function xmlField(item, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(item);
  if (!match) return null;
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(match[1]);
  return (cdata ? cdata[1] : decodeEntities(match[1])).trim();
}

// The description is HTML: a poster image, then either the review or a
// "Watched on …" line when there is none.
function reviewText(html) {
  if (!html) return null;
  // Strip tags until none are left, so a tag split around another one
  // ("<scr<b>ipt>") can't survive. The result is plain text and is escaped
  // again wherever it is shown.
  let stripped = html.replace(/<\/p>|<br\s*\/?>/gi, '\n');
  let before;
  do {
    before = stripped;
    stripped = stripped.replace(/<[^>]*>/g, '');
  } while (stripped !== before);
  const text = decodeEntities(stripped)
    .split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/^Watched on /.test(l) && l !== 'This review may contain spoilers.')
    .join(' ');
  return text ? clip(text) : null;
}

/** Diary entries in a Letterboxd RSS document. Lists and undated reviews are skipped. */
export function parseLetterboxdFeed(xml) {
  if (typeof xml !== 'string' || !/<rss[\s>]/.test(xml)) throw new Error('not an RSS feed');
  const entries = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const date = xmlField(item, 'letterboxd:watchedDate');
    const title = xmlField(item, 'letterboxd:filmTitle');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !title) continue;
    const year = Number(xmlField(item, 'letterboxd:filmYear'));
    const rating = Number(xmlField(item, 'letterboxd:memberRating'));
    entries.push({
      id: xmlField(item, 'guid') ?? `${date}:${title}`,
      date,
      title: clip(title, 200),
      year: Number.isInteger(year) && year > 0 ? year : null,
      rating: rating > 0 && rating <= 5 ? rating : null,
      rewatch: xmlField(item, 'letterboxd:rewatch') === 'Yes',
      liked: xmlField(item, 'letterboxd:memberLike') === 'Yes',
      review: reviewText(xmlField(item, 'description')),
    });
  }
  return entries;
}

const filmsIn = (entries, week) => entries.filter((e) => e.date >= week.start && e.date <= week.end)
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
const filmCounts = (films) => ({
  count: films.length,
  rewatches: films.filter((f) => f.rewatch).length,
  avgRating: round(mean(films.map((f) => f.rating)), 1),
});

export function summarizeMovies(entries, week, prev) {
  // The feed only holds the most recent entries, so a week before the oldest
  // one we have ever seen is unknown, not empty.
  const oldest = entries.reduce((min, e) => (!min || e.date < min ? e.date : min), null);
  if (oldest && week.end < oldest) return { status: 'out-of-range', oldestEntry: oldest };
  const films = filmsIn(entries, week);
  const before = filmsIn(entries, prev);
  return {
    status: 'ok',
    current: {
      ...filmCounts(films),
      liked: films.filter((f) => f.liked).length,
      reviews: films.filter((f) => f.review).length,
      films: films.slice(0, MAX_LISTED).map(({ id: _id, ...film }) => film),
    },
    previous: !oldest || prev.end < oldest ? null : filmCounts(before),
  };
}

// ---- CellarTracker: the account's CSV export (xlquery.asp) ----

/** RFC 4180-style CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

/** Rows as objects keyed by lower-cased header. Throws unless `required` columns exist. */
export function csvRecords(text, required) {
  const [header, ...rows] = parseCsv(text);
  const names = (header ?? []).map((h) => h.trim().toLowerCase());
  for (const name of required) {
    if (!names.includes(name.toLowerCase())) throw new Error('unexpected export (check the CellarTracker login)');
  }
  return rows.map((cells) => Object.fromEntries(names.map((name, i) => [name, (cells[i] ?? '').trim()])));
}

// Export dates follow the account's settings: 12/6/2026 for a US account, or ISO.
export function exportDate(value) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '');
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(value ?? '');
  if (!us || Number(us[1]) > 12 || Number(us[2]) > 31) return null;
  return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
}

const amount = (value) => {
  const n = Number(String(value ?? '').replace(/[$,\s]/g, ''));
  return value !== '' && value != null && Number.isFinite(n) ? round(n, 2) : null;
};
// CellarTracker writes a non-vintage wine as 1001.
const vintage = (value) => (/^\d{4}$/.test(value ?? '') && value !== '1001' ? Number(value) : null);
const first = (record, ...names) => names.map((n) => record[n]).find((v) => v) || null;

function wineFields(r) {
  return {
    // CellarTracker's id for the wine: matches a tasting note to a bottle. Never sent on.
    iwine: first(r, 'iwine'),
    wine: clip(first(r, 'wine') ?? 'Unknown wine', 200),
    vintage: vintage(r.vintage),
    color: first(r, 'color', 'type'),
    varietal: first(r, 'mastervarietal', 'varietal'),
    country: first(r, 'country'),
    region: first(r, 'region'),
  };
}

export function parseConsumed(csv) {
  return csvRecords(csv, ['Wine', 'Consumed']).flatMap((r) => {
    const date = exportDate(r.consumed);
    if (!date) return [];
    const note = first(r, 'consumptionnote');
    return [{ date, ...wineFields(r), size: first(r, 'size'), how: first(r, 'shorttype'), value: amount(r.value), note: note ? clip(note) : null }];
  });
}

export function parsePurchases(csv) {
  return csvRecords(csv, ['Wine', 'PurchaseDate']).flatMap((r) => {
    const date = exportDate(r.purchasedate);
    if (!date) return [];
    const quantity = amount(r.quantity);
    return [{ date, ...wineFields(r), quantity: quantity != null && quantity > 0 ? quantity : 1, price: amount(r.price), store: first(r, 'storename') }];
  });
}

const yes = (value) => /^(true|yes|1|-1)$/i.test(value ?? '');

/**
 * The account's own tasting notes: one per tasting, whether or not the bottle
 * came from the cellar (a wine drunk at a restaurant or a friend's has a note
 * and no Consumed row).
 */
export function parseTastingNotes(csv) {
  return csvRecords(csv, ['Wine', 'TastingDate']).flatMap((r) => {
    const date = exportDate(r.tastingdate);
    if (!date) return [];
    const score = amount(first(r, 'rating', 'score'));
    const text = first(r, 'tastingnotes', 'note', 'notes');
    return [{ date, ...wineFields(r), score: score != null && score >= 50 && score <= 100 ? score : null,
      liked: r.flikeit === '' || r.flikeit == null ? null : yes(r.flikeit), note: text ? clip(text, MAX_NOTE) : null }];
  });
}

const inWeek = (rows, week) => rows.filter((r) => r.date >= week.start && r.date <= week.end)
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
const total = (values) => (values.some((v) => v != null) ? round(values.reduce((sum, v) => sum + (v ?? 0), 0), 2) : null);

const withoutId = ({ iwine: _iwine, ...row }) => row;

// `notes` is null when the tasting-notes export couldn't be read: unknown, not none.
function wineWeek({ consumed, purchases, notes = null }, week) {
  const bottles = inWeek(consumed, week);
  const bought = inWeek(purchases, week);
  const cellar = new Set(bottles.map((b) => b.iwine).filter(Boolean));
  const tasted = notes && inWeek(notes, week).map((n) => ({ ...n, fromCellar: Boolean(n.iwine) && cellar.has(n.iwine) }));
  const byColor = {};
  for (const b of bottles) byColor[b.color ?? 'Other'] = (byColor[b.color ?? 'Other'] ?? 0) + 1;
  return {
    bottles: bottles.length,
    value: total(bottles.map((b) => b.value)),
    byColor,
    purchasedBottles: bought.reduce((n, p) => n + p.quantity, 0),
    purchaseSpend: total(bought.map((p) => (p.price == null ? null : p.price * p.quantity))),
    tastingNotes: tasted ? tasted.length : null,
    // Wines he wrote up that didn't come out of the cellar that week.
    tastedElsewhere: tasted ? tasted.filter((n) => !n.fromCellar).length : null,
    wines: bottles.slice(0, MAX_LISTED).map(withoutId),
    purchases: bought.slice(0, MAX_LISTED).map(withoutId),
    notes: tasted ? tasted.slice(0, MAX_LISTED).map(withoutId) : null,
  };
}

export function summarizeWine(data, week, prev) {
  const { wines: _w, purchases: _p, notes: _n, byColor: _c, ...previous } = wineWeek(data, prev);
  return { status: 'ok', current: wineWeek(data, week), previous };
}

// ---- Fetching and the copy on disk ----

function createCache(file, ttlMs, download, now, usable = () => true) {
  let pending = null;
  const read = async () => {
    try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
  };
  const refresh = async (stored) => {
    const fresh = { fetchedAt: new Date(now()).toISOString(), ...(await download(stored)) };
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(`${file}.tmp`, JSON.stringify(fresh), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    return fresh;
  };
  /** The stored copy if it is fresh; else a new download; else the stale copy, flagged. */
  return async () => {
    const stored = await read();
    if (stored && usable(stored) && now() - Date.parse(stored.fetchedAt) < ttlMs) return { data: stored, stale: false };
    pending ??= refresh(stored).finally(() => { pending = null; });
    try {
      return { data: await pending, stale: false };
    } catch (error) {
      if (stored) return { data: stored, stale: true };
      throw error;
    }
  };
}

// Never put the request URL in an error: CellarTracker's carries the password.
async function download(fetchImpl, url, what) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { 'User-Agent': 'weekly-review/1 (personal weekly summary)', Accept: '*/*' },
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`${what}: ${error.name === 'TimeoutError' ? 'timed out' : 'request failed'}`);
  }
  if (!response.ok) throw new Error(`${what}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

// The export is Windows-1252 unless it says otherwise; valid UTF-8 is kept as is.
function decodeExport(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export function createExternalSources(config, { fetchImpl = fetch, now = Date.now } = {}) {
  const dir = path.resolve(config.dataDir || './data', 'external');
  const user = config.letterboxdUser;
  const ct = { user: config.cellartrackerUser, password: config.cellartrackerPassword };

  const movies = createCache(path.join(dir, 'letterboxd.json'), LETTERBOXD_TTL_MS, async (stored) => {
    const xml = (await download(fetchImpl, `https://letterboxd.com/${encodeURIComponent(user)}/rss/`, 'Letterboxd')).toString('utf8');
    // The feed is a rolling window, so keep every entry ever seen. An entry
    // edited on Letterboxd replaces its earlier copy; a deleted one stays.
    const merged = new Map((stored?.user === user ? stored.entries : []).map((e) => [e.id, e]));
    for (const entry of parseLetterboxdFeed(xml)) merged.set(entry.id, entry);
    return { user, entries: [...merged.values()] };
  }, now);

  const wine = createCache(path.join(dir, 'cellartracker.json'), CELLARTRACKER_TTL_MS, async () => {
    const table = async (name) => {
      const query = new URLSearchParams({ User: ct.user, Password: ct.password, Format: 'csv', Table: name });
      return decodeExport(await download(fetchImpl, `https://www.cellartracker.com/xlquery.asp?${query}`, 'CellarTracker'));
    };
    const consumed = parseConsumed(await table('Consumed'));
    const purchases = parsePurchases(await table('Purchase'));
    // Tasting notes are an extra: if that table can't be read, the bottles still go out.
    let notes = null;
    try {
      notes = parseTastingNotes(await table('Notes'));
    } catch (error) {
      console.error(`[external] wine tasting notes: ${error.message}`);
    }
    return { user: ct.user, consumed, purchases, notes };
  // A copy made before tasting notes were read is downloaded again.
  }, now, (stored) => 'notes' in stored);

  /** One source's `data` for the week starting `monday`; never throws. */
  return async (app, monday) => {
    const week = weekRange(monday);
    const prev = weekRange(addDays(monday, -7));
    try {
      if (app === 'movies') {
        if (!user) return { status: 'disabled' };
        const { data, stale } = await movies();
        return { ...summarizeMovies(data.entries, week, prev), fetchedAt: data.fetchedAt, stale };
      }
      if (!ct.user || !ct.password) return { status: 'disabled' };
      const { data, stale } = await wine();
      return { ...summarizeWine(data, week, prev), fetchedAt: data.fetchedAt, stale };
    } catch (error) {
      console.error(`[external] ${app}: ${error.message}`);
      return { status: 'error', error: error.message.slice(0, 120) };
    }
  };
}
