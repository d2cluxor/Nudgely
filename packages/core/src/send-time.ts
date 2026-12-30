/**
 * Send-time optimisation (G5): each contact's best hour of the day (India time), from when they
 * actually engage: WhatsApp read receipts, email opens, link clicks and their own messages.
 * Pure math, no I/O; the nightly job feeds it events and stores the result on contacts.
 *
 * The bias problem: a read is mostly "when the message arrived", not "when this person likes to
 * read". If a brand always sends at 11:00, reads cluster at 11:00 and the model would only learn
 * the brand's own habit. Corrections, in order:
 * 1. Read delay. A read within READ_PROMPT_MINUTES of delivery (or send) was prompted by the
 *    notification: it gets a small weight. A read that came hours later is the person choosing
 *    when to look, and counts fully. Inbound replies the person started are the strongest signal.
 * 2. Inverse send-hour frequency. Prompted events at hours where this contact got many messages
 *    are divided by how over-represented that hour is among their sends (clipped), so an hour
 *    does not win just because we sent there often.
 * 3. Recency: half-life of HALF_LIFE_DAYS, events older than WINDOW_DAYS ignored.
 * 4. A little circular smoothing (neighbouring hours share weight).
 * 5. Bayesian smoothing toward the brand's curve: PRIOR_STRENGTH pseudo-events, so five events do
 *    not overfit and a contact with no data simply gets the brand's best hour.
 *
 * Every constant marked HYPOTHESIS is a starting point to tune.
 */
import { IST_OFFSET_MINUTES, inQuietHours, nextSendableTime, type QuietHours } from './campaigns';
import { holdoutBucket } from './holdouts';

export type EngagementKind = 'read' | 'click' | 'reply';

export interface EngagementEvent {
  kind: EngagementKind;
  at: Date;
  /** When the message being read or clicked was sent / delivered (null for replies). */
  sentAt?: Date | null;
  deliveredAt?: Date | null;
}

export interface SendTimeInput {
  events: EngagementEvent[];
  /** How many marketing messages the contact got at each IST hour (24 numbers), last WINDOW_DAYS. */
  sendHours?: number[];
}

/** HYPOTHESIS constants (Mautic uses 60 days and ≥ 5 interactions; we decay instead of cutting). */
export const SEND_TIME = {
  windowDays: 90,
  halfLifeDays: 30,
  /** A read sooner than this after delivery was prompted by the notification. */
  readPromptMinutes: 30,
  /** Weight of a prompted read/click versus a chosen one. */
  promptedWeight: 0.25,
  kindWeight: { read: 1, click: 1.5, reply: 2 } as Record<EngagementKind, number>,
  /** Inverse send-hour weight is clipped to this range. */
  inverseClip: [0.25, 4] as [number, number],
  /** Pseudo-events pulling a contact's curve toward the brand curve. */
  priorStrength: 5,
  /** Fewer raw events than this: the brand's best hour is used. */
  minEvents: 3,
  /** Brand curve: pseudo-weight of the default India curve. */
  brandPriorStrength: 50,
} as const;

/**
 * Default India engagement curve (IST, hour 0..23) used when a brand has no data of its own.
 * HYPOTHESIS: late morning and evening peaks, little at night. Normalised on use.
 */
export const DEFAULT_HOUR_CURVE: readonly number[] = [
  0.3, 0.2, 0.1, 0.1, 0.1, 0.2, 0.5, 1.0, 1.6, 2.2, 2.8, 3.0, 3.0, 3.0, 2.8, 2.6, 2.6, 2.8, 3.2,
  3.8, 4.2, 4.0, 2.6, 1.2,
];

const DAY = 86_400_000;
const norm = (v: readonly number[]): number[] => {
  const s = v.reduce((a, b) => a + b, 0);
  return s > 0 ? v.map((x) => x / s) : v.map(() => 1 / v.length);
};

/** IST hour (0..23) of an instant. */
export function istHour(at: Date, offset = IST_OFFSET_MINUTES): number {
  return Math.floor(((((at.getTime() / 60_000 + offset) % 1440) + 1440) % 1440) / 60);
}

/** Weight of one event before recency: kind × (prompted ? small : 1). */
export function eventWeight(e: EngagementEvent): { weight: number; prompted: boolean } {
  const base = SEND_TIME.kindWeight[e.kind];
  if (e.kind === 'reply') return { weight: base, prompted: false };
  const ref = e.deliveredAt ?? e.sentAt ?? null;
  if (!ref) return { weight: base * SEND_TIME.promptedWeight, prompted: true };
  const lagMin = (e.at.getTime() - ref.getTime()) / 60_000;
  const prompted = lagMin < SEND_TIME.readPromptMinutes;
  return { weight: prompted ? base * SEND_TIME.promptedWeight : base, prompted };
}

/**
 * Multiplier for prompted events at `hour` from the contact's send-hour counts: 1 / (share × 24),
 * clipped. Hours we never sent at get 1 (the event can't have been caused by our send pattern).
 */
export function inverseSendWeight(sendHours: number[] | undefined, hour: number): number {
  if (!sendHours) return 1;
  const total = sendHours.reduce((a, b) => a + b, 0);
  const at = sendHours[hour] ?? 0;
  if (!total || !at) return 1;
  const share = at / total;
  const [lo, hi] = SEND_TIME.inverseClip;
  return Math.min(hi, Math.max(lo, 1 / (share * 24)));
}

export interface HourHistogram {
  /** Weighted counts per IST hour. */
  weights: number[];
  /** Sum of weights (effective events). */
  total: number;
  /** Raw events counted (inside the window). */
  events: number;
}

/** Bias-corrected, decayed, lightly smoothed hour histogram of one contact. */
export function hourHistogram(input: SendTimeInput, now: Date): HourHistogram {
  const raw = new Array<number>(24).fill(0);
  let events = 0;
  for (const e of input.events) {
    const age = (now.getTime() - e.at.getTime()) / DAY;
    if (age < 0 || age > SEND_TIME.windowDays) continue;
    const { weight, prompted } = eventWeight(e);
    const hour = istHour(e.at);
    const inv = prompted ? inverseSendWeight(input.sendHours, hour) : 1;
    raw[hour]! += weight * inv * 0.5 ** (age / SEND_TIME.halfLifeDays);
    events++;
  }
  // Circular kernel 0.25 / 0.5 / 0.25: someone who reads at 20:00 is likely free at 19:00–21:00.
  const weights = raw.map(
    (_, h) => 0.25 * raw[(h + 23) % 24]! + 0.5 * raw[h]! + 0.25 * raw[(h + 1) % 24]!,
  );
  return { weights, total: weights.reduce((a, b) => a + b, 0), events };
}

/**
 * Brand curve: the default curve as a prior plus every contact's histogram, each normalised so
 * that one very active contact counts as one voice. Returns probabilities summing to 1.
 */
export function brandCurve(histograms: HourHistogram[]): { curve: number[]; contacts: number } {
  const acc = norm(DEFAULT_HOUR_CURVE).map((x) => x * SEND_TIME.brandPriorStrength);
  let contacts = 0;
  for (const h of histograms) {
    if (h.total <= 0) continue;
    contacts++;
    for (let i = 0; i < 24; i++) acc[i]! += h.weights[i]! / h.total;
  }
  return { curve: norm(acc), contacts };
}

export interface ContactSendTime {
  /** Best IST hour (0..23) outside quiet hours. */
  bestHour: number;
  /** Posterior probabilities per hour (sum 1). */
  curve: number[];
  /** Raw events in the window. */
  events: number;
  /** total / (total + priorStrength): how much is the contact's own data, 0..1. */
  confidence: number;
  source: 'contact' | 'brand';
}

/** The best hour in `curve` that is outside quiet hours (ties: the earlier hour). */
export function bestAllowedHour(curve: number[], quiet?: QuietHours | null): number {
  let best = -1;
  for (let h = 0; h < 24; h++) {
    if (quiet && hourInQuiet(h, quiet)) continue;
    if (best < 0 || curve[h]! > curve[best]!) best = h;
  }
  return best < 0 ? curve.indexOf(Math.max(...curve)) : best;
}

/** True when the whole IST hour h:00 starts inside quiet hours. */
function hourInQuiet(h: number, quiet: QuietHours): boolean {
  // 2026-01-01T00:00 IST = 2025-12-31T18:30Z; any fixed day works.
  const at = new Date(Date.UTC(2025, 11, 31, 18, 30) + h * 3_600_000);
  return inQuietHours(at, quiet);
}

/** One contact's best time, smoothed toward the brand curve. */
export function contactSendTime(
  hist: HourHistogram,
  brand: number[],
  quiet?: QuietHours | null,
): ContactSendTime {
  const k = SEND_TIME.priorStrength;
  const curve = hist.weights.map((w, h) => (w + k * brand[h]!) / (hist.total + k));
  const own = hist.events >= SEND_TIME.minEvents && hist.total > 0;
  const use = own ? curve : brand;
  return {
    bestHour: bestAllowedHour(use, quiet),
    curve: own ? curve : brand.slice(),
    events: hist.events,
    confidence: hist.total / (hist.total + k),
    source: own ? 'contact' : 'brand',
  };
}

// ---------------------------------------------------------------------------
// Scheduling a campaign "at each person's best time within the next 24 h"
// ---------------------------------------------------------------------------
export const BEST_TIME_WINDOW_HOURS = 24;

export interface BestTimeSlotInput {
  /** When the campaign starts. */
  now: Date;
  contactId: string;
  /** The contact's best hour (or the brand's when the contact has little data). */
  bestHour: number;
  /** Optional ranking of all hours (the contact's curve); the best hour wins when absent. */
  curve?: number[] | null;
  quiet: QuietHours;
  /** Owner/admin allowed sending in quiet hours. */
  quietOverride?: boolean;
  /** Latest moment the message may go: min(24 h, template validity, offer end). */
  deadline?: Date | null;
}

/**
 * When to send this contact's message. Looks at every IST hour slot between now and the deadline
 * (at most 24 h), drops slots in quiet hours, and picks the one the contact's curve likes best
 * (the best hour, or the next-best hour that fits before the deadline). Inside the chosen hour
 * the minute is spread by a hash of the contact id (0–44), so a big audience doesn't hit Meta in
 * one second. If the slot is the current hour, the message goes now. Frequency caps are applied
 * by the send gate at the moment of sending.
 */
export function bestTimeSlot(i: BestTimeSlotInput): Date {
  const now = i.now.getTime();
  const end = Math.min(
    now + BEST_TIME_WINDOW_HOURS * 3_600_000,
    i.deadline ? i.deadline.getTime() : Infinity,
  );
  if (end <= now) return i.now;
  const score = (h: number) =>
    i.curve && i.curve.length === 24 ? i.curve[h]! : h === i.bestHour ? 1 : 0;
  const minute = holdoutBucket(i.contactId, 'send-time') % 45;
  const hourMs = 3_600_000;
  // Start of the current IST hour (IST is a whole-hour-and-a-half offset; align to IST hours).
  const off = IST_OFFSET_MINUTES * 60_000;
  const firstHour = Math.floor((now + off) / hourMs) * hourMs - off;
  let best: { at: number; s: number } | null = null;
  for (let k = 0; k <= BEST_TIME_WINDOW_HOURS; k++) {
    const slotStart = firstHour + k * hourMs;
    let at = Math.max(slotStart + minute * 60_000, now);
    if (k === 0) at = now; // the current hour: send right away
    if (at >= end) break;
    if (!i.quietOverride && inQuietHours(new Date(at), i.quiet)) continue;
    const s = score(istHour(new Date(at)));
    // Strictly better wins, so among equals the earliest slot is used.
    if (!best || s > best.s) best = { at, s };
  }
  if (best) return new Date(best.at);
  // Every slot before the deadline is in quiet hours: the earliest allowed moment.
  return i.quietOverride ? i.now : nextSendableTime(i.now, i.quiet);
}

/** Latest send time for a best-time campaign: 24 h, the template's validity, the offer end. */
export function bestTimeDeadline(i: {
  now: Date;
  templateTtlSeconds?: number | null;
  offerEndsAt?: Date | null;
}): Date {
  const ends = [i.now.getTime() + BEST_TIME_WINDOW_HOURS * 3_600_000];
  if (i.templateTtlSeconds && i.templateTtlSeconds > 0)
    ends.push(i.now.getTime() + i.templateTtlSeconds * 1000);
  if (i.offerEndsAt) ends.push(i.offerEndsAt.getTime());
  return new Date(Math.min(...ends));
}

/** Histogram of best hours for the campaign setup chart: 24 counts. */
export function bestHourDistribution(
  hours: Array<number | null | undefined>,
  fallback: number,
): number[] {
  const out = new Array<number>(24).fill(0);
  for (const h of hours) out[h != null && h >= 0 && h < 24 ? h : fallback]!++;
  return out;
}

/** "7 pm" style label for an IST hour. */
export function hourLabel(h: number): string {
  const x = ((h % 24) + 24) % 24;
  if (x === 0) return '12 am';
  if (x === 12) return '12 pm';
  return x < 12 ? `${x} am` : `${x - 12} pm`;
}
