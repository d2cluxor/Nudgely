/**
 * Reviews collected in WhatsApp (BUILD-PLAN G8). Pure rules; the database side is in
 * packages/db/src/reviews.ts.
 *
 * - Ask N days after the parcel is delivered: a list with 1–5 stars (WhatsApp allows at most three
 *   reply buttons, so five stars go in a list), or one of the brand's Forms. Outside the 24-hour
 *   window the brand's approved template goes first; tapping any of its buttons opens the window
 *   (and a star button counts as the rating).
 * - After the stars we ask for a few words and an optional photo, sent as a normal WhatsApp
 *   message and photo. SKIP ends it.
 * - Every review is kept and, when the brand switches publishing on, every review goes to
 *   Judge.me: there is no setting to hold back low ratings (review gating is not allowed in the
 *   US, and India's IS 19000:2022 says not to suppress negative reviews). Low ratings (1–2) also
 *   open a follow-up in the inbox.
 * - Judge.me: `POST https://judge.me/api/v1/reviews` with `shop_domain`, `platform=shopify` and
 *   the private API token. API reviews cannot be marked verified or deleted through the API, and
 *   there is no idempotency key, so we dedupe on our side by order line (one review per line).
 */
import { INTERACTIVE_LIMITS, type InteractiveMessage } from './interactive';

export const REVIEW_DELAY_DAYS = { min: 1, max: 60, default: 5 } as const;
/** How long a request stays open for a rating, and the text/photo step after it. */
export const REVIEW_REQUEST_TTL_DAYS = 7;
export const REVIEW_DETAILS_TTL_HOURS = 24;
/** Photos that arrive this long after the text still join the review before it is pushed. */
export const REVIEW_PHOTO_GRACE_MINUTES = 10;
export const REVIEW_MAX_PHOTOS = 5;
export const REVIEW_BODY_MAX = 2000;
export const REVIEW_REWARD_CODE_MAX = 40;
export const REVIEW_REWARD_MESSAGE_MAX = 500;
/** Signed photo links Judge.me fetches: long enough for its import, not forever. */
export const REVIEW_PHOTO_LINK_TTL_HOURS = 72;

export type ReviewAskMode = 'buttons' | 'form';
export type ReviewRewardMode = 'none' | 'static' | 'unique';
export const REVIEW_REWARD_LABELS: Record<ReviewRewardMode, string> = {
  none: 'No reward',
  static: 'The same discount code for everyone',
  unique: 'A unique code per review (from a discount code pool)',
};

export interface ReviewSettings {
  enabled: boolean;
  delayDays: number;
  askMode: ReviewAskMode;
  formId: string | null;
  templateId: string | null;
  /** Send every review to Judge.me (all of them, or none: there is no rating filter). */
  publishToJudgeme: boolean;
  lowRatingFollowup: boolean;
  rewardMode: ReviewRewardMode;
  rewardCode: string | null;
  rewardMessage: string | null;
  /** G2 discount code pool for `unique` rewards (filled by the pool's own module). */
  rewardPoolId: string | null;
}

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = {
  enabled: false,
  delayDays: REVIEW_DELAY_DAYS.default,
  askMode: 'buttons',
  formId: null,
  templateId: null,
  publishToJudgeme: false,
  lowRatingFollowup: true,
  rewardMode: 'none',
  rewardCode: null,
  rewardMessage: null,
  rewardPoolId: null,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;

/** Problems a person can fix, in plain words; empty when the settings can be saved. */
export function reviewSettingsProblems(s: ReviewSettings): string[] {
  const p: string[] = [];
  if (
    !Number.isInteger(s.delayDays) ||
    s.delayDays < REVIEW_DELAY_DAYS.min ||
    s.delayDays > REVIEW_DELAY_DAYS.max
  )
    p.push(
      `Ask between ${REVIEW_DELAY_DAYS.min} and ${REVIEW_DELAY_DAYS.max} days after delivery.`,
    );
  if (s.askMode === 'form' && !(s.formId && UUID_RE.test(s.formId)))
    p.push('Choose the form that asks for the review, or ask with star buttons.');
  if (s.templateId && !UUID_RE.test(s.templateId)) p.push('Choose an approved template.');
  if (s.rewardMode === 'static' && !(s.rewardCode && CODE_RE.test(s.rewardCode.trim())))
    p.push('Type the discount code (3–40 letters, digits, - or _).');
  if (s.rewardMode === 'unique' && !(s.rewardPoolId && UUID_RE.test(s.rewardPoolId)))
    p.push('Choose the discount code pool the unique codes come from.');
  if ((s.rewardMessage ?? '').length > REVIEW_REWARD_MESSAGE_MAX)
    p.push(`Keep the reward message under ${REVIEW_REWARD_MESSAGE_MAX} characters.`);
  return p;
}

/** When to ask: N days after delivery, at 11:00 IST or later that day (not at night). */
export function reviewDueAt(deliveredAt: Date, delayDays: number): Date {
  const t = new Date(deliveredAt.getTime() + delayDays * 86_400_000);
  // IST = UTC+5:30. Move anything before 11:00 IST to 11:00 IST, after 20:00 to next day 11:00.
  const ist = new Date(t.getTime() + 330 * 60_000);
  const h = ist.getUTCHours();
  const day = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  const at11 = day + 11 * 3_600_000 - 330 * 60_000;
  if (h < 11) return new Date(at11);
  if (h >= 20) return new Date(at11 + 86_400_000);
  return t;
}

export const isLowRating = (rating: number) => rating >= 1 && rating <= 2;

export const STAR_TEXT = (n: number) => '⭐'.repeat(Math.min(Math.max(Math.round(n), 0), 5));

const STAR_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  chaar: 4,
  paanch: 5,
  panch: 5,
};

/**
 * The rating a tapped button or typed reply means: "5", "5 stars", "⭐⭐⭐⭐", "★★★", "four".
 * Null when it is not clearly one rating.
 */
export function parseRating(text: string | null | undefined): number | null {
  const t = (text ?? '').trim().toLowerCase();
  if (!t || t.length > 40) return null;
  const stars = [...t].filter((c) => c === '⭐' || c === '★' || c === '🌟').length;
  const rest = t.replace(/(?:⭐|★|🌟|\uFE0F|\s)/gu, '').replace(/stars?|rating|\/5|out of5/g, '');
  if (stars >= 1 && stars <= 5 && (rest === '' || rest === String(stars))) return stars;
  const m = /^(?:rate\s*)?([1-5])(?:\s*(?:\/\s*5|stars?|star|⭐|★))?\.?$/u.exec(t);
  if (m) return Number(m[1]);
  const w = t.replace(/\s*stars?$/, '');
  return STAR_WORDS[w] ?? null;
}

/** "Skip", "no", "nothing more": end the text/photo step without words. */
export function isSkipReply(text: string | null | undefined): boolean {
  const t = (text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  return ['skip', 'no', 'nope', 'nothing', 'no thanks', 'done', 'nahi', 'na', 'none'].includes(t);
}

// ---------------------------------------------------------------------------
// Button payloads: `rv1.<request short id>.<rating>.<mac>`
// ---------------------------------------------------------------------------
export function reviewButtonPayload(shortId: string, rating: number, mac: string): string {
  return `rv1.${shortId}.${rating}.${mac}`;
}

export function parseReviewPayload(
  payload: string | null | undefined,
): { shortId: string; rating: number; mac: string } | null {
  const m = /^rv1\.([0-9a-f]{10})\.([1-5])\.([0-9a-f]{6})$/.exec(payload ?? '');
  return m ? { shortId: m[1]!, rating: Number(m[2]), mac: m[3]! } : null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The star list (five rows, best first). `mac(rating)` signs each row's payload. */
export function starListMessage(
  input: { productTitle: string | null; shopName: string; firstName?: string | null },
  shortId: string,
  mac: (rating: number) => string,
): InteractiveMessage {
  const product = input.productTitle?.trim() || 'your order';
  const hi = input.firstName?.trim() ? `Hi ${input.firstName.trim()}! ` : '';
  const labels: Record<number, string> = {
    5: 'Loved it',
    4: 'Liked it',
    3: 'It was okay',
    2: 'Not great',
    1: 'Did not like it',
  };
  return {
    kind: 'list',
    body: clip(
      `${hi}How do you like ${product}? Tap to rate it from 1 to 5 stars. Every review is shared as written, good or bad.`,
      INTERACTIVE_LIMITS.body,
    ),
    footer: clip(input.shopName || 'Thank you', INTERACTIVE_LIMITS.footer),
    button: 'Rate it',
    sections: [
      {
        title: 'Your rating',
        rows: [5, 4, 3, 2, 1].map((n) => ({
          id: reviewButtonPayload(shortId, n, mac(n)),
          title: `${STAR_TEXT(n)} ${n}`,
          description: labels[n],
        })),
      },
    ],
  };
}

export function detailsPrompt(rating: number): string {
  return rating >= 4
    ? `Thank you for the ${rating} stars! Tell us in a few words what you liked. You can also send a photo of it. Reply SKIP if you'd rather not.`
    : `Thank you for telling us (${rating} ${rating === 1 ? 'star' : 'stars'}). What went wrong? A few words help us fix it, and you can send a photo too. Reply SKIP if you'd rather not.`;
}

export function thankYouText(
  rating: number,
  reward: { code: string; message: string | null } | null,
  lowFollowup: boolean,
): string {
  const base =
    isLowRating(rating) && lowFollowup
      ? 'Thank you for your review. Someone from our team will message you here to help.'
      : 'Thank you for your review!';
  if (!reward) return base;
  const msg = reward.message?.trim() || 'Here is a discount code for your next order:';
  return `${base}\n\n${msg} ${reward.code}`;
}

// ---------------------------------------------------------------------------
// Forms (Flows): answers keyed "rating" and "review"/"comments"
// ---------------------------------------------------------------------------
export function reviewFromFormAnswers(
  answers: Array<{ key: string; label: string; text: string }>,
): { rating: number | null; body: string | null } {
  let rating: number | null = null;
  let body: string | null = null;
  for (const a of answers) {
    const k = `${a.key} ${a.label}`.toLowerCase();
    if (rating === null && /rating|stars?|rate/.test(k)) rating = parseRating(a.text);
    else if (body === null && /review|comment|feedback|tell us|words|experience/.test(k))
      body = a.text.trim().slice(0, REVIEW_BODY_MAX) || null;
  }
  if (rating === null)
    for (const a of answers) {
      const r = parseRating(a.text);
      if (r !== null) {
        rating = r;
        break;
      }
    }
  return { rating, body };
}

// ---------------------------------------------------------------------------
// Dedupe and Judge.me
// ---------------------------------------------------------------------------
/** One review per order line: the line's Shopify id, else order + product. */
export function reviewLineKey(input: {
  orderId: string;
  lineExternalId?: string | null;
  productId?: string | null;
}): string {
  if (input.lineExternalId) return `line:${input.lineExternalId}`;
  return `order:${input.orderId}:${input.productId ?? 'none'}`;
}

export interface JudgeMeReviewInput {
  shopDomain: string;
  productExternalId: string;
  name: string;
  email: string;
  rating: number;
  title?: string | null;
  body?: string | null;
  pictureUrls?: string[];
}

/** The JSON body for Judge.me's create-review endpoint (the token goes separately). */
export function judgeMePayload(r: JudgeMeReviewInput): Record<string, unknown> {
  const body = (r.body ?? '').trim().slice(0, REVIEW_BODY_MAX);
  const name = r.name.trim().slice(0, 60) || 'Customer';
  return {
    shop_domain: r.shopDomain,
    platform: 'shopify',
    id: Number.isSafeInteger(Number(r.productExternalId))
      ? Number(r.productExternalId)
      : r.productExternalId,
    name,
    email: r.email,
    rating: Math.min(Math.max(Math.round(r.rating), 1), 5),
    ...(r.title?.trim() ? { title: r.title.trim().slice(0, 100) } : {}),
    // Judge.me needs some text; a stars-only review gets a neutral line, never invented praise.
    body: body || `${Math.round(r.rating)} out of 5 stars (rated on WhatsApp).`,
    ...(r.pictureUrls?.length ? { picture_urls: r.pictureUrls.slice(0, REVIEW_MAX_PHOTOS) } : {}),
    reviewer_name_format: 'last_initial',
  };
}

/** Why a review cannot go to Judge.me (shown in the report), or null when it can. */
export function judgeMeSkipReason(r: {
  email: string | null;
  productExternalId: string | null;
}): string | null {
  if (!r.productExternalId) return 'No Shopify product for this order line.';
  if (!r.email) return 'Judge.me needs the customer’s email, and this customer has none.';
  return null;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
export interface ReviewReport {
  requested: number;
  answered: number;
  responseRate: number | null;
  average: number | null;
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
  withPhotos: number;
  pushed: number;
  pushFailed: number;
  lowOpen: number;
}

export function reviewReport(
  requested: number,
  reviews: Array<{ rating: number; photos: number; pushStatus: string; followupStatus: string }>,
): ReviewReport {
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } as ReviewReport['distribution'];
  let sum = 0;
  for (const r of reviews) {
    const k = Math.min(Math.max(Math.round(r.rating), 1), 5) as 1 | 2 | 3 | 4 | 5;
    distribution[k]++;
    sum += k;
  }
  return {
    requested,
    answered: reviews.length,
    responseRate: requested ? Math.min(reviews.length / requested, 1) : null,
    average: reviews.length ? Math.round((sum / reviews.length) * 10) / 10 : null,
    distribution,
    withPhotos: reviews.filter((r) => r.photos > 0).length,
    pushed: reviews.filter((r) => r.pushStatus === 'sent').length,
    pushFailed: reviews.filter((r) => r.pushStatus === 'failed').length,
    lowOpen: reviews.filter((r) => r.followupStatus === 'open').length,
  };
}
