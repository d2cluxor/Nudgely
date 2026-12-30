/**
 * Block risk (G6): how likely a contact is to block the brand, report it or opt out after the
 * next marketing message. WhatsApp lowers a number's quality rating when people block or report
 * it, so leaving out the few most likely to do so protects the whole account.
 *
 * Nobody outside Meta knows who blocked whom across brands, so this uses only the brand's own
 * data: messages never read, long unread streaks, STOP replies, opt-outs on another channel,
 * Meta's "user stopped marketing" errors, little engagement after many sends, and how much
 * marketing they got lately. A logistic score with hand-set weights (HYPOTHESIS, to be refitted
 * per platform once enough opt-out labels exist); every factor that moved the score is returned
 * in plain words for the contact card.
 *
 * Keep this exclusion equal in both holdout groups: the send path applies it before the holdout
 * split matters (a held-out contact gets nothing anyway), and the lift report counts everyone
 * assigned, so the comparison stays fair.
 */

export interface BlockRiskFeatures {
  /** Marketing messages delivered (or read) in the last 7 / 30 / 90 days. */
  marketing7d: number;
  marketing30d: number;
  marketing90d: number;
  /** Of the 90-day marketing messages, how many were read. */
  read90d: number;
  /** Latest marketing messages in a row that were delivered and not read. */
  unreadStreak: number;
  /** Days since the last read, click or reply on any channel; null when never. */
  daysSinceEngaged: number | null;
  /** Times the contact replied STOP (or similar) in the past, even if they opted back in. */
  stopReplies: number;
  /** Opted out on another channel or purpose (email unsubscribe, SMS opt-out, withdrawn consent). */
  optedOutElsewhere: boolean;
  /** Meta errors 131050 (user stopped marketing) in 90 days. */
  stoppedMarketingErrors: number;
  /** Meta errors 131049 (per-user marketing limit) in 90 days. */
  marketingLimitErrors: number;
  /** Has ever placed an order. */
  everOrdered: boolean;
}

export type BlockRiskLevel = 'low' | 'medium' | 'high';

export interface BlockRiskFactor {
  key: string;
  label: string;
  /** Contribution to the log-odds (positive raises the risk). */
  weight: number;
}

export interface BlockRiskScore {
  /** 0..1 */
  score: number;
  level: BlockRiskLevel;
  /** Factors that moved the score, biggest first. */
  factors: BlockRiskFactor[];
}

/** HYPOTHESIS: weights on the log-odds scale. Base rate ≈ 4 % (intercept −3.2). */
export const BLOCK_RISK_WEIGHTS = {
  intercept: -3.2,
  neverRead: 1.6,
  unreadPerMessage: 0.18,
  unreadCap: 10,
  lowReadRate: 1.5,
  busyWeekPerMessage: 0.3,
  busyMonthPerMessage: 0.06,
  silent60: 0.6,
  silent120: 1.0,
  stopReply: 1.8,
  optedOutElsewhere: 1.2,
  stoppedMarketing: 1.5,
  marketingLimit: 0.3,
  marketingLimitCap: 3,
  customer: -0.7,
  engagedThisWeek: -1.0,
} as const;

/** HYPOTHESIS: score bands. */
export const BLOCK_RISK_THRESHOLDS = { high: 0.35, medium: 0.15 } as const;

export const BLOCK_RISK_INFO: Record<BlockRiskLevel, { label: string; hint: string }> = {
  low: { label: 'Low', hint: 'Reads your messages; unlikely to block.' },
  medium: { label: 'Medium', hint: 'Engaging less; send only your best messages.' },
  high: {
    label: 'High',
    hint: 'Likely to block or report. Left out of campaigns when "Leave out people likely to block" is on.',
  },
};

const W = BLOCK_RISK_WEIGHTS;
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function blockRiskLevel(score: number): BlockRiskLevel {
  if (score >= BLOCK_RISK_THRESHOLDS.high) return 'high';
  if (score >= BLOCK_RISK_THRESHOLDS.medium) return 'medium';
  return 'low';
}

/** Scores one contact from its features. */
export function scoreBlockRisk(f: BlockRiskFeatures): BlockRiskScore {
  const factors: BlockRiskFactor[] = [];
  const add = (key: string, label: string, weight: number) => {
    if (Math.abs(weight) > 1e-9)
      factors.push({ key, label, weight: Math.round(weight * 100) / 100 });
  };
  const sent = Math.max(f.marketing90d, 0);
  if (sent >= 3 && f.read90d === 0)
    add('never_read', `Has not read any of the last ${sent} marketing messages`, W.neverRead);
  else if (sent >= 3) {
    const rate = Math.min(f.read90d / sent, 1);
    if (rate < 0.5)
      add(
        'low_read_rate',
        `Reads only ${Math.round(rate * 100)}% of marketing messages`,
        (0.5 - rate) * W.lowReadRate,
      );
  }
  if (f.unreadStreak >= 2)
    add(
      'unread_streak',
      `Last ${f.unreadStreak} messages delivered but not read`,
      Math.min(f.unreadStreak, W.unreadCap) * W.unreadPerMessage,
    );
  if (f.marketing7d > 2)
    add(
      'busy_week',
      `Got ${f.marketing7d} marketing messages this week`,
      (f.marketing7d - 2) * W.busyWeekPerMessage,
    );
  if (f.marketing30d > 8)
    add(
      'busy_month',
      `Got ${f.marketing30d} marketing messages this month`,
      (f.marketing30d - 8) * W.busyMonthPerMessage,
    );
  if (f.daysSinceEngaged != null) {
    if (f.daysSinceEngaged > 120)
      add('silent', `No reads, taps or replies for ${f.daysSinceEngaged} days`, W.silent120);
    else if (f.daysSinceEngaged > 60)
      add('silent', `No reads, taps or replies for ${f.daysSinceEngaged} days`, W.silent60);
    else if (f.daysSinceEngaged <= 7)
      add('engaged', 'Read, tapped or replied in the last week', W.engagedThisWeek);
  }
  if (f.stopReplies > 0)
    add(
      'stop_reply',
      f.stopReplies === 1 ? 'Replied STOP before' : `Replied STOP ${f.stopReplies} times before`,
      W.stopReply,
    );
  if (f.optedOutElsewhere)
    add(
      'opted_out_elsewhere',
      'Opted out of email, SMS or another kind of message',
      W.optedOutElsewhere,
    );
  if (f.stoppedMarketingErrors > 0)
    add('stopped_marketing', 'Turned off marketing messages in WhatsApp', W.stoppedMarketing);
  if (f.marketingLimitErrors > 0)
    add(
      'marketing_limit',
      'Hit WhatsApp’s limit of marketing messages from businesses',
      Math.min(f.marketingLimitErrors, W.marketingLimitCap) * W.marketingLimit,
    );
  if (f.everOrdered) add('customer', 'Has bought from you', W.customer);
  const z = W.intercept + factors.reduce((s, x) => s + x.weight, 0);
  const score = Math.round(sigmoid(z) * 10_000) / 10_000;
  factors.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  return { score, level: blockRiskLevel(score), factors };
}

/**
 * Should new campaigns leave out high-risk contacts by default? Only when the WhatsApp number's
 * quality is already yellow or red (any connected number), so healthy brands are not surprised.
 */
export function blockRiskDefaultOn(qualityRatings: Array<string | null | undefined>): boolean {
  return qualityRatings.some((q) => {
    const v = (q ?? '').toUpperCase();
    return v === 'YELLOW' || v === 'RED' || v === 'MEDIUM' || v === 'LOW';
  });
}

/** Plain words for the review screen: "12 people likely to block are left out (…)". */
export function describeBlockRiskExclusion(
  n: number,
  topReasons: Array<{ label: string; n: number }>,
): string | null {
  if (n <= 0) return null;
  const who =
    n === 1
      ? '1 person likely to block is'
      : `${n.toLocaleString('en-IN')} people likely to block are`;
  const why = topReasons
    .filter((r) => r.n > 0)
    .slice(0, 3)
    .map((r) => `${r.label.toLowerCase()} (${r.n.toLocaleString('en-IN')})`)
    .join(', ');
  return `${who} left out to protect your quality rating${why ? `: ${why}` : ''}.`;
}

/** Short reason labels by factor key, for the review screen's counts. */
export const BLOCK_RISK_REASON_LABELS: Record<string, string> = {
  never_read: 'Never read',
  low_read_rate: 'Rarely read',
  unread_streak: 'Long unread streak',
  busy_week: 'Many messages this week',
  busy_month: 'Many messages this month',
  silent: 'Silent for months',
  stop_reply: 'Replied STOP before',
  opted_out_elsewhere: 'Opted out elsewhere',
  stopped_marketing: 'Turned off marketing',
  marketing_limit: 'Hit the marketing limit',
};
