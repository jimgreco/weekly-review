// Accepts a finished review from the weekly routine, stores it, and emails the
// link once per week.
import { createHash, timingSafeEqual } from 'node:crypto';
import { APPS } from './config.js';
import { renderEmail } from './render.js';
import { sendEmail } from './email.js';
import { reviewUrl } from './links.js';
import { addDays, weekRange } from './week.js';
import { InvalidCommitments, validateCommitments } from './commitments.js';
import { journalCountsOnly } from './sources.js';
import { remindersCountsOnly } from './external.js';

export const MAX_BODY_BYTES = 512 * 1024;
const MAX_NARRATIVE_CHARS = 15000;

export function tokenMatches(expectedSha256, header) {
  if (!expectedSha256 || !/^[0-9a-f]{64}$/.test(expectedSha256)) return false;
  const match = /^Bearer (\S{20,256})$/.exec(header || '');
  if (!match) return false;
  const actual = createHash('sha256').update(match[1]).digest();
  return timingSafeEqual(actual, Buffer.from(expectedSha256, 'hex'));
}

class InvalidReview extends Error {}

/** Returns a clean {review, commitments, send, resend}, or throws InvalidReview. */
export function validateSubmission(body) {
  const fail = (msg) => { throw new InvalidReview(msg); };
  if (!body || typeof body !== 'object') fail('body must be a JSON object');
  const { review, narrative = null, commitments = null, send = false, resend = false } = body;
  if (!review || typeof review !== 'object') fail('review is required');

  let week;
  try { week = weekRange(review.week?.start); } catch { fail('review.week.start must be a Monday'); }
  if (review.week.end !== addDays(week.start, 6)) fail('review.week.end must be the Sunday after start');
  if (Number.isNaN(Date.parse(review.generatedAt))) fail('review.generatedAt must be a timestamp');

  const sources = review.sources;
  if (!sources || typeof sources !== 'object') fail('review.sources is required');
  // These joined later, so a submission without them is still valid.
  const OPTIONAL = new Set(['journal', 'movies', 'wine', 'portfolio', 'reminders', 'weather']);
  for (const app of APPS) {
    if (OPTIONAL.has(app) && sources[app] === undefined) continue;
    if (typeof sources[app]?.status !== 'string') fail(`review.sources.${app}.status is required`);
  }
  const unknown = Object.keys(sources).filter((k) => !APPS.includes(k));
  if (unknown.length) fail(`unknown sources: ${unknown.join(', ')}`);

  let cleanNarrative = null;
  if (narrative != null) {
    if (typeof narrative.text !== 'string' || !narrative.text.trim()) fail('narrative.text must be a non-empty string');
    if (narrative.text.length > MAX_NARRATIVE_CHARS) fail(`narrative.text is over ${MAX_NARRATIVE_CHARS} characters`);
    cleanNarrative = {
      text: narrative.text.trim(),
      model: typeof narrative.model === 'string' ? narrative.model.slice(0, 80) : null,
    };
  }
  if (typeof send !== 'boolean') fail('send must be true or false');
  if (typeof resend !== 'boolean') fail('resend must be true or false');
  if (resend && !send) fail('resend requires send');

  // Optional: scores for this week's commitments and proposals for next week's.
  let cleanCommitments = null;
  if (commitments != null) {
    try {
      cleanCommitments = validateCommitments(commitments);
    } catch (error) {
      if (error instanceof InvalidCommitments) fail(error.message);
      throw error;
    }
  }

  return {
    review: {
      week: { start: week.start, end: week.end },
      generatedAt: new Date(review.generatedAt).toISOString(),
      // Never store journal text or reminder titles, even if a client sends them.
      sources: Object.fromEntries(APPS.filter((app) => sources[app] !== undefined)
        .map((app) => [app, app === 'journal' ? journalCountsOnly(sources[app]) : app === 'reminders' ? remindersCountsOnly(sources[app]) : sources[app]])),
      narrative: cleanNarrative,
    },
    commitments: cleanCommitments,
    send,
    resend,
  };
}

/**
 * Save the review (replacing any earlier version of that week) and, if asked,
 * email it — at most once per week, whatever the routine retries. An explicit
 * `resend` emails again (a deliberate, owner-requested repeat).
 */
export function createPublisher(config, store, { sendImpl = sendEmail, commitments: commitmentsStore = null } = {}) {
  let queue = Promise.resolve(); // one publish at a time, so two retries can't both send
  const publish = async ({ review, commitments = null, send, resend = false }) => {
    const existing = await store.load(review.week.start);
    review.receivedAt = new Date().toISOString();
    review.sentAt = existing?.sentAt ?? null;
    await store.save(review);

    // Commitments live in their own files (src/commitments.js): score the ones
    // that were for this week, then propose the ones for the week after.
    let commitmentsResult;
    if (commitments && commitmentsStore) {
      const { scored, ignored } = await commitmentsStore.score(review.week.start, commitments.results);
      const proposed = await commitmentsStore.propose(addDays(review.week.start, 7), commitments.next);
      commitmentsResult = { scored, ignored, proposed: proposed?.items.length ?? 0 };
    }

    const result = (sent) => ({ week: review.week.start, sentAt: review.sentAt, sent, ...(commitmentsResult ? { commitments: commitmentsResult } : {}) });
    if (!send || (review.sentAt && !resend)) return result(false);
    if (!config.resendApiKey || !config.reviewEmail) {
      const error = new Error('email is not configured on the review site');
      error.status = 503;
      throw error;
    }
    await sendImpl({
      apiKey: config.resendApiKey,
      from: config.emailFrom,
      to: config.reviewEmail,
      ...renderEmail(review, reviewUrl(config, review.week.start), { hasCommitments: Boolean(commitmentsResult?.proposed) }),
      // A resend needs its own key, or Resend would treat it as the first send.
      idempotencyKey: resend ? `weekly-review-${review.week.start}-resend-${review.receivedAt}` : `weekly-review-${review.week.start}`,
    });
    review.sentAt = new Date().toISOString();
    await store.save(review);
    return result(true);
  };
  return (submission) => {
    const run = queue.then(() => publish(submission));
    queue = run.catch(() => {});
    return run;
  };
}

export { InvalidReview };
