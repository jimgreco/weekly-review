---
name: verify
description: How to check a change to Weekly Review end to end. Use after any code change and before reporting work as done.
---

# Verify Weekly Review

A small Node site plus the CLI the Sunday routine uses (`src/cli.js`). There is no build step and no framework. The parts that break are the per-app contracts.

## 1. Fast checks

```bash
npm ci
npm test
```


## 2. Run it

```bash
LINK_SECRET=$(openssl rand -hex 32) DATA_DIR=/tmp/weekly-review PORT=8790 npm start   # http://127.0.0.1:8790
```
The server reads its environment, not a `.env` file; `.env.example` lists every variable. To post a review, also set `INGEST_TOKEN_SHA256` to the hex SHA-256 of a token you make up. Do not point a local run at the production apps' tokens unless the task is specifically about a live source.


## 3. Exercise the change

- Post a review to the local site with the ingest token and open its private link `/r/<week>?t=...`. The page renders, and the link without the token does not.
- If you changed a source, compare its output with `docs/weekly-summary-contract.md` and with the fixtures in `test/fixtures/`.
- If you changed commitments, accept and decline one on the page and confirm the stored state.
- Confirm the page and stored JSON show counts only for Journal and Reminders, never entry text or reminder titles.


## 4. Before you report done

- Tests pass.
- You opened the changed page in a browser.
- Any change to a source's shape is matched in the app that serves it and in `docs/weekly-summary-contract.md`. Say which apps need a matching change.

