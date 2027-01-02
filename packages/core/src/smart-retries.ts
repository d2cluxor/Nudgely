import { inQuietHours, nextSendableTime, type QuietHours } from './campaigns';

/**
 * Smart retries (F2): which failed messages may be sent again, and when.
 *
 * 1. Auto-resend after Meta's per-person marketing limit (131049): one automatic retry
 *    (131066, held back for template quality or price, is never auto-resent),
 *    24, 48 or 72 hours later, never twice, inside sending hours, before the offer ends.
 * 2. "Resend to failed": a draft follow-up for the people whose failure may clear with time.
 * 3. Fallback channels: SMS and/or email once per contact after WhatsApp failed or could not
 *    be tried.
 * 4. Retry in the inbox: a new message for a failed one (never for a permanent failure).
 *
 * Everything here is pure; the database layer re-checks consent and state at send time.
 */

/** Meta's per-person marketing limit codes (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes). */
export const MARKETING_LIMIT_CODES = ['131049'] as const;
/** 131066: held back for template quality or price; resending soon would fail again, so never auto-resent. */
export const QUALITY_HOLD_CODES = ['131066'] as const;

/** Brand setting: hours to wait before the automatic resend (0 = off). */
export const AUTO_RETRY_HOURS = [0, 24, 48, 72] as const;
export type AutoRetryHours = (typeof AUTO_RETRY_HOURS)[number];
export const DEFAULT_AUTO_RETRY_HOURS: AutoRetryHours = 48;
export const AUTO_RETRY_LABELS: Record<AutoRetryHours, string> = {
  0: 'Off',
  24: 'After 24 hours',
  48: 'After 48 hours',
  72: 'After 72 hours',
};
export function isAutoRetryHours(v: unknown): v is AutoRetryHours {
  return typeof v === 'number' && (AUTO_RETRY_HOURS as readonly number[]).includes(v);
}

/**
 * A failure is noticed at most this long after the send for an automatic retry to be planned
 * (delivery receipts normally arrive within minutes).
 */
export const AUTO_RETRY_NOTICE_HOURS = 24;
/** A limited-time offer must still have this long left when the retry goes out. */
export const OFFER_MIN_LEFT_HOURS = 2;
/** How late (after the planned time) a retry may still go, e.g. after quiet hours or a pause. */
export const AUTO_RETRY_GRACE_HOURS = 24;

export type FailureClass =
  /** Meta's per-person marketing limit: try again in a day or more. */
  | 'marketing_limit'
  /** A temporary problem at WhatsApp or with the number: may work later. */
  | 'temporary'
  /** The customer could not be reached at the time (quiet hours, limits, number paused). */
  | 'not_reachable_now'
  /** The message itself was wrong (template, variables, media): fix it first. */
  | 'content'
  /** Invalid number, not on WhatsApp, opted out, blocked: never resend. */
  | 'permanent'
  /** We cannot tell whether it arrived: never resend (it could be a duplicate). */
  | 'unknown_outcome';

const TEMPORARY = new Set([
  'rate_limited',
  'provider_unavailable',
  'tier_exceeded',
  'auth_expired',
  'account_suspended',
  'unknown',
  '131000',
  '131056',
  '131042',
  '131031',
  '368',
]);
const NOT_REACHABLE_NOW = new Set([
  'expired',
  'quiet_hours',
  'max_delay',
  'frequency_cap',
  'channel_paused',
  'insufficient_balance',
  'journey_inactive',
]);
const CONTENT = new Set([
  ...QUALITY_HOLD_CODES,
  'template_not_approved',
  'bad_request',
  'missing_variable',
  'media_missing',
  'not_available',
  '131051',
  '131053',
  '131063',
  '131065',
  '132000',
  '132001',
  '132012',
  '132015',
  '132016',
]);
const PERMANENT = new Set([
  'invalid_recipient',
  'not_opted_in',
  'no_consent',
  'suppressed',
  'no_address',
  'dnd',
  'not_indian_number',
  '131026',
  '131050',
  '131048',
  '130472',
  'outside_service_window',
  '131047',
]);

/**
 * What kind of failure this is. `code` is the message's error_code (failed) or skip_reason
 * (skipped); `detail` is the provider's own code when the send call failed (error_message).
 */
export function failureClass(
  code: string | null | undefined,
  detail?: string | null,
): FailureClass {
  const codes = [code ?? '', detail ?? ''].filter(Boolean);
  if (codes.some((c) => (MARKETING_LIMIT_CODES as readonly string[]).includes(c)))
    return 'marketing_limit';
  if (codes.includes('outcome_unknown')) return 'unknown_outcome';
  // The provider's code is more specific than our kind (e.g. bad_request + 131053).
  for (const c of [...codes].reverse()) {
    if (PERMANENT.has(c)) return 'permanent';
    if (CONTENT.has(c)) return 'content';
    if (NOT_REACHABLE_NOW.has(c)) return 'not_reachable_now';
    if (TEMPORARY.has(c)) return 'temporary';
  }
  return codes.length && codes.every((c) => /^\d+$/.test(c)) ? 'temporary' : 'content';
}

export function isMarketingLimit(code: string | null | undefined, detail?: string | null): boolean {
  return failureClass(code, detail) === 'marketing_limit';
}

/** The classes "Resend to failed" includes. */
export const RESENDABLE_CLASSES = ['marketing_limit', 'temporary', 'not_reachable_now'] as const;
export type ResendableClass = (typeof RESENDABLE_CLASSES)[number];
export const RESEND_CLASS_LABELS: Record<FailureClass, string> = {
  marketing_limit: 'WhatsApp’s marketing limit for the person',
  temporary: 'Temporary WhatsApp or number problem',
  not_reachable_now: 'Could not be reached at the time',
  content: 'Problem with the message (fix the template first)',
  permanent: 'Wrong number, not on WhatsApp, opted out or blocked',
  unknown_outcome: 'Interrupted while sending (may have arrived)',
};
export function isResendable(c: FailureClass): c is ResendableClass {
  return (RESENDABLE_CLASSES as readonly string[]).includes(c);
}

// ---------------------------------------------------------------------------
// Automatic resend after the marketing limit
// ---------------------------------------------------------------------------
export interface AutoRetryInput {
  /** When the original went out (sent_at, else created_at). */
  sentAt: Date;
  /** When the failure was recorded. */
  failedAt: Date;
  /** Campaign setting (0 or null = off). */
  hours: number | null;
  quiet: QuietHours;
  /** The template's message validity (Meta TTL), if set. */
  templateTtlSeconds?: number | null;
  /** A limited-time offer counting down from each send, if the template has one. */
  offerHours?: number | null;
  /** The campaign's own "offer ends" time, if set. */
  offerEndsAt?: Date | null;
  /** The campaign may send in quiet hours (owner/admin override). */
  quietOverride?: boolean;
}

export type AutoRetryPlan =
  | { ok: true; dueAt: Date; deadline: Date }
  | { ok: false; reason: 'off' | 'noticed_late' | 'offer_expired' };

/** The latest time a retry of this message may go out, or null when there is no end. */
export function retryDeadline(
  i: Omit<AutoRetryInput, 'hours' | 'quiet' | 'failedAt'>,
): Date | null {
  const ends: number[] = [];
  if (i.templateTtlSeconds && i.templateTtlSeconds > 0)
    ends.push(i.sentAt.getTime() + i.templateTtlSeconds * 1000);
  if (i.offerHours && i.offerHours > 0)
    ends.push(i.sentAt.getTime() + (i.offerHours - OFFER_MIN_LEFT_HOURS) * 3_600_000);
  if (i.offerEndsAt) ends.push(i.offerEndsAt.getTime());
  return ends.length ? new Date(Math.min(...ends)) : null;
}

/** When to resend a message that hit the marketing limit, or why not to. */
export function planAutoRetry(i: AutoRetryInput): AutoRetryPlan {
  if (!i.hours || !isAutoRetryHours(i.hours)) return { ok: false, reason: 'off' };
  if (i.failedAt.getTime() - i.sentAt.getTime() > AUTO_RETRY_NOTICE_HOURS * 3_600_000)
    return { ok: false, reason: 'noticed_late' };
  const planned = new Date(i.sentAt.getTime() + i.hours * 3_600_000);
  const due = i.quietOverride ? planned : nextSendableTime(planned, i.quiet);
  const end = retryDeadline(i);
  const latest = new Date(planned.getTime() + AUTO_RETRY_GRACE_HOURS * 3_600_000);
  const deadline = end && end < latest ? end : latest;
  if (due > deadline) return { ok: false, reason: 'offer_expired' };
  return { ok: true, dueAt: due, deadline };
}

export type RetryCheck =
  { action: 'send' } | { action: 'wait'; until: Date } | { action: 'skip'; reason: string };

/**
 * At the planned time, re-check what can change: the campaign, the clock (quiet hours) and the
 * deadline. Consent, suppression and the frequency cap are checked in SQL next to the send.
 */
export function checkAutoRetryNow(i: {
  now: Date;
  deadline: Date;
  campaignStatus: string | null;
  quiet: QuietHours;
  quietOverride?: boolean;
}): RetryCheck {
  if (!i.campaignStatus || i.campaignStatus === 'cancelled')
    return { action: 'skip', reason: 'campaign_cancelled' };
  if (i.now > i.deadline)
    return {
      action: 'skip',
      reason: i.campaignStatus === 'paused' ? 'campaign_paused' : 'offer_expired',
    };
  if (i.campaignStatus === 'paused') {
    const until = new Date(i.now.getTime() + 3_600_000);
    return until > i.deadline
      ? { action: 'skip', reason: 'campaign_paused' }
      : { action: 'wait', until };
  }
  if (!i.quietOverride && inQuietHours(i.now, i.quiet)) {
    const until = nextSendableTime(i.now, i.quiet);
    return until > i.deadline
      ? { action: 'skip', reason: 'offer_expired' }
      : { action: 'wait', until };
  }
  return { action: 'send' };
}

/** Plain words for why an automatic resend did not go. */
export const RETRY_SKIP_LABELS: Record<string, string> = {
  off: 'Automatic resend is off',
  noticed_late: 'WhatsApp reported the failure too late',
  offer_expired: 'The offer ended before the resend could go',
  campaign_cancelled: 'The campaign was cancelled',
  campaign_paused: 'The campaign was paused until the offer ended',
  template_not_approved: 'The template is no longer approved',
  channel_paused: 'The WhatsApp number is not connected',
  no_consent: 'The customer no longer has marketing consent',
  suppressed: 'The customer opted out',
  invalid_recipient: 'The contact’s number changed or was removed',
  frequency_cap: 'The customer reached your message limit',
  missing_variable: 'A value the template needs was missing',
  already_reached: 'The customer was reached another way',
  outcome_unknown: 'Interrupted while sending (not resent to avoid a duplicate)',
  held_out: 'The customer is in the holdout group',
};
export const retrySkipLabel = (r: string) => RETRY_SKIP_LABELS[r] ?? r.replace(/_/g, ' ');

// ---------------------------------------------------------------------------
// Fallback channels for campaigns
// ---------------------------------------------------------------------------
/** WhatsApp could not be tried for these skip reasons: the fallback goes instead (as in journeys). */
export const CAMPAIGN_FALLBACK_SKIPS = [
  'invalid_recipient',
  'suppressed',
  'no_consent',
  'template_not_approved',
  'channel_paused',
] as const;

/** Whether a WhatsApp message that ended like this should get the campaign's fallback. */
export function fallbackWanted(m: {
  status: string;
  errorCode?: string | null;
  skipReason?: string | null;
}): boolean {
  if (m.status === 'skipped')
    return (CAMPAIGN_FALLBACK_SKIPS as readonly string[]).includes(m.skipReason ?? '');
  if (m.status !== 'failed') return false;
  // Might have arrived, or the brand's account is on hold: no second channel.
  return !['outcome_unknown', 'account_suspended'].includes(m.errorCode ?? '');
}

/** SMS variables a campaign can fill (queueSms adds brand_name and first_name). */
export const CAMPAIGN_SMS_VARIABLES = ['first_name', 'brand_name'] as const;

// ---------------------------------------------------------------------------
// Retry in the inbox
// ---------------------------------------------------------------------------
export type InboxRetryCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'not_failed'
        | 'permanent'
        | 'unknown_outcome'
        | 'window_closed'
        | 'already_retried'
        | 'not_supported'
        | 'held_out';
    };

export const INBOX_RETRY_LABELS: Record<Exclude<InboxRetryCheck, { ok: true }>['reason'], string> =
  {
    not_failed: 'Only a message that was not delivered can be retried.',
    permanent:
      'This cannot be fixed by retrying (wrong number, not on WhatsApp, opted out or blocked).',
    unknown_outcome: 'It may have arrived, so it is not retried (it could be a duplicate).',
    window_closed: 'More than 24 hours since their last message: only a template can be sent now.',
    already_retried: 'This message was already retried.',
    not_supported: 'This message cannot be retried from the inbox. Resend it from its campaign.',
    held_out: 'Not retried: customer is in the holdout group',
  };

/** Whether a failed outgoing message can be retried from the inbox. */
export function inboxRetryCheck(m: {
  status: string;
  errorCode?: string | null;
  errorDetail?: string | null;
  /** A free-form (session) message, or a template. */
  kind: 'session' | 'template' | 'other';
  windowOpen: boolean;
  alreadyRetried: boolean;
  /**
   * A marketing message to someone in the holdout group (marketingHeldOut in the db package):
   * the resend would be skipped, so it is not offered. Service and utility messages pass false.
   */
  heldOut?: boolean;
}): InboxRetryCheck {
  if (m.status !== 'failed') return { ok: false, reason: 'not_failed' };
  if (m.alreadyRetried) return { ok: false, reason: 'already_retried' };
  if (m.kind === 'other') return { ok: false, reason: 'not_supported' };
  if (m.heldOut) return { ok: false, reason: 'held_out' };
  const cls = failureClass(m.errorCode, m.errorDetail);
  if (cls === 'unknown_outcome') return { ok: false, reason: 'unknown_outcome' };
  if (cls === 'permanent') return { ok: false, reason: 'permanent' };
  if (m.kind === 'session' && !m.windowOpen) return { ok: false, reason: 'window_closed' };
  return { ok: true };
}
