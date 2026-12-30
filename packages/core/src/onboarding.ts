/**
 * Guided setup (onboarding wizard, BUILD-PLAN A6): store → WhatsApp number → consent notice →
 * first journey → Meta approval → first message. The data comes from the db layer; this file
 * decides the order, which step is current, and the starter content.
 */

export const SETUP_STEPS = ['store', 'whatsapp', 'notice', 'journey', 'approval', 'live'] as const;
export type SetupStepKey = (typeof SETUP_STEPS)[number];

/** Short step names, shared by the wizard and the platform console. */
export const SETUP_STEP_SHORT: Record<SetupStepKey, string> = {
  store: 'Store',
  whatsapp: 'WhatsApp number',
  notice: 'Consent notice',
  journey: 'First journey',
  approval: 'Meta approval',
  live: 'First message',
};

export function isSetupStep(v: unknown): v is SetupStepKey {
  return typeof v === 'string' && (SETUP_STEPS as readonly string[]).includes(v);
}

/** Journeys offered as a first journey, best first for Indian D2C brands. */
export const STARTER_PLAYBOOKS = [
  {
    key: 'cod_confirmation',
    pitch:
      'Ask every cash-on-delivery customer to confirm on WhatsApp before you ship. Fewer fake orders and returns (RTO).',
    needsStore: true,
  },
  {
    key: 'abandoned_cart_3_step',
    pitch:
      'Remind shoppers who left items in their cart, up to three times. The quickest way to win back sales.',
    needsStore: true,
  },
  {
    key: 'order_confirmation',
    pitch:
      'Send the order details on WhatsApp the moment someone buys. Customers stop calling to ask.',
    needsStore: true,
  },
  {
    key: 'welcome_series',
    pitch:
      'Welcome new WhatsApp subscribers (from your links and QR codes) with a short series and an optional code.',
    needsStore: false,
  },
] as const;
export type StarterPlaybookKey = (typeof STARTER_PLAYBOOKS)[number]['key'];

export function isStarterPlaybook(v: unknown): v is StarterPlaybookKey {
  return STARTER_PLAYBOOKS.some((p) => p.key === v);
}

/**
 * The standard WhatsApp marketing consent notice, filled in with the brand's name. Plain words:
 * what they get, on which channel, and how to stop (doc 07 §3).
 */
export function starterNoticeText(brand: string): string {
  const name = brand.replace(/\s+/g, ' ').trim().slice(0, 80) || 'us';
  return (
    `By sharing your WhatsApp number with ${name}, you agree to get offers, new launches and reminders ` +
    `(for example about items left in your cart) on WhatsApp. How often depends on what is on offer. ` +
    `Reply STOP at any time to stop these messages; order updates continue unless you reply STOP ALL.`
  );
}

/** The order-updates notice quoted when an order counts as agreement to order updates. */
export function starterOrderNoticeText(brand: string): string {
  const name = brand.replace(/\s+/g, ' ').trim().slice(0, 80) || 'us';
  return (
    `When you order from ${name} with your phone number, we send updates about that order on WhatsApp: ` +
    `confirmation, cash-on-delivery checks, shipping and delivery. Reply STOP ALL at any time to stop them.`
  );
}

export interface SetupFacts {
  store: boolean;
  whatsapp: boolean;
  notice: boolean;
  /** A journey exists (draft or active). */
  journey: boolean;
  /** Every template it needs is approved and the journey is on. */
  live: boolean;
  delivered: boolean;
}

export type StepState = 'done' | 'current' | 'todo';

/**
 * Which step to show. A step the merchant chose (?step=) wins; otherwise the first one not done.
 * "approval" is done when the journey is live; "live" when the first message is delivered.
 */
export function setupState(
  f: SetupFacts,
  chosen?: unknown,
): { current: SetupStepKey; states: Record<SetupStepKey, StepState>; done: number } {
  const done: Record<SetupStepKey, boolean> = {
    store: f.store,
    whatsapp: f.whatsapp,
    notice: f.notice,
    journey: f.journey,
    approval: f.live,
    live: f.delivered,
  };
  const first = SETUP_STEPS.find((k) => !done[k]) ?? 'live';
  const current = isSetupStep(chosen) ? chosen : first;
  const states = Object.fromEntries(
    SETUP_STEPS.map((k) => [k, k === current ? 'current' : done[k] ? 'done' : 'todo']),
  ) as Record<SetupStepKey, StepState>;
  return { current, states, done: SETUP_STEPS.filter((k) => done[k]).length };
}

/** Meta's messaging limit tiers in words a merchant understands. */
export function messagingLimitLabel(tier: string | null | undefined): string | null {
  if (!tier) return null;
  const t = tier.toUpperCase();
  const map: Record<string, string> = {
    TIER_50: '50 new customers a day',
    TIER_250: '250 new customers a day',
    TIER_1K: '1,000 new customers a day',
    TIER_2K: '2,000 new customers a day',
    TIER_10K: '10,000 new customers a day',
    TIER_100K: '100,000 new customers a day',
    TIER_UNLIMITED: 'No daily limit',
    UNLIMITED: 'No daily limit',
  };
  return map[t] ?? tier;
}

export function qualityLabel(
  rating: string | null | undefined,
): { label: string; tone: 'good' | 'warn' | 'bad' } | null {
  if (!rating) return null;
  const r = rating.toUpperCase();
  if (r === 'GREEN' || r === 'HIGH') return { label: 'High quality', tone: 'good' };
  if (r === 'YELLOW' || r === 'MEDIUM')
    return { label: 'Medium quality: fewer marketing messages for a while', tone: 'warn' };
  if (r === 'RED' || r === 'LOW')
    return { label: 'Low quality: Meta may lower your limit', tone: 'bad' };
  return { label: rating, tone: 'good' };
}
