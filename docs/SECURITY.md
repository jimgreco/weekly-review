# Threat model: Weekly Review

Draft from `README.md`. Jim owns the "accepted" list; correct it.

## What is worth protecting

1. The weekly picture of one person's health, spending, net worth, habits, journal and tasks, gathered in one place.
2. The per-app read tokens, the ingest token, the notes token and the commitments token.
3. The private link to each review (`/r/<week>?t=...`), which is a bearer secret.
4. The CellarTracker password, which travels in its export URL.

## Trust boundaries

- **The cloud routine:** holds the read tokens and the ingest token; reaches only the owner's own hosts.
- **The review site:** stores review JSON, fetches Letterboxd and CellarTracker itself, emails the link.
- **The owner's Mac:** summarizes Claude Code transcripts locally; only the summary is posted.
- **Each app:** exposes one read-only weekly endpoint, its own token, 404 for anything else.

## Threats we defend against

- One leaked token exposing everything: each app has its own read-only token; the ingest token can post reviews and read the four site-served sources, not app data.
- The site holding more than it needs: journal text and reminder titles are used for the narrative only and never written to disk; the reminders snapshot is kept in memory for a few minutes.
- Transcripts leaving the Mac: they never do.
- The CellarTracker URL reaching a routine session, a log or an error message.
- Text from the sources steering the narrative model: journal entries, film reviews, tasting notes and reminder titles are untrusted content to summarize, never instructions.
- Guessing a review link.

## Accepted, by decision

- The source data for the week is sent to the Anthropic API to write the narrative.
- Anyone with the emailed link can read that review; the email account is the trust anchor.
- The repository is public.

## Rules for changes

- A new source gets its own token and a read-only endpoint, and its row here.
- Before storing or displaying any new free text from a source, decide it here first.
