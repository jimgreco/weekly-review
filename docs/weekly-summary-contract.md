# Weekly summary endpoint contract

Each app (Macrovana, Rep Mix Burn, Spending, Ritual Cue, Week of Us, Journal, Portfolio) exposes one read-only endpoint. The weekly-review routine calls all seven every Sunday evening, then writes the analysis.

## Request

```
GET /api/weekly-summary?week=YYYY-MM-DD
Authorization: Bearer <token>
```

- `week` must be a valid calendar date that is a **Monday**. Anything else returns `400 {"error":"week must be a Monday (YYYY-MM-DD)"}`.
- The week covers Monday through Sunday. `prev` is the Monday 7 days earlier, `next` the Monday 7 days later. Every date is a plain local date. No instants are compared across timezones, except where an app already converts timestamps to the user's local day (Macrovana's `consumed_at` does).

## Auth

The app reads two environment variables:

| Variable | Meaning |
|---|---|
| `WEEKLY_SUMMARY_TOKEN_SHA256` | Lowercase hex SHA-256 of the bearer token. The plaintext token is never stored in the app. |
| `WEEKLY_SUMMARY_EMAIL` | Whose data the endpoint reports, matched case-insensitively. The token cannot choose a different user. |

- If either variable is unset or empty, the endpoint returns **404**, as if the route does not exist.
- A missing or wrong token also returns **404**. Hash the presented token with SHA-256 and compare it to the stored hash with a constant-time comparison.
- The token is checked **only** on this route, before or instead of the app's normal session or bearer auth. It must never be accepted anywhere else, and the app's normal user tokens must not be accepted on this route.
- Apply the app's rate limiter to this route where one exists.

## Read-only

The handler performs reads only:

- No inserts, updates or deletes.
- No `last_used_at` touches.
- No seeding, carry-over or materialization side effects.
- No audit-log writes.

Where the app has a read path (`store.read()`, a plain `SELECT`), use it.

## Response

```
200 Content-Type: application/json, Cache-Control: no-store
{
  "version": 1,
  "app": "macros" | "workouts" | "spending" | "checklist" | "planner" | "journal" | "portfolio",
  "week": {"start": "2026-11-02", "end": "2026-11-08"},
  "generatedAt": "<ISO-8601>",
  "data": { ... }
}
```

`data` is **exactly** the object the matching module of weekly-review's earlier direct-database version returned: same keys, nesting, rounding and status values (`ok`, `no-account`, ...). Those modules are at commit `14eada5`, `src/sources/*.js`. Each app's port is now the authoritative version. `src/render.js` here reads these shapes.

| App | Spec |
|---|---|
| macros | `src/sources/macros.js` → `collectMacros` |
| workouts | `src/sources/workouts.js` → `collectWorkouts` |
| spending | `src/sources/spending.js` → `collectSpending` |
| checklist | `src/sources/checklist.js` → `collectChecklist` |
| planner | `src/sources/planner.js` → `collectPlanner` |
| journal | `jimgreco/journal` README, "Weekly summary" (new; no earlier direct-database version) |
| portfolio | `jimgreco/portfolio_tracker` `webapp/app.py` → `weekly_summary_data` (new; no earlier direct-database version) |

- **Macrovana:** `sleepScore`, `readinessScore`, `avgSteps` and `change.sleepScore` are always `null`, and `oura_documents` is never read. Oura's API agreement forbids passing Oura data, or values derived from it, to any AI/ML model, and the routine hands this payload to Claude. See macros `AGENTS.md`.
- **Macrovana sleep (additive, 2026-11):** `current/previous.sleepNights` (nights with logged sleep) and `avgSleepHours` (mean hours on those nights, 1 dp), plus `change.avgSleepHours`. They come only from live `sleep_entries` with source `healthkit` or `manual` and no Oura document link: Apple Health and manual sleep, which Macrovana already treats as AI-eligible. When direct Oura is connected, Macrovana drops Oura-app sleep that arrives through Apple Health, so these reflect other sources (Apple Watch, manual) unless Oura is disconnected.
- **Macrovana alcohol estimate (additive, 2026-12):** `current/previous.alcohol` = `{days, drinks, kcal}`, each day's `alcoholKcal`, and `change.alcoholKcal`. For logged entries whose name reads as an alcoholic drink, the calories that protein, carbs and fat do not account for (20 kcal or more per entry). An estimate and a floor: a drink inside a meal's name, or not logged, is not counted.
- **Macrovana Apple Health metrics (additive, 2026-11):** `current/previous.health` = `{ daysWithData, avgSteps, avgActiveEnergyKcal, avgExerciseMinutes, avgRestingHeartRate, avgHrvMs, latestVo2Max, avgDistanceMiles, avgFlightsClimbed, avgWalkingSpeedMph, avgHeartRateBpm, avgLowestHeartRateBpm, avgRespiratoryRate, avgOxygenSaturationPct }` from Apple Health daily values (`health_daily_metrics`, source `healthkit`), plus `change.health = { avgSteps, avgRestingHeartRate, avgHrvMs, avgDistanceMiles, avgHeartRateBpm }`. `health` is null when the account hasn't turned on Activity/Heart read access. The top-level `avgSteps` stays the always-null Oura slot.
- **Portfolio:** `data` = `{status: "ok", asOf, partialWeek, current, previous, monthToDate, quality}`. `asOf` is the week's Sunday, or today for a week in progress (`partialWeek: true`). `current`, `previous` and `monthToDate` are each `{since, netWorth, change, changePct, netWorthChange, deposits, accountsAddedOrClosed, market, income}`: from the close of `since` (the Sunday before the week, the Sunday before that, the last day of the previous month), `netWorthChange` is the change in the total and `change = netWorthChange - accountsAddedOrClosed` is the gain: an account added in the period counts from its value when added, one closed counts to its value when closed. `changePct` is `change` over net worth at `since`, and `market = change - deposits`. (Weeks stored before `netWorthChange` existed have `change` including `accountsAddedOrClosed` and `market = change - deposits - accountsAddedOrClosed`.) `current` also has `assets`, `liabilities`, `byCategory` and `byAssetClass` (`[{name, value, change}]`) and `movers` (up to 8 accounts by absolute change, each change on the same since-added rule: `{name, institution, category, source: "plaid" | "manual", value, change}`). `quality` = `{accounts, manualAccounts, manualSharePct, staleManual, staleLinked, staleValue, connectionProblems}`: a manual account is stale after 35 days without a recorded value, a linked one after 3 days without a sync (`[{name, institution, category, value, lastValued, daysOld}]`). A week before the first recorded value, or in the future, is `{status: "no-data", firstDay}`.
- **Portfolio index tracking (additive, 2026-12):** a manual account may follow a ticker from a reference date; from its latest recorded value on, every figure above uses the daily estimate `recorded value × close(day) / close(reference date)` (dividend-adjusted closes). `quality.indexTracked` = `[{name, institution, category, value, lastValued, daysOld, ticker, referenceDate, recordedValue, priceAsOf}]` (up to 12, largest first; `lastValued`/`daysOld` describe the recorded value). Such an account is left out of `staleManual` while its latest close is at most 5 days old.
- Rounding follows `src/stats.js`: `round(v, d) = Math.round(v * 10**d) / 10**d`, which rounds half up and is not banker's rounding. Python ports must reproduce this.
- When the user is unknown, `data` is `{"status": "no-account"}` with HTTP 200. That way a misconfigured email shows up in the review instead of looking like an outage.
- Internal errors return `500 {"error":"internal"}`, with no stack traces or SQL in the body.

## Sources served by the review site

`movies` (Letterboxd), `wine` (CellarTracker), `reminders` (the iPhone's snapshot, held by Task Sidekick) and `weather` (Open-Meteo) have no weekly-summary endpoint of their own. The review site answers for them at `GET /api/sources/<movies|wine|reminders|weather>/weekly-summary?week=YYYY-MM-DD`, with the **ingest** token and the same 404, 400 and envelope rules as above. `src/external.js` is the spec.

- **movies** `data`: `{status: "ok", current: {count, rewatches, avgRating, liked, reviews, films: [{date, title, year, rating, rewatch, liked, review}]}, previous: {count, rewatches, avgRating} | null, fetchedAt, stale}`. Dates are Letterboxd's watched dates. `review` is the first 400 characters, or null. A week that ends before the oldest diary entry the site has seen is `{status: "out-of-range", oldestEntry}`.
- **wine** `data`: `{status: "ok", current: {bottles, value, byColor, purchasedBottles, purchaseSpend, wines: [{date, wine, vintage, color, varietal, country, region, size, how, value, note}], purchases: [{date, wine, vintage, color, varietal, country, region, quantity, price, store}], tastingNotes, tastedElsewhere, notes: [{date, wine, vintage, color, varietal, country, region, score, liked, note, fromCellar}]}, previous: {bottles, value, purchasedBottles, purchaseSpend, tastingNotes, tastedElsewhere}, fetchedAt, stale}`. It reads the `Consumed`, `Purchase` and `Notes` tables of CellarTracker's CSV export; a non-vintage wine has `vintage: null`. `notes` are the owner's own tasting notes dated in the week (text cut at 700 characters); `fromCellar` is false when no bottle of that wine was consumed from the cellar that week, and `tastedElsewhere` counts those. If the `Notes` table can't be read, `notes`, `tastingNotes` and `tastedElsewhere` are null and the rest is unaffected.
- **reminders** `data`: `{status: "ok", reportedAt, current: {completed, added, completedLate, byList, completedItems: [{title, list, completedOn, due}]}, previous: {completed, added} | null, open: {asOf, count, withDueDate, overdue, oldestOverdueDays, dueThisWeek, overdueItems: [{title, list, due, daysOverdue}], dueItems: [{title, list, due}]} | null}`. Days are in the time zone the phone reported. `open` is set only for the week the snapshot was taken in. A week the 30-day snapshot does not fully cover is `{status: "out-of-range", oldestDay}`; no snapshot yet, or a week after it, is `{status: "no-data"}`. `completedItems`, `overdueItems` and `dueItems` are dropped before a review is stored and from the history weeks.
- **weather** `data`: `{status: "ok", places: [{name, avgHigh, avgLow, wetDays, days: [{date, high, low, precipIn, sky}]}]}`, in Fahrenheit and inches, from Open-Meteo for the places in the site's `WEATHER_PLACES`; days after today are left out. Context for the narrative only: it has no section on the page and no line in the email.
- `stale: true` means the download failed and the figures come from the copy made at `fetchedAt`. With no copy at all, `data` is `{status: "error", error}`; with the site's settings unset it is `{status: "disabled"}`.

## Deployment notes

- The two variables are added to the app's production environment by the owner. Until then the route is a 404, so shipping the code is inert.
- Generate the token with `openssl rand -base64 32 | tr -d '=+/' | cut -c1-40`. Set `WEEKLY_SUMMARY_TOKEN_SHA256=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)` in the app, and store `$TOKEN` only in the routine's environment.

## Check-in evidence (Macrovana and Rep, Mix, Burn only)

```
GET /api/checkin-evidence?start=YYYY-MM-DD&end=YYYY-MM-DD
Authorization: Bearer <the same weekly-summary token>
```

The detailed companion used by the Saturday check-in routine (`routine/CHECKIN.md`, `node src/cli.js evidence`). It deliberately accepts the **same token and env vars** as `weekly-summary` (`WEEKLY_SUMMARY_TOKEN_SHA256`, `WEEKLY_SUMMARY_EMAIL`), with the same 404 rules, constant-time check and rate limiter, so the cloud environment's existing network secret for each host covers it. The token opens these two read-only routes and nothing else.

- `start` <= `end`, 1–31 calendar days inclusive; otherwise `400`. Longer ranges are split by the caller.
- Read-only, like `weekly-summary`. Unknown user: `data = {"status": "no-account"}`.
- Response: `{version: 1, app, range: {start, end}, timezone, generatedAt, data}` with `Cache-Control: no-store`.
- **macros** `data`: `entries` (per food entry with macros, `consumed_at`, `localDate`, meal), `nutritionDays` (`complete`/`partial`; a missing day is unknown), `macroTargets` and `weightTargets` (full history up to `end`), `weights`, `waists`, `checkins` (notes), `photos` (metadata only, never keys or URLs), `sleep` (Apple Health and manual only: `localDate`, `logged_at`, `durationHours`, `wakeUps`, `source`). Never reads `oura_documents`; rows whose provenance mentions Oura are excluded. More than 5,000 rows of a kind is `500 {"error":"too-many-rows"}`: request a shorter range.
- **workouts** `data`: `logs` (each with its day in the user's timezone by `startTime`, `status`, `notes`, `exerciseItems` with setup profile and raw sets, and the immutable historical `prescription`) and `programs` (schedule and phases). Only projected fields; raw entered loads, side reps and null RIR are kept as stored; no computed totals or 1RM. Deleted and imported/provider logs are excluded.
