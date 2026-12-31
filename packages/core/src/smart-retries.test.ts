import { describe, expect, it } from 'vitest';
import {
  checkAutoRetryNow,
  failureClass,
  fallbackWanted,
  INBOX_RETRY_LABELS,
  inboxRetryCheck,
  isAutoRetryHours,
  isResendable,
  planAutoRetry,
  retryDeadline,
} from './smart-retries';

const NEVER_QUIET = { start: '00:00', end: '00:00' };
const NIGHT = { start: '21:00', end: '09:00' }; // IST
const h = (n: number) => n * 3_600_000;
// 2026-12-01 10:00 IST
const sentAt = new Date('2026-12-01T04:30:00Z');

describe('failureClass', () => {
  it('spots the marketing limit by our kind or by the provider code', () => {
    expect(failureClass('131049')).toBe('marketing_limit');
    expect(failureClass('131066')).not.toBe('marketing_limit');
    expect(isResendable(failureClass('131066'))).toBe(false);
    expect(failureClass('bad_request', '131049')).toBe('marketing_limit');
  });
  it('never resends permanent failures or unknown outcomes', () => {
    for (const c of ['131026', 'invalid_recipient', 'suppressed', 'no_consent', '131050', '131048'])
      expect(failureClass(c)).toBe('permanent');
    expect(failureClass('outcome_unknown')).toBe('unknown_outcome');
    expect(isResendable(failureClass('131026'))).toBe(false);
  });
  it('sorts temporary, not-reachable-now and message problems', () => {
    expect(failureClass('rate_limited')).toBe('temporary');
    expect(failureClass('provider_unavailable', '131000')).toBe('temporary');
    expect(failureClass('frequency_cap')).toBe('not_reachable_now');
    expect(failureClass('expired')).toBe('not_reachable_now');
    expect(failureClass('bad_request', '131053')).toBe('content');
    expect(failureClass('132015')).toBe('content');
    expect(failureClass('139999')).toBe('temporary'); // unknown Meta code: may clear
    expect(isResendable('marketing_limit')).toBe(true);
    expect(isResendable('content')).toBe(false);
  });
});

describe('planAutoRetry', () => {
  it('is off unless 24, 48 or 72 hours is chosen', () => {
    expect(isAutoRetryHours(48)).toBe(true);
    expect(isAutoRetryHours(12)).toBe(false);
    const base = { sentAt, failedAt: new Date(sentAt.getTime() + 60_000), quiet: NEVER_QUIET };
    expect(planAutoRetry({ ...base, hours: 0 })).toEqual({ ok: false, reason: 'off' });
    expect(planAutoRetry({ ...base, hours: null })).toEqual({ ok: false, reason: 'off' });
    expect(planAutoRetry({ ...base, hours: 36 })).toEqual({ ok: false, reason: 'off' });
  });

  it('plans the resend the chosen hours after the send', () => {
    const p = planAutoRetry({
      sentAt,
      failedAt: new Date(sentAt.getTime() + 60_000),
      hours: 48,
      quiet: NEVER_QUIET,
    });
    expect(p).toEqual({
      ok: true,
      dueAt: new Date(sentAt.getTime() + h(48)),
      deadline: new Date(sentAt.getTime() + h(72)),
    });
  });

  it('moves a resend that would land in quiet hours to the morning', () => {
    // Sent 21:00 IST, so +24 h lands at 21:00 IST, inside quiet hours.
    const evening = new Date('2026-12-01T15:30:00Z'); // 21:00 IST
    const p = planAutoRetry({ sentAt: evening, failedAt: evening, hours: 24, quiet: NIGHT });
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.dueAt.toISOString()).toBe('2026-12-03T03:30:00.000Z'); // 09:00 IST next morning
    // The owner/admin override keeps the exact time.
    const o = planAutoRetry({
      sentAt: evening,
      failedAt: evening,
      hours: 24,
      quiet: NIGHT,
      quietOverride: true,
    });
    if (o.ok) expect(o.dueAt).toEqual(new Date(evening.getTime() + h(24)));
  });

  it('does not plan a resend after the offer or the template validity ends', () => {
    const failedAt = new Date(sentAt.getTime() + 60_000);
    expect(
      planAutoRetry({ sentAt, failedAt, hours: 48, quiet: NEVER_QUIET, offerHours: 24 }),
    ).toEqual({ ok: false, reason: 'offer_expired' });
    expect(
      planAutoRetry({
        sentAt,
        failedAt,
        hours: 24,
        quiet: NEVER_QUIET,
        templateTtlSeconds: 12 * 3600,
      }),
    ).toEqual({ ok: false, reason: 'offer_expired' });
    expect(
      planAutoRetry({
        sentAt,
        failedAt,
        hours: 24,
        quiet: NEVER_QUIET,
        offerEndsAt: new Date(sentAt.getTime() + h(20)),
      }),
    ).toEqual({ ok: false, reason: 'offer_expired' });
    // A 72-hour offer leaves time for a 48-hour resend, ending 2 hours before the countdown.
    const p = planAutoRetry({ sentAt, failedAt, hours: 48, quiet: NEVER_QUIET, offerHours: 72 });
    expect(p).toEqual({
      ok: true,
      dueAt: new Date(sentAt.getTime() + h(48)),
      deadline: new Date(sentAt.getTime() + h(70)),
    });
    expect(retryDeadline({ sentAt })).toBeNull();
  });

  it('skips failures reported long after the send', () => {
    expect(
      planAutoRetry({
        sentAt,
        failedAt: new Date(sentAt.getTime() + h(30)),
        hours: 48,
        quiet: NEVER_QUIET,
      }),
    ).toEqual({
      ok: false,
      reason: 'noticed_late',
    });
  });
});

describe('checkAutoRetryNow', () => {
  const deadline = new Date(sentAt.getTime() + h(72));
  const now = new Date(sentAt.getTime() + h(48));
  it('sends when the campaign still runs, outside quiet hours, before the deadline', () => {
    expect(
      checkAutoRetryNow({ now, deadline, campaignStatus: 'completed', quiet: NEVER_QUIET }),
    ).toEqual({ action: 'send' });
  });
  it('drops resends of cancelled campaigns and late ones', () => {
    expect(
      checkAutoRetryNow({ now, deadline, campaignStatus: 'cancelled', quiet: NEVER_QUIET }),
    ).toEqual({ action: 'skip', reason: 'campaign_cancelled' });
    expect(checkAutoRetryNow({ now, deadline, campaignStatus: null, quiet: NEVER_QUIET })).toEqual({
      action: 'skip',
      reason: 'campaign_cancelled',
    });
    expect(
      checkAutoRetryNow({
        now: new Date(deadline.getTime() + 1),
        deadline,
        campaignStatus: 'running',
        quiet: NEVER_QUIET,
      }),
    ).toEqual({
      action: 'skip',
      reason: 'offer_expired',
    });
  });
  it('waits while paused or in quiet hours', () => {
    expect(
      checkAutoRetryNow({ now, deadline, campaignStatus: 'paused', quiet: NEVER_QUIET }),
    ).toEqual({
      action: 'wait',
      until: new Date(now.getTime() + h(1)),
    });
    const night = new Date('2026-12-03T17:30:00Z'); // 23:00 IST
    const r = checkAutoRetryNow({
      now: night,
      deadline: new Date(night.getTime() + h(24)),
      campaignStatus: 'running',
      quiet: NIGHT,
    });
    expect(r).toEqual({ action: 'wait', until: new Date('2026-12-04T03:30:00Z') });
    // Morning comes after the deadline: dropped.
    expect(
      checkAutoRetryNow({
        now: night,
        deadline: new Date(night.getTime() + h(2)),
        campaignStatus: 'running',
        quiet: NIGHT,
      }),
    ).toEqual({
      action: 'skip',
      reason: 'offer_expired',
    });
  });
});

describe('fallbackWanted', () => {
  it('backs up failures and messages WhatsApp could not try', () => {
    expect(fallbackWanted({ status: 'failed', errorCode: '131026' })).toBe(true);
    expect(fallbackWanted({ status: 'skipped', skipReason: 'no_consent' })).toBe(true);
    expect(fallbackWanted({ status: 'skipped', skipReason: 'frequency_cap' })).toBe(false);
    expect(fallbackWanted({ status: 'failed', errorCode: 'outcome_unknown' })).toBe(false);
    expect(fallbackWanted({ status: 'delivered' })).toBe(false);
  });
});

describe('inboxRetryCheck', () => {
  const base = {
    status: 'failed',
    kind: 'session' as const,
    windowOpen: true,
    alreadyRetried: false,
  };
  it('allows a temporary failure inside the 24-hour window', () => {
    expect(inboxRetryCheck({ ...base, errorCode: 'provider_unavailable' })).toEqual({ ok: true });
  });
  it('refuses permanent failures, unknown outcomes, closed windows and second retries', () => {
    expect(inboxRetryCheck({ ...base, errorCode: '131026' })).toEqual({
      ok: false,
      reason: 'permanent',
    });
    expect(inboxRetryCheck({ ...base, errorCode: 'outcome_unknown' })).toEqual({
      ok: false,
      reason: 'unknown_outcome',
    });
    expect(inboxRetryCheck({ ...base, errorCode: 'unknown', windowOpen: false })).toEqual({
      ok: false,
      reason: 'window_closed',
    });
    expect(inboxRetryCheck({ ...base, errorCode: 'unknown', alreadyRetried: true })).toEqual({
      ok: false,
      reason: 'already_retried',
    });
    expect(inboxRetryCheck({ ...base, status: 'delivered' })).toEqual({
      ok: false,
      reason: 'not_failed',
    });
    expect(inboxRetryCheck({ ...base, kind: 'other', errorCode: 'unknown' })).toEqual({
      ok: false,
      reason: 'not_supported',
    });
  });
  it('lets a template go again outside the window', () => {
    expect(
      inboxRetryCheck({ ...base, kind: 'template', windowOpen: false, errorCode: '131049' }),
    ).toEqual({ ok: true });
  });
  it('does not offer a retry of a marketing message to someone in the holdout group', () => {
    const t = { ...base, kind: 'template' as const, errorCode: '131049' };
    expect(inboxRetryCheck({ ...t, heldOut: true })).toEqual({ ok: false, reason: 'held_out' });
    expect(INBOX_RETRY_LABELS.held_out).toBe('Not retried: customer is in the holdout group');
    // Service and utility messages are never held out (the caller passes false).
    expect(inboxRetryCheck({ ...t, heldOut: false })).toEqual({ ok: true });
  });
});
