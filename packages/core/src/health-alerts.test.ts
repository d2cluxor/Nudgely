import { describe, expect, it } from 'vitest';
import {
  DEFAULT_THRESHOLDS,
  alertSettingsProblems,
  alertTemplateFit,
  connectionConditions,
  describeHealthAlertNotification,
  failureSpikeCondition,
  healthAlertCopy,
  healthAlertEmail,
  healthAlertPush,
  healthAlertWhatsAppText,
  normalizeAlertPhone,
  numberConditions,
  reconcileAlerts,
  sanitizeAlertSettings,
  sendingStoppedCondition,
  templateConditions,
  tierRank,
  webhookSilenceConditions,
  type HealthCondition,
  type OpenAlertState,
} from './health-alerts';
import { describeNotification } from './notifications';
import { emptyDraft } from './templates';

const now = new Date('2026-12-27T10:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
const t = DEFAULT_THRESHOLDS;

describe('settings', () => {
  it('fills defaults and brings numbers into range', () => {
    const s = sanitizeAlertSettings({
      email: false,
      thresholds: { failurePct: 500, failureMinAttempts: 3, stoppedHours: '6' },
      muted: ['failure_spike', 'nope', 'failure_spike'],
      brake: { failurePct: 1, window: 100, minSample: 900 },
      alertPhone: '98765 43210',
      alertTemplateId: 'not-a-uuid',
    });
    expect(s.email).toBe(false);
    expect(s.push).toBe(true);
    expect(s.thresholds).toMatchObject({
      failurePct: 90,
      failureMinAttempts: 20,
      stoppedHours: 6,
      webhookSilenceHours: 6,
    });
    expect(s.muted).toEqual(['failure_spike']);
    expect(s.brake).toMatchObject({ failurePct: 10, window: 100, minSample: 100, enabled: true });
    expect(s.alertPhone).toBe('+919876543210');
    expect(s.alertTemplateId).toBeNull();
  });

  it('normalises phones and explains problems', () => {
    expect(normalizeAlertPhone('09876543210')).toBe('+919876543210');
    expect(normalizeAlertPhone('+447700900123')).toBe('+447700900123');
    expect(normalizeAlertPhone('12345')).toBeNull();
    expect(
      alertSettingsProblems({ whatsapp: true, alertPhoneRaw: '', alertTemplateId: null }),
    ).toHaveLength(2);
    expect(
      alertSettingsProblems({ whatsapp: false, alertPhoneRaw: 'abc', alertTemplateId: null })[0],
    ).toMatch(/10-digit/);
    expect(
      alertSettingsProblems({ whatsapp: true, alertPhoneRaw: '9876543210', alertTemplateId: 'x' }),
    ).toEqual([]);
  });

  it('only fits utility templates with at most one body value', () => {
    const d = { ...emptyDraft('alert', 'utility'), body: 'Alert: {{1}}' };
    expect(alertTemplateFit(d)).toEqual({ ok: true, bodyVariable: true });
    expect(alertTemplateFit({ ...d, body: 'Store alert, check Nudgely.' })).toEqual({
      ok: true,
      bodyVariable: false,
    });
    expect(alertTemplateFit({ ...d, category: 'marketing' }).ok).toBe(false);
    expect(alertTemplateFit({ ...d, body: '{{1}} and {{2}}' }).ok).toBe(false);
    expect(alertTemplateFit({ ...d, header: { type: 'image' } as never }).ok).toBe(false);
  });
});

describe('failure spike', () => {
  it('needs the minimum attempts and a rate over the limit', () => {
    expect(failureSpikeCondition({ attempts: 49, failed: 49, reasons: [] }, t)).toBeNull();
    expect(failureSpikeCondition({ attempts: 100, failed: 20, reasons: [] }, t)).toBeNull();
    const c = failureSpikeCondition(
      {
        attempts: 100,
        failed: 25,
        reasons: [
          { code: 'a', n: 5 },
          { code: '131026', n: 20 },
        ],
      },
      t,
    );
    expect(c).toMatchObject({
      kind: 'failure_spike',
      objectKey: 'brand',
      severity: 'warning',
      details: { pct: 25 },
    });
    expect((c!.details.reasons as Array<{ code: string }>)[0]!.code).toBe('131026');
    expect(failureSpikeCondition({ attempts: 100, failed: 60, reasons: [] }, t)!.severity).toBe(
      'danger',
    );
  });

  it('respects the brand threshold', () => {
    expect(
      failureSpikeCondition({ attempts: 100, failed: 25, reasons: [] }, { ...t, failurePct: 30 }),
    ).toBeNull();
  });
});

describe('sending stopped', () => {
  const base = {
    liveJourneys: 2,
    liveCampaigns: 0,
    lastSentAt: hoursAgo(13),
    sentPrev7d: 700,
    waiting: 0,
    oldestWaitingAt: null,
  };
  it('fires for a brand that usually sends and went quiet', () => {
    expect(sendingStoppedCondition(base, t, now)).toMatchObject({
      kind: 'sending_stopped',
      details: { usualPerDay: 100 },
    });
  });
  it('stays quiet when something was sent recently, nothing is live, or the brand rarely sends', () => {
    expect(sendingStoppedCondition({ ...base, lastSentAt: hoursAgo(2) }, t, now)).toBeNull();
    expect(sendingStoppedCondition({ ...base, liveJourneys: 0 }, t, now)).toBeNull();
    expect(sendingStoppedCondition({ ...base, sentPrev7d: 20 }, t, now)).toBeNull();
  });
  it('fires when messages are stuck even for a quiet brand', () => {
    expect(
      sendingStoppedCondition(
        { ...base, sentPrev7d: 0, lastSentAt: null, waiting: 5, oldestWaitingAt: hoursAgo(20) },
        t,
        now,
      ),
    ).not.toBeNull();
  });
});

describe('numbers, connections, templates, webhooks', () => {
  it('ranks tiers and spots quality, restriction and a lowered limit', () => {
    expect(tierRank('TIER_1K')).toBeGreaterThan(tierRank('TIER_250'));
    expect(tierRank(null)).toBe(-1);
    const c = numberConditions([
      {
        accountId: 'a',
        phone: '+91',
        status: 'active',
        quality: 'YELLOW',
        tier: 'TIER_250',
        baselineTier: 'TIER_1K',
      },
      {
        accountId: 'b',
        phone: null,
        status: 'restricted',
        quality: 'RED',
        tier: null,
        baselineTier: null,
      },
      {
        accountId: 'c',
        phone: null,
        status: 'active',
        quality: 'GREEN',
        tier: 'TIER_10K',
        baselineTier: 'TIER_1K',
      },
    ]);
    expect(c.map((x) => `${x.kind}:${x.objectKey}:${x.severity}`)).toEqual([
      'number_quality:account:a:warning',
      'limit_reduced:account:a:warning',
      'number_restricted:account:b:danger',
      'number_quality:account:b:danger',
    ]);
  });

  it('turns broken connections and blocked templates into one alert each', () => {
    expect(
      connectionConditions([
        { what: 'shopify', objectId: 's1', label: 'x.myshopify.com', error: null },
      ])[0],
    ).toMatchObject({
      objectKey: 'shopify:s1',
      severity: 'danger',
    });
    const tc = templateConditions([
      {
        templateId: 't1',
        name: 'cart',
        status: 'paused',
        reason: null,
        journeys: [{ id: 'j', name: 'Cart' }],
        campaigns: [],
      },
      {
        templateId: 't2',
        name: 'unused',
        status: 'rejected',
        reason: null,
        journeys: [],
        campaigns: [],
      },
    ]);
    expect(tc).toHaveLength(1);
    expect(tc[0]).toMatchObject({
      objectKey: 'template:t1',
      severity: 'warning',
      details: { uses: 1 },
    });
  });

  it('notices Meta going silent only when enough was sent', () => {
    const list = [
      { accountId: 'a', phone: null, sent: 50, lastWebhookAt: hoursAgo(7) },
      { accountId: 'b', phone: null, sent: 5, lastWebhookAt: null },
      { accountId: 'c', phone: null, sent: 50, lastWebhookAt: hoursAgo(1) },
    ];
    expect(webhookSilenceConditions(list, t, now).map((c) => c.objectKey)).toEqual(['account:a']);
  });
});

describe('reconcile (dedupe, reminders, resolve)', () => {
  const cond = (over: Partial<HealthCondition> = {}): HealthCondition => ({
    kind: 'failure_spike',
    objectKey: 'brand',
    severity: 'warning',
    details: {},
    ...over,
  });
  const open = (over: Partial<OpenAlertState> = {}): OpenAlertState => ({
    id: 'a1',
    kind: 'failure_spike',
    objectKey: 'brand',
    severity: 'warning',
    lastNotifiedAt: hoursAgo(1),
    acknowledgedAt: null,
    ...over,
  });

  it('opens new alerts once, even when a condition repeats', () => {
    const p = reconcileAlerts([], [cond(), cond()], { now });
    expect(p.open).toHaveLength(1);
  });

  it('does not repeat within a day, reminds after a day, and stops after acknowledging', () => {
    expect(reconcileAlerts([open()], [cond()], { now }).update).toHaveLength(1);
    expect(
      reconcileAlerts([open({ lastNotifiedAt: hoursAgo(25) })], [cond()], { now }).remind,
    ).toHaveLength(1);
    expect(
      reconcileAlerts(
        [open({ lastNotifiedAt: hoursAgo(25), acknowledgedAt: hoursAgo(20) })],
        [cond()],
        { now },
      ).update,
    ).toHaveLength(1);
  });

  it('reminds at once when it gets worse', () => {
    expect(reconcileAlerts([open()], [cond({ severity: 'danger' })], { now }).remind).toHaveLength(
      1,
    );
  });

  it('resolves when the condition clears, only for kinds that were checked', () => {
    expect(reconcileAlerts([open()], [], { now }).resolve.map((a) => a.id)).toEqual(['a1']);
    expect(reconcileAlerts([open()], [], { now, scope: ['sending_stopped'] }).resolve).toEqual([]);
  });

  it('reopens quietly when a condition comes back within the hour', () => {
    const recentlyResolved = [
      { id: 'old', kind: 'failure_spike' as const, objectKey: 'brand', resolvedAt: hoursAgo(0.5) },
    ];
    const p = reconcileAlerts([], [cond()], { now, recentlyResolved });
    expect(p.open).toEqual([]);
    expect(p.reopen.map((x) => x.id)).toEqual(['old']);
    const later = reconcileAlerts([], [cond()], {
      now,
      recentlyResolved: [{ ...recentlyResolved[0]!, resolvedAt: hoursAgo(2) }],
    });
    expect(later.open).toHaveLength(1);
  });
});

describe('words', () => {
  it('writes every kind and the back-to-normal note', () => {
    for (const kind of [
      'sending_stopped',
      'failure_spike',
      'connection_broken',
      'number_quality',
      'number_restricted',
      'limit_reduced',
      'template_blocked',
      'webhooks_silent',
      'safety_brake',
    ] as const) {
      const c = healthAlertCopy(kind, {});
      expect(c.title.length).toBeGreaterThan(5);
      expect(c.href.startsWith('/')).toBe(true);
      expect(healthAlertCopy(kind, {}, 'resolved').tone).toBe('info');
    }
    expect(
      healthAlertCopy('failure_spike', {
        pct: 30,
        failed: 30,
        attempts: 100,
        reasons: [{ code: '131026', n: 30 }],
      }).body,
    ).toContain('not on WhatsApp');
    expect(healthAlertCopy('number_quality', { quality: 'RED' }, 'reminder').title).toMatch(
      /^Still happening/,
    );
  });

  it('builds email, push and a one-line WhatsApp text without HTML injection', () => {
    const copy = healthAlertCopy('connection_broken', { what: 'shopify', label: '<b>x</b>' });
    const e = healthAlertEmail({
      to: 'a@b.c',
      name: 'Asha K',
      brandName: 'Brand',
      copy,
      url: 'https://x/a',
      settingsUrl: 'https://x/s',
    });
    expect(e.subject).toMatch(/^\[Action needed\] Brand:/);
    expect(e.html).not.toContain('<b>x</b>');
    expect(e.text).toContain('Hi Asha,');
    const p = healthAlertPush({ slug: 'brand', alertId: 'a1', event: 'opened', copy });
    expect(p.url).toBe('/w/brand/settings/store');
    expect(p.tag).toBe('alert-a1-opened');
    expect(healthAlertWhatsAppText('Brand', { ...copy, body: 'a\nb\tc' })).not.toMatch(/[\n\t]/);
  });

  it('shows in the bell through describeNotification', () => {
    const v = describeNotification('health_alert', {
      kind: 'safety_brake',
      event: 'opened',
      details: { name: 'Diwali', campaignId: 'x' },
    });
    expect(v.title).toContain('Diwali');
    expect(v.tone).toBe('danger');
    expect(describeHealthAlertNotification({ kind: 'bogus' }).title).toBe('Health alert');
  });
});
