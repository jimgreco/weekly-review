# Design principles: Weekly Review

Draft from `README.md`. This file is thin because the visual rules were not written down anywhere I could read; Jim should add them.

## The page and the email

- The email is a pointer: a private link to the full page. It carries no figures of its own that would sit in an inbox.
- The page reads top to bottom as prose with supporting numbers, in the order the narrative uses them.
- Commitments are actions on the page: accept or decline each one in place.

## Patterns

- Compare to something: each figure appears against last week or a multi-week average.
- Sections for sources that returned nothing are left out rather than shown empty.
- "Beyond the apps" is optional and appears only when the Mac step posted notes.
- Weather is context for the writing and is never shown.

## Rules

- No client-side framework; the server renders the page (`src/render.js`).
- Must read well on a phone, where the email link is opened.
