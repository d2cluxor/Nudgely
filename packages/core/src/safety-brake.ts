import type { WorkspaceRole } from './tenancy';

/**
 * Campaign safety brake (F3, migration 091; doc 07 §3.6 "auto-pause broadcasts"). While a
 * campaign sends, the worker looks at the latest attempts after every batch. When a warning
 * sign shows up the campaign is paused ("paused by the safety brake", with the reason and the
 * numbers), owners and admins are alerted, and it never restarts by itself: an owner or admin
 * resumes it (after confirming) or cancels it. After a resume only attempts made since then
 * count, so the same old failures do not trip it again at once.
 *
 * Signals (each needs a minimum sample, except the number's own state):
 * - failure rate over the last `window` attempts (Meta's per-person marketing cap, 131049, and
 *   billing holds are not counted: they do not hurt the number);
 * - blocks: customers who turned off marketing from the brand in WhatsApp (131050);
 * - Meta spam limits (131048) — a few are enough;
 * - opt-outs (STOP replies, unsubscribes) from people this campaign reached;
 * - the number's quality turning red, or the number being restricted or disconnected.
 */

export interface BrakeSettings {
  enabled: boolean;
  /** Pause when more than this share of recent attempts failed (percent). */
  failurePct: number;
  /** How many of the latest attempts to look at. */
  window: number;
  /** Fewest attempts (or people reached, for opt-outs) before a rate counts. */
  minSample: number;
  /** Pause when more than this share of recent attempts were blocked (percent). */
  blockPct: number;
  /** Pause when more than this share of people reached opted out (percent). */
  optOutPct: number;
  /** Pause after this many "spam limit" refusals from Meta. */
  spamLimitHits: number;
  /** Pause when the number's quality turns red. */
  onQualityRed: boolean;
}

export const DEFAULT_BRAKE_SETTINGS: BrakeSettings = {
  enabled: true,
  failurePct: 30,
  window: 200,
  minSample: 100,
  blockPct: 3,
  optOutPct: 2,
  spamLimitHits: 3,
  onQualityRed: true,
};

export const BRAKE_RANGES: Record<
  Exclude<keyof BrakeSettings, 'enabled' | 'onQualityRed'>,
  readonly [number, number]
> = {
  failurePct: [10, 90],
  window: [50, 2000],
  minSample: [20, 2000],
  blockPct: [0.5, 50],
  optOutPct: [0.5, 50],
  spamLimitHits: [1, 100],
};

function clamp(
  v: unknown,
  [lo, hi]: readonly [number, number],
  dflt: number,
  int: boolean,
): number {
  const x = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(x)) return dflt;
  const c = Math.min(hi, Math.max(lo, x));
  return int ? Math.round(c) : Math.round(c * 10) / 10;
}

export function sanitizeBrakeSettings(raw: unknown): BrakeSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_BRAKE_SETTINGS;
  const window = clamp(o.window, BRAKE_RANGES.window, d.window, true);
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : d.enabled,
    failurePct: clamp(o.failurePct, BRAKE_RANGES.failurePct, d.failurePct, false),
    window,
    // The sample can never be bigger than the window it is taken from.
    minSample: Math.min(
      window,
      clamp(o.minSample, BRAKE_RANGES.minSample, Math.min(d.minSample, window), true),
    ),
    blockPct: clamp(o.blockPct, BRAKE_RANGES.blockPct, d.blockPct, false),
    optOutPct: clamp(o.optOutPct, BRAKE_RANGES.optOutPct, d.optOutPct, false),
    spamLimitHits: clamp(o.spamLimitHits, BRAKE_RANGES.spamLimitHits, d.spamLimitHits, true),
    onQualityRed: typeof o.onQualityRed === 'boolean' ? o.onQualityRed : d.onQualityRed,
  };
}

export interface BrakeStats {
  /** Attempts in the window (sent, delivered, read or failed). */
  attempts: number;
  /** Failed attempts in the window that count (see above). */
  failed: number;
  /** Blocks in the window (131050). */
  blocked: number;
  /** Meta spam-limit refusals in the window (131048). */
  spamLimited: number;
  /** People this campaign reached since it started (or was resumed). */
  reached: number;
  /** Of those, how many opted out since. */
  optOuts: number;
  quality: string | null;
  accountStatus: string | null;
}

export type BrakeReason =
  'failure_rate' | 'blocks' | 'spam_limit' | 'opt_outs' | 'quality_red' | 'number_restricted';

export type BrakeDecision =
  | { trip: false }
  | { trip: true; reason: BrakeReason; text: string; detail: Record<string, number | string> };

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

/** Whether to pull the brake now. The first sign found wins (most serious first). */
export function evaluateBrake(s: BrakeStats, b: BrakeSettings): BrakeDecision {
  if (!b.enabled) return { trip: false };
  const status = (s.accountStatus ?? '').toLowerCase();
  if (status === 'restricted' || status === 'disconnected' || status === 'error')
    return {
      trip: true,
      reason: 'number_restricted',
      text: brakeText('number_restricted', { status }),
      detail: { status },
    };
  if (b.onQualityRed && (s.quality ?? '').toUpperCase() === 'RED')
    return {
      trip: true,
      reason: 'quality_red',
      text: brakeText('quality_red', {}),
      detail: { quality: 'RED' },
    };
  if (s.spamLimited >= b.spamLimitHits)
    return {
      trip: true,
      reason: 'spam_limit',
      text: brakeText('spam_limit', { hits: s.spamLimited }),
      detail: { hits: s.spamLimited, limit: b.spamLimitHits },
    };
  if (s.attempts >= b.minSample) {
    const fp = pct(s.failed, s.attempts);
    if (fp > b.failurePct)
      return {
        trip: true,
        reason: 'failure_rate',
        text: brakeText('failure_rate', {
          failed: s.failed,
          attempts: s.attempts,
          pct: fp,
          limit: b.failurePct,
        }),
        detail: { failed: s.failed, attempts: s.attempts, pct: fp, limit: b.failurePct },
      };
    const bp = pct(s.blocked, s.attempts);
    if (bp > b.blockPct)
      return {
        trip: true,
        reason: 'blocks',
        text: brakeText('blocks', {
          blocked: s.blocked,
          attempts: s.attempts,
          pct: bp,
          limit: b.blockPct,
        }),
        detail: { blocked: s.blocked, attempts: s.attempts, pct: bp, limit: b.blockPct },
      };
  }
  if (s.reached >= b.minSample) {
    const op = pct(s.optOuts, s.reached);
    if (op > b.optOutPct)
      return {
        trip: true,
        reason: 'opt_outs',
        text: brakeText('opt_outs', {
          optOuts: s.optOuts,
          reached: s.reached,
          pct: op,
          limit: b.optOutPct,
        }),
        detail: { optOuts: s.optOuts, reached: s.reached, pct: op, limit: b.optOutPct },
      };
  }
  return { trip: false };
}

const fmt = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-IN') : String(v ?? ''));

/** The reason in plain words, with the numbers. */
export function brakeText(reason: BrakeReason, d: Record<string, unknown>): string {
  switch (reason) {
    case 'failure_rate':
      return `${fmt(d.failed)} of the last ${fmt(d.attempts)} messages failed (${fmt(d.pct)}%, your limit is ${fmt(d.limit)}%).`;
    case 'blocks':
      return `${fmt(d.blocked)} of the last ${fmt(d.attempts)} customers had turned off your marketing messages (${fmt(d.pct)}%, your limit is ${fmt(d.limit)}%). Sending more can lower your quality rating.`;
    case 'spam_limit':
      return `Meta refused ${fmt(d.hits)} messages because too many earlier messages were blocked or reported as spam.`;
    case 'opt_outs':
      return `${fmt(d.optOuts)} of ${fmt(d.reached)} people reached replied STOP or unsubscribed (${fmt(d.pct)}%, your limit is ${fmt(d.limit)}%).`;
    case 'quality_red':
      return 'The WhatsApp number’s quality turned red: customers are blocking or reporting messages.';
    case 'number_restricted':
      return `The WhatsApp number is ${d.status === 'restricted' ? 'restricted by Meta' : 'not connected'}, so messages cannot be sent.`;
  }
}

export const BRAKE_REASON_LABELS: Record<BrakeReason, string> = {
  failure_rate: 'Too many failures',
  blocks: 'Customers blocking',
  spam_limit: 'Meta spam limit',
  opt_outs: 'Too many opt-outs',
  quality_red: 'Quality turned red',
  number_restricted: 'Number restricted',
};

/** Only owners and admins resume a campaign the brake stopped. */
export function canResumeBraked(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin';
}
