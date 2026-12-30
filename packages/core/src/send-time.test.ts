import { describe, expect, it } from 'vitest';
import {
  SEND_TIME,
  bestAllowedHour,
  bestHourDistribution,
  bestTimeDeadline,
  bestTimeSlot,
  brandCurve,
  contactSendTime,
  eventWeight,
  hourHistogram,
  hourLabel,
  inverseSendWeight,
  istHour,
  type EngagementEvent,
} from './send-time';
import { inQuietHours } from './campaigns';

const now = new Date('2026-12-30T06:30:00Z'); // 12:00 IST
/** An instant `daysAgo` days before now at IST hour h, minute m. */
const ist = (daysAgo: number, h: number, m = 0) =>
  new Date(Date.UTC(2026, 11, 30 - daysAgo, h, m) - 330 * 60_000);
const quiet = { start: '21:00', end: '09:00' };
const flat = new Array(24).fill(1 / 24);

describe('weights and bias correction', () => {
  it('istHour', () => {
    expect(istHour(now)).toBe(12);
    expect(istHour(ist(0, 0, 15))).toBe(0);
    expect(istHour(ist(0, 23, 59))).toBe(23);
  });

  it('a quick read is prompted, a late read is chosen, a reply is strongest', () => {
    const sent = ist(1, 11);
    expect(eventWeight({ kind: 'read', at: ist(1, 11, 5), sentAt: sent }).prompted).toBe(true);
    expect(eventWeight({ kind: 'read', at: ist(1, 11, 5), sentAt: sent }).weight).toBeCloseTo(
      SEND_TIME.promptedWeight,
      10,
    );
    expect(eventWeight({ kind: 'read', at: ist(1, 20), sentAt: sent }).weight).toBe(1);
    // Delivery delay counts from delivery, not send.
    expect(
      eventWeight({ kind: 'read', at: ist(1, 20, 10), sentAt: sent, deliveredAt: ist(1, 20) })
        .prompted,
    ).toBe(true);
    expect(eventWeight({ kind: 'reply', at: ist(1, 22) }).weight).toBe(2);
    expect(eventWeight({ kind: 'click', at: ist(1, 15), sentAt: sent }).weight).toBe(1.5);
  });

  it('inverse send-hour frequency deflates hours we always send at', () => {
    const hours = new Array(24).fill(0);
    hours[11] = 12; // every message went at 11:00
    expect(inverseSendWeight(hours, 11)).toBe(SEND_TIME.inverseClip[0]);
    expect(inverseSendWeight(hours, 20)).toBe(1);
    expect(inverseSendWeight(undefined, 11)).toBe(1);
    const even = new Array(24).fill(1);
    expect(inverseSendWeight(even, 5)).toBeCloseTo(1, 10);
  });

  it('reads that only echo our send time lose to a few late evening reads', () => {
    const events: EngagementEvent[] = [];
    const sendHours = new Array(24).fill(0);
    for (let d = 1; d <= 10; d++) {
      events.push({ kind: 'read', at: ist(d, 11, 3), sentAt: ist(d, 11) }); // read 3 min after our 11:00 send
      sendHours[11]++;
    }
    for (let d = 1; d <= 3; d++)
      events.push({ kind: 'read', at: ist(d * 3, 20, 30), sentAt: ist(d * 3, 11) });
    const naive = new Array(24).fill(0);
    for (const e of events) naive[istHour(e.at)]++;
    expect(naive.indexOf(Math.max(...naive))).toBe(11); // uncorrected: 11:00 wins
    const h = hourHistogram({ events, sendHours }, now);
    const t = contactSendTime(h, flat, quiet);
    expect(t.source).toBe('contact');
    expect(t.bestHour).toBe(20);
  });

  it('recency decay and the window', () => {
    const old = hourHistogram({ events: [{ kind: 'reply', at: ist(200, 10) }] }, now);
    expect(old.events).toBe(0);
    const a = hourHistogram({ events: [{ kind: 'reply', at: ist(0, 10) }] }, now);
    const b = hourHistogram({ events: [{ kind: 'reply', at: ist(30, 10) }] }, now);
    expect(b.total / a.total).toBeCloseTo(0.5, 2);
    // Smoothing: neighbours get a share.
    expect(a.weights[9]).toBeGreaterThan(0);
    expect(a.weights[10]).toBeGreaterThan(a.weights[9]!);
  });
});

describe('brand curve and smoothing', () => {
  it('falls back to the brand curve with little data', () => {
    const brand = new Array(24).fill(0.01);
    brand[19] = 0.5;
    const one = hourHistogram({ events: [{ kind: 'reply', at: ist(1, 10) }] }, now);
    const t = contactSendTime(one, brand, quiet);
    expect(t.source).toBe('brand');
    expect(t.bestHour).toBe(19);
  });

  it('Bayesian smoothing: the posterior sits between own data and the brand', () => {
    const brand = new Array(24).fill(0.01);
    brand[19] = 0.77;
    const events: EngagementEvent[] = [1, 2, 3, 4, 5, 6].map((d) => ({
      kind: 'reply',
      at: ist(d, 10),
    }));
    const t = contactSendTime(hourHistogram({ events }, now), brand, quiet);
    expect(t.source).toBe('contact');
    expect(t.bestHour).toBe(10);
    expect(t.curve[19]).toBeGreaterThan(0.01);
    expect(t.curve.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 8);
    expect(t.confidence).toBeGreaterThan(0.5);
    expect(t.confidence).toBeLessThan(1);
  });

  it('brand curve counts each contact once and keeps the default as prior', () => {
    const empty = brandCurve([]);
    expect(empty.curve.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(bestAllowedHour(empty.curve, quiet)).toBe(20);
    const many = Array.from({ length: 200 }, () =>
      hourHistogram({ events: [{ kind: 'reply', at: ist(1, 13) }] }, now),
    );
    const busy = hourHistogram(
      {
        events: Array.from({ length: 500 }, (_, i) => ({
          kind: 'reply' as const,
          at: ist(1 + (i % 50), 22),
        })),
      },
      now,
    );
    const b = brandCurve([...many, busy]);
    expect(b.contacts).toBe(201);
    expect(bestAllowedHour(b.curve, quiet)).toBe(13);
  });

  it('never picks a quiet hour', () => {
    const c = new Array(24).fill(0);
    c[23] = 1;
    c[10] = 0.5;
    expect(bestAllowedHour(c, quiet)).toBe(10);
    expect(bestAllowedHour(c, null)).toBe(23);
  });
});

describe('scheduling at the best time', () => {
  const contactId = '0190f3a2-7a6b-7c3d-8e9f-0123456789ab';

  it('sends later today at the best hour', () => {
    const at = bestTimeSlot({ now, contactId, bestHour: 19, quiet });
    expect(istHour(at)).toBe(19);
    expect(at.getTime()).toBeGreaterThan(now.getTime());
    expect(at.getTime() - now.getTime()).toBeLessThan(24 * 3_600_000);
    expect(at.getUTCMinutes() % 60).toBeLessThan(60);
  });

  it('the best hour already passed today: tomorrow, within 24 h', () => {
    const at = bestTimeSlot({ now, contactId, bestHour: 10, quiet });
    expect(istHour(at)).toBe(10);
    expect(at.getTime() - now.getTime()).toBeGreaterThan(20 * 3_600_000);
    expect(at.getTime() - now.getTime()).toBeLessThanOrEqual(24 * 3_600_000);
  });

  it('the current hour sends now', () => {
    expect(bestTimeSlot({ now, contactId, bestHour: 12, quiet }).getTime()).toBe(now.getTime());
  });

  it('respects quiet hours and the deadline (template validity / offer end)', () => {
    // Best hour 23:00 is quiet: use the curve's next best allowed slot.
    const curve = new Array(24).fill(0);
    curve[23] = 1;
    curve[18] = 0.4;
    const at = bestTimeSlot({ now, contactId, bestHour: 23, curve, quiet });
    expect(inQuietHours(at, quiet)).toBe(false);
    expect(istHour(at)).toBe(18);
    // The offer ends at 15:00 IST: 19:00 is too late, the best slot before it wins.
    const deadline = ist(0, 15);
    const c2 = new Array(24).fill(0.1);
    c2[19] = 1;
    c2[14] = 0.5;
    const early = bestTimeSlot({ now, contactId, bestHour: 19, curve: c2, quiet, deadline });
    expect(early.getTime()).toBeLessThan(deadline.getTime());
    expect(istHour(early)).toBe(14);
    // Deadline already passed: now.
    expect(
      bestTimeSlot({ now, contactId, bestHour: 19, quiet, deadline: ist(1, 0) }).getTime(),
    ).toBe(now.getTime());
  });

  it('quiet start with every slot quiet before the deadline: the end of quiet hours', () => {
    const night = ist(0, 22); // 22:00 IST, quiet
    const at = bestTimeSlot({
      now: night,
      contactId,
      bestHour: 23,
      quiet,
      deadline: new Date(night.getTime() + 3_600_000),
    });
    expect(istHour(at)).toBe(9);
  });

  it('spreads minutes by contact and is deterministic', () => {
    const a = bestTimeSlot({ now, contactId, bestHour: 19, quiet });
    expect(bestTimeSlot({ now, contactId, bestHour: 19, quiet }).getTime()).toBe(a.getTime());
    const mins = new Set<number>();
    for (let i = 0; i < 50; i++)
      mins.add(bestTimeSlot({ now, contactId: `c-${i}`, bestHour: 19, quiet }).getUTCMinutes());
    expect(mins.size).toBeGreaterThan(10);
  });

  it('deadline is the earliest of 24 h, template validity and offer end', () => {
    expect(bestTimeDeadline({ now }).getTime()).toBe(now.getTime() + 24 * 3_600_000);
    expect(bestTimeDeadline({ now, templateTtlSeconds: 43_200 }).getTime()).toBe(
      now.getTime() + 12 * 3_600_000,
    );
    expect(bestTimeDeadline({ now, offerEndsAt: ist(0, 15) }).getTime()).toBe(ist(0, 15).getTime());
  });

  it('distribution and labels', () => {
    const d = bestHourDistribution([19, 19, 10, null, 99], 20);
    expect(d[19]).toBe(2);
    expect(d[10]).toBe(1);
    expect(d[20]).toBe(2);
    expect(d.reduce((a, b) => a + b, 0)).toBe(5);
    expect(hourLabel(0)).toBe('12 am');
    expect(hourLabel(12)).toBe('12 pm');
    expect(hourLabel(19)).toBe('7 pm');
    expect(hourLabel(9)).toBe('9 am');
  });
});
