/**
 * Loyalty programs (BUILD-PLAN C4), Nector first.
 *
 * Nector sends a webhook for loyalty events (points rewarded, points about to expire, coupon
 * issued, VIP tier changed, referral reward). The brand pastes our per-brand webhook address
 * into Nector and adds our secret header (Nector lets a brand add up to 10 headers). Nector's
 * own "webhook secret" signing is not documented, so we do not rely on it.
 *
 * Payload notes (Nector help centre, "Event details sent to external integrations"):
 * - The topic is e.g. `walletreward_create`; with a prefix set in Nector it is `<prefix>.<topic>`.
 * - Empty, null and false values arrive as "" (0 stays 0).
 * - `user_*` fields always describe the person the message is for (in referral events: the
 *   referrer for referrernotify_create).
 * - No event id is documented, so duplicates are recognised from the event's own fields.
 */

export const LOYALTY_PROVIDERS = ['nector'] as const;
export type LoyaltyProvider = (typeof LOYALTY_PROVIDERS)[number];

/** Header the brand adds in Nector; its value is shown once in Settings → Loyalty. */
export const LOYALTY_SECRET_HEADER = 'x-nudgely-secret';

export const LOYALTY_EVENT_KINDS = [
  'points_earned',
  'points_expiring',
  'coupon_issued',
  'tier_changed',
  'referral_reward',
  'profile',
] as const;
export type LoyaltyEventKind = (typeof LOYALTY_EVENT_KINDS)[number];

export const LOYALTY_KIND_LABELS: Record<LoyaltyEventKind, string> = {
  points_earned: 'Points earned',
  points_expiring: 'Points about to expire',
  coupon_issued: 'Coupon issued',
  tier_changed: 'Tier changed',
  referral_reward: 'Referral reward',
  profile: 'Profile update',
};

/** Domain event type per kind (profile updates start nothing). */
export const LOYALTY_DOMAIN_EVENTS: Partial<Record<LoyaltyEventKind, string>> = {
  points_earned: 'loyalty.points_earned',
  points_expiring: 'loyalty.points_expiring',
  coupon_issued: 'loyalty.coupon_issued',
  tier_changed: 'loyalty.tier_changed',
  referral_reward: 'loyalty.referral_reward',
};

/** Nector topic → our kind. Other topics are accepted and ignored. */
const NECTOR_TOPICS: Record<string, LoyaltyEventKind> = {
  walletreward_create: 'points_earned',
  coinexpirynotify_create: 'points_expiring',
  coupon_create: 'coupon_issued',
  viptier_create: 'tier_changed',
  viptier_update: 'tier_changed',
  referrernotify_create: 'referral_reward',
  lead_create: 'profile',
  lead_update: 'profile',
};

export const NECTOR_TOPIC_NAMES = Object.keys(NECTOR_TOPICS);

export interface LoyaltyEvent {
  kind: LoyaltyEventKind;
  topic: string;
  customer: {
    phone: string | null;
    email: string | null;
    name: string | null;
    externalId: string | null;
  };
  /** Points in this event (earned, or about to expire). */
  points: number | null;
  /** Balance after this event. */
  balance: number | null;
  couponCode: string | null;
  /** Readable coupon expiry, as Nector formats it. */
  couponExpiry: string | null;
  /** Points expiry date (ISO date, YYYY-MM-DD). */
  expiresOn: string | null;
  tier: string | null;
  tierDirection: 'up' | 'down' | null;
  referralCode: string | null;
  referralLink: string | null;
  /** What the brand calls its points ("coins", "Chai Points"). */
  pointsName: string | null;
  /** Fields that make two deliveries of the same event identical. */
  dedupeParts: string[];
}

export type LoyaltyParse =
  { ok: true; event: LoyaltyEvent } | { ok: false; reason: string; topic: string | null };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Nector sends "" for empty; trim and cap strings. */
function str(o: Obj, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 500);
  }
  return null;
}
function num(o: Obj, ...keys: string[]): number | null {
  for (const k of keys) {
    const v = o[k];
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    if (Number.isFinite(n)) return Math.round(n * 100) / 100;
  }
  return null;
}
function isoDate(v: string | null): string | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
function httpUrl(v: string | null): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** The topic without the brand's prefix: "nector.walletreward_create" → "walletreward_create". */
export function nectorTopic(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const t = raw.trim().toLowerCase();
  const last = t.includes('.') ? t.slice(t.lastIndexOf('.') + 1) : t;
  return /^[a-z_]{3,60}$/.test(last) ? last : null;
}

/**
 * Reads one Nector webhook. The topic may come from a header (passed in) or the body
 * (`topic`, `event`, `event_topic`); the properties may be at the top level or under
 * `data` / `properties`.
 */
export function parseNectorWebhook(body: unknown, headerTopic?: string | null): LoyaltyParse {
  if (!isObj(body)) return { ok: false, reason: 'not_json_object', topic: null };
  const p: Obj = isObj(body.data) ? body.data : isObj(body.properties) ? body.properties : body;
  const topic = nectorTopic(
    headerTopic ?? str(body, 'topic', 'event', 'event_topic', 'event_name') ?? str(p, 'topic'),
  );
  if (!topic) return { ok: false, reason: 'no_topic', topic: null };
  const kind = NECTOR_TOPICS[topic];
  if (!kind) return { ok: false, reason: 'topic_not_used', topic };
  const lead = topic.startsWith('lead_');
  const customer = {
    phone: str(p, 'user_mobile_with_country_code', 'user_mobile', ...(lead ? ['mobile'] : [])),
    email: str(p, 'user_email', ...(lead ? ['email'] : [])),
    name: str(p, 'user_name', ...(lead ? ['name'] : [])),
    externalId: str(p, 'user_customer_id', ...(lead ? ['customer_id'] : [])),
  };
  if (!customer.phone && !customer.email) return { ok: false, reason: 'no_customer', topic };

  const balance = num(
    p,
    'closing_balance',
    'user_available_balance',
    ...(lead ? ['available'] : []),
  );
  const base: LoyaltyEvent = {
    kind,
    topic,
    customer,
    points: null,
    balance,
    couponCode: null,
    couponExpiry: null,
    expiresOn: null,
    tier: str(p, 'user_tier', ...(lead ? ['tier'] : [])),
    tierDirection: null,
    referralCode: str(p, 'user_referral_code', ...(lead ? ['referral_code'] : [])),
    // "user_referral_coupon_code" is documented as the referral link despite its name.
    referralLink: httpUrl(
      str(p, 'user_new_referral_link', 'user_referral_link', 'user_referral_coupon_code'),
    ),
    pointsName: str(p, 'business_coin_name'),
    dedupeParts: [],
  };
  const who = customer.externalId ?? customer.phone ?? customer.email ?? '';

  if (kind === 'points_earned') {
    // walletreward_create also fires on redeem, revert, adjust, expiry, import: keep earning only.
    const op = str(p, 'operation');
    const type = str(p, 'type');
    if (op && op !== 'cr') return { ok: false, reason: 'not_an_earning', topic };
    if (type && type !== 'reward') return { ok: false, reason: 'not_an_earning', topic };
    const amount = num(p, 'amount');
    if (amount == null || amount <= 0) return { ok: false, reason: 'no_points', topic };
    base.points = amount;
    base.dedupeParts = [
      topic,
      who,
      String(amount),
      String(balance ?? ''),
      str(p, 'transacted_at') ?? str(p, 'title') ?? '',
    ];
  } else if (kind === 'points_expiring') {
    const amount = num(p, 'wallet_expiry_amount');
    if (amount == null || amount <= 0) return { ok: false, reason: 'no_points', topic };
    base.points = amount;
    base.expiresOn = isoDate(str(p, 'wallet_expiry_estimated_on'));
    base.dedupeParts = [
      topic,
      who,
      String(amount),
      base.expiresOn ?? '',
      str(p, 'wallet_expiry_notify_generated_on') ?? '',
    ];
  } else if (kind === 'coupon_issued') {
    const code = str(p, 'value', 'coupon_value');
    if (!code) return { ok: false, reason: 'no_coupon', topic };
    base.couponCode = code.slice(0, 60);
    base.couponExpiry = str(p, 'formatted_expire', 'coupon_formatted_expire');
    base.dedupeParts = [topic, who, base.couponCode];
  } else if (kind === 'tier_changed') {
    const tier = str(p, 'formatted_tier', 'tier');
    if (!tier) return { ok: false, reason: 'no_tier', topic };
    base.tier = tier.slice(0, 60);
    const dir = str(p, 'direction');
    base.tierDirection = dir === 'up' || dir === 'down' ? dir : null;
    base.dedupeParts = [
      topic === 'viptier_update' ? 'viptier_create' : topic,
      who,
      base.tier,
      str(p, 'tier_changed_at') ?? '',
    ];
  } else if (kind === 'referral_reward') {
    const code = str(p, 'coupon_value');
    const pts = num(p, 'wallettransaction_amount');
    if (!code && (pts == null || pts <= 0)) return { ok: false, reason: 'no_reward', topic };
    base.couponCode = code ? code.slice(0, 60) : null;
    base.couponExpiry = str(p, 'coupon_formatted_expire');
    base.points = pts != null && pts > 0 ? pts : null;
    if (base.points != null) base.balance = num(p, 'wallettransaction_closing_balance') ?? balance;
    base.dedupeParts = [
      topic,
      who,
      code ?? '',
      String(pts ?? ''),
      str(p, 'referred_to_name') ?? '',
      str(p, 'order_name') ?? '',
    ];
  } else {
    // lead_create / lead_update: keep the balance, tier and referral link in step only.
    base.tier = str(p, 'formatted_tier', 'tier', 'user_tier') ?? base.tier;
    base.dedupeParts = [
      topic,
      who,
      String(balance ?? ''),
      base.tier ?? '',
      str(p, 'updated_at') ?? new Date().toISOString().slice(0, 16),
    ];
  }
  return { ok: true, event: base };
}

/** Points as people read them: 1250 → "1,250", 12.5 → "12.5". */
export function formatPoints(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n)) return null;
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(n);
}

/** "2026-11-07" → "7 Nov 2026". */
export function formatLoyaltyDate(iso: string | null | undefined): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
}

/** Long random key for the webhook address (URL-safe). */
export const LOYALTY_KEY_RE = /^[A-Za-z0-9_-]{24,64}$/;
