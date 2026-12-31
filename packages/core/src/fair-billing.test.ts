import { describe, expect, it } from 'vitest';
import {
  FIRST_REPLY_TARGET_MIN,
  SupportError,
  addBusinessMinutes,
  allocateWalletRefund,
  billingNoticeEmail,
  businessMinutesBetween,
  cleanIncident,
  cleanTicket,
  effectivePlanPrice,
  firstReplySla,
  firstReplyTargetMinutes,
  needsPriceNotice,
  overallStatus,
  parseHolidayList,
  priceChangeAppliesAt,
  priceLockUntil,
  reminderDue,
  statusComponents,
  supportReplyEmail,
  supportWhatsappLink,
  type StatusSignals,
} from './fair-billing';

const ist = (s: string) => new Date(`${s}+05:30`);
const DAY = 86_400_000;

describe('price lock', () => {
  const signed = new Date('2026-01-15T00:00:00Z');
  const until = priceLockUntil(signed);
  const lock = { lockedMinor: 249_900, until, noticeAt: null as Date | null };

  it('locks for 12 months from sign-up', () => {
    expect(until.toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });

  it('keeps the signed-up price while the list price is higher and no notice went out', () => {
    expect(effectivePlanPrice(299_900, lock, new Date('2028-06-01'))).toEqual({
      priceMinor: 249_900,
      locked: true,
      reason: 'awaiting_notice',
    });
    expect(needsPriceNotice(299_900, lock)).toBe(true);
    expect(needsPriceNotice(249_900, lock)).toBe(false);
  });

  it('a lower price applies at once; no lock means the list price', () => {
    expect(effectivePlanPrice(199_900, lock, new Date('2026-02-01'))).toMatchObject({
      priceMinor: 199_900,
      locked: false,
      reason: 'not_higher',
    });
    expect(effectivePlanPrice(299_900, null, new Date('2026-02-01'))).toMatchObject({
      priceMinor: 299_900,
      reason: 'no_lock',
    });
  });

  it('a higher price applies only after the lock AND 30 days after the notice', () => {
    // Told early (in March): still the lock end.
    const early = { ...lock, noticeAt: new Date('2026-03-01T00:00:00Z') };
    expect(priceChangeAppliesAt(until, early.noticeAt).toISOString()).toBe(until.toISOString());
    expect(effectivePlanPrice(299_900, early, new Date('2027-01-14T00:00:00Z')).priceMinor).toBe(
      249_900,
    );
    expect(effectivePlanPrice(299_900, early, new Date('2027-01-15T00:00:00Z'))).toMatchObject({
      priceMinor: 299_900,
      reason: 'new_price',
    });
    // Told late (a week before the lock ends): 30 days from the notice.
    const late = { ...lock, noticeAt: new Date('2027-01-08T00:00:00Z') };
    const applies = priceChangeAppliesAt(until, late.noticeAt);
    expect(applies.toISOString()).toBe('2027-02-07T00:00:00.000Z');
    expect(effectivePlanPrice(299_900, late, new Date('2027-02-01T00:00:00Z'))).toMatchObject({
      priceMinor: 249_900,
      reason: 'locked',
    });
    expect(effectivePlanPrice(299_900, late, applies).priceMinor).toBe(299_900);
  });
});

describe('reminders', () => {
  const end = new Date('2027-01-10T12:00:00Z');
  const at = (daysBefore: number) => new Date(end.getTime() - daysBefore * DAY);

  it('trial: 3 days and 1 day before, once each', () => {
    expect(reminderDue('trial', end, at(5), null)).toBeNull();
    expect(reminderDue('trial', end, at(2.9), null)).toBe(3);
    expect(reminderDue('trial', end, at(2.5), at(2.9))).toBeNull();
    expect(reminderDue('trial', end, at(0.9), at(2.9))).toBe(1);
    expect(reminderDue('trial', end, at(0.5), at(0.9))).toBeNull();
    expect(reminderDue('trial', end, at(-0.1), null)).toBeNull();
  });

  it('paid renewals: 7 days and 1 day before', () => {
    expect(reminderDue('paid', end, at(8), null)).toBeNull();
    expect(reminderDue('paid', end, at(6.5), null)).toBe(7);
    expect(reminderDue('paid', end, at(3), at(6.5))).toBeNull();
    expect(reminderDue('paid', end, at(0.5), at(6.5))).toBe(1);
    // The worker missed the 7-day window: the 1-day reminder still goes, once.
    expect(reminderDue('paid', end, at(0.8), null)).toBe(1);
    expect(reminderDue('paid', end, at(0.2), at(0.8))).toBeNull();
  });
});

describe('wallet refund allocation', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const t = (
    id: string,
    daysAgo: number,
    taxable: number,
    refunded = 0,
    provider = 'razorpay',
  ) => ({
    paymentId: id,
    provider,
    capturedAt: new Date(now.getTime() - daysAgo * DAY),
    taxableMinor: taxable,
    totalMinor: Math.round(taxable * 1.18),
    refundedTaxableMinor: refunded,
  });

  it('newest top-up first, with the GST paid on it', () => {
    const r = allocateWalletRefund(150_000, [t('old', 30, 100_000), t('new', 2, 100_000)], now);
    expect(r.unallocatedMinor).toBe(0);
    expect(r.lines).toEqual([
      {
        paymentId: 'new',
        provider: 'razorpay',
        taxableMinor: 100_000,
        gstMinor: 18_000,
        grossMinor: 118_000,
        method: 'gateway',
      },
      {
        paymentId: 'old',
        provider: 'razorpay',
        taxableMinor: 50_000,
        gstMinor: 9_000,
        grossMinor: 59_000,
        method: 'gateway',
      },
    ]);
  });

  it('skips what was already refunded; old or test top-ups are paid back by hand', () => {
    const r = allocateWalletRefund(
      80_000,
      [t('a', 5, 50_000, 50_000), t('b', 200, 50_000), t('c', 10, 20_000, 0, 'sandbox')],
      now,
    );
    expect(r.lines.map((l) => [l.paymentId, l.taxableMinor, l.method])).toEqual([
      ['c', 20_000, 'manual'],
      ['b', 50_000, 'manual'],
    ]);
    expect(r.unallocatedMinor).toBe(10_000);
  });
});

describe('support SLA clock (IST 10:00–19:00, Monday to Saturday)', () => {
  it('counts only business hours', () => {
    // Monday 28 Dec 2026, before opening: the clock starts at 10:00.
    expect(addBusinessMinutes(ist('2026-12-28T09:00:00'), 240)).toEqual(ist('2026-12-28T14:00:00'));
    // Late Monday: rolls over to Tuesday morning.
    expect(addBusinessMinutes(ist('2026-12-28T17:00:00'), 240)).toEqual(ist('2026-12-29T12:00:00'));
    // Saturday evening: Sunday is skipped.
    expect(addBusinessMinutes(ist('2027-01-02T18:00:00'), 240)).toEqual(ist('2027-01-04T13:00:00'));
    // Republic Day (Tuesday 26 Jan 2027) is skipped.
    expect(addBusinessMinutes(ist('2027-01-25T18:00:00'), 240)).toEqual(ist('2027-01-27T13:00:00'));
    // Extra holidays from config.
    expect(addBusinessMinutes(ist('2026-12-28T18:00:00'), 120, ['2026-12-29'])).toEqual(
      ist('2026-12-30T11:00:00'),
    );
  });

  it('targets: 4 business hours paid, 1 business day trial', () => {
    expect(firstReplyTargetMinutes('growth')).toBe(240);
    expect(firstReplyTargetMinutes('trial')).toBe(FIRST_REPLY_TARGET_MIN.trial);
    expect(
      addBusinessMinutes(ist('2026-12-28T15:00:00'), firstReplyTargetMinutes('trial')),
    ).toEqual(ist('2026-12-29T15:00:00'));
  });

  it('measures business minutes between two times', () => {
    // Friday 18:00 to Monday 11:00: 1 h Friday + 9 h Saturday + 1 h Monday.
    expect(businessMinutesBetween(ist('2027-01-01T18:00:00'), ist('2027-01-04T11:00:00'))).toBe(
      660,
    );
    expect(businessMinutesBetween(ist('2027-01-04T11:00:00'), ist('2027-01-01T18:00:00'))).toBe(0);
    // Sunday only: nothing.
    expect(businessMinutesBetween(ist('2027-01-03T08:00:00'), ist('2027-01-03T22:00:00'))).toBe(0);
  });

  it('met, missed, on track, overdue', () => {
    const due = ist('2026-12-28T14:00:00');
    expect(firstReplySla(due, ist('2026-12-28T13:59:00'), ist('2026-12-30T00:00:00'))).toBe('met');
    expect(firstReplySla(due, ist('2026-12-28T14:01:00'), ist('2026-12-30T00:00:00'))).toBe(
      'missed',
    );
    expect(firstReplySla(due, null, ist('2026-12-28T13:00:00'))).toBe('on_track');
    expect(firstReplySla(due, null, ist('2026-12-28T14:30:00'))).toBe('overdue');
  });

  it('reads holidays and the WhatsApp number from config', () => {
    expect(parseHolidayList('2026-11-08, nope 2027-03-22')).toEqual(['2026-11-08', '2027-03-22']);
    expect(supportWhatsappLink('+91 98765 43210')).toBe('https://wa.me/919876543210');
    expect(supportWhatsappLink('+91 98765 43210', 'Hi')).toBe('https://wa.me/919876543210?text=Hi');
    expect(supportWhatsappLink('12')).toBeNull();
    expect(supportWhatsappLink(undefined)).toBeNull();
  });
});

describe('tickets', () => {
  it('checks subject, category and description', () => {
    expect(
      cleanTicket({
        subject: '  Template   stuck ',
        category: 'whatsapp',
        description: 'Pending for two days now.',
      }),
    ).toEqual({
      subject: 'Template stuck',
      category: 'whatsapp',
      description: 'Pending for two days now.',
    });
    expect(() =>
      cleanTicket({ subject: 'Hi', category: 'billing', description: 'Long enough text' }),
    ).toThrow(SupportError);
    expect(() =>
      cleanTicket({ subject: 'Valid subject', category: 'sales', description: 'Long enough text' }),
    ).toThrow(/Choose/);
    expect(() =>
      cleanTicket({ subject: 'Valid subject', category: 'bug', description: 'short' }),
    ).toThrow(/at least 10/);
  });

  it('reply emails escape what the brand or staff wrote', () => {
    const m = supportReplyEmail({
      to: 'a@x.test',
      brandName: 'Brand <b>',
      ticketNumber: 1001,
      subject: 'Help',
      excerpt: '<script>x</script>',
      url: 'https://app.test/t',
    });
    expect(m.subject).toBe('Re: [#1001] Help');
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
  });
});

describe('status page', () => {
  const ok: StatusSignals = {
    workerTickS: 30,
    whatsapp: { stuck: 0, attempted1h: 500, failed1h: 5 },
    email: { stuck: 0, attempted1h: 10, failed1h: 0 },
    sms: { stuck: 0, attempted1h: 0, failed1h: 0 },
    webhooksWaiting: 0,
    webhooksFailed1h: 0,
    outboundWebhooksFailed1h: 0,
  };

  it('all working when the numbers are fine', () => {
    const c = statusComponents(ok, []);
    expect(Object.values(c).every((v) => v === 'operational')).toBe(true);
    expect(overallStatus(c)).toBe('operational');
  });

  it('failures, stuck queues and a stopped worker show up', () => {
    const c = statusComponents(
      {
        ...ok,
        whatsapp: { stuck: 0, attempted1h: 100, failed1h: 70 },
        email: { stuck: 300, attempted1h: 0, failed1h: 0 },
        webhooksWaiting: 80,
      },
      [],
    );
    expect(c).toMatchObject({
      whatsapp: 'outage',
      email: 'degraded',
      webhooks: 'degraded',
      sms: 'operational',
      web: 'operational',
    });
    // A handful of failures (bad numbers) is not an incident.
    expect(
      statusComponents({ ...ok, sms: { stuck: 0, attempted1h: 10, failed1h: 9 } }, []).sms,
    ).toBe('operational');
    const stopped = statusComponents({ ...ok, workerTickS: 1200 }, []);
    expect(stopped).toMatchObject({
      whatsapp: 'outage',
      email: 'outage',
      sms: 'outage',
      webhooks: 'degraded',
      web: 'operational',
    });
    expect(statusComponents(null, []).web).toBe('outage');
  });

  it('open incidents make it worse, resolved ones do not', () => {
    const c = statusComponents(ok, [
      { status: 'identified', impact: 'outage', components: ['sms'] },
      { status: 'monitoring', impact: 'degraded', components: ['whatsapp', 'web'] },
      { status: 'resolved', impact: 'outage', components: ['email'] },
    ]);
    expect(c).toMatchObject({
      sms: 'outage',
      whatsapp: 'degraded',
      web: 'degraded',
      email: 'operational',
    });
    expect(overallStatus(c)).toBe('outage');
  });

  it('checks incident input', () => {
    expect(
      cleanIncident({
        title: ' Meta delays ',
        status: 'investigating',
        impact: 'x',
        components: ['whatsapp', 'whatsapp', 'nope'],
        body: 'Looking into it.',
      }),
    ).toEqual({
      title: 'Meta delays',
      status: 'investigating',
      impact: 'degraded',
      components: ['whatsapp'],
      body: 'Looking into it.',
    });
    expect(() =>
      cleanIncident({
        title: 'Meta delays',
        status: 'investigating',
        impact: 'outage',
        components: [],
        body: 'Looking.',
      }),
    ).toThrow(/at least one/);
  });
});

describe('billing notice emails', () => {
  it('price change notice says the price, the date and that nothing changes before it', () => {
    const m = billingNoticeEmail({
      to: 'o@x.test',
      brandName: 'Acme',
      type: 'billing_price_change',
      payload: {
        plan: 'Growth',
        interval: 'month',
        old_minor: 499_900,
        new_minor: 549_900,
        applies_at: '2027-02-07T00:00:00Z',
      },
      url: 'https://app.test/w/acme/settings/billing',
      policyUrl: 'https://app.test/billing-policy',
    });
    expect(m.text).toContain('₹4,999');
    expect(m.text).toContain('₹5,499');
    expect(m.text).toContain('7 February 2027');
    expect(m.text).toContain('https://app.test/billing-policy');
  });

  it('trial reminder promises no charge and no deletion', () => {
    const m = billingNoticeEmail({
      to: 'o@x.test',
      brandName: 'Acme',
      type: 'billing_trial_ending',
      payload: { days: 3, ends_at: '2027-01-10T00:00:00Z' },
      url: 'u',
      policyUrl: 'p',
    });
    expect(m.subject).toBe('Your Nudgely trial ends in 3 days');
    expect(m.text).toMatch(/Nothing is charged/);
    expect(m.text).toMatch(/Order updates keep going/);
  });
});

describe('wallet statement labels', () => {
  it('names AI voice agent minutes and keeps other descriptions', async () => {
    const { walletEntryLabel, WALLET_ENTRY_LABELS } = await import('./index');
    expect(WALLET_ENTRY_LABELS.voice_minutes).toBe('AI voice agent minutes');
    expect(walletEntryLabel('voice_minutes', 'AI voice call, 2.5 min')).toBe(
      'AI voice agent minutes · 2.5 min',
    );
    expect(walletEntryLabel('voice_minutes', null)).toBe('AI voice agent minutes');
    expect(walletEntryLabel('topup', 'Wallet top-up ₹1,000')).toBe('Wallet top-up ₹1,000');
    expect(walletEntryLabel('message_debit', null)).toBe('Message charges');
    expect(walletEntryLabel('mystery', 'x')).toBe('x');
  });
});
