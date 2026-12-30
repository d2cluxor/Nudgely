/**
 * Max price per marketing message (G11): Meta's "max price" for the Marketing Messages API
 * (open beta since 1 Oct 2026, GA planned for Q2 2027).
 *
 * How Meta does it (developers.facebook.com/documentation/business-messaging/whatsapp/
 * marketing-messages/pricing, read 30 Dec 2026):
 * - The cap lives on the TEMPLATE: `optimization_spec { bid_amount, bid_strategy:
 *   "LOWEST_COST_WITH_BID_CAP" }`, where bid_amount is the most paid per 1,000 deliveries in the
 *   account currency's smallest unit (₹0.87 a message = 87 paise × 1,000 = 87000). Meta charges
 *   the cap or less.
 * - Each message may scale it with `bid_spec: { per_message_bid_multiplier: "<float>" }` in the
 *   /marketing_messages send body (default 1). Meta recommends setting the template to the
 *   highest acceptable price and scaling down per message, which is what we do.
 * - Only the Marketing Messages API takes it: the plain Cloud API refuses a capped template
 *   (131061). Not with BSUID recipients (131062). 131065: max price is not offered in the
 *   customer's country; 131066 (from Mar 2027): held back for quality or price.
 * - The delivered/read webhook carries `pricing.cost { amount, currency }` in rupees (base unit)
 *   and the category `marketing_lite_dynamic`.
 * - A template update takes up to an hour to reach Meta's delivery system.
 *
 * Amounts here: caps are integer paise per DELIVERED message, which is what brands think in.
 */

/** Our bounds for a cap per delivered message: ₹0.10 to ₹20. */
export const MAX_PRICE_LIMITS = { minPaise: 10, maxPaise: 2000 } as const;

/** Meta's limit on a multiplier (stated for country overrides; we apply it per message too). */
export const MAX_PRICE_MULTIPLIER_MAX = 10;
/** Below this the multiplier is too small to mean anything; we raise the template cap instead. */
export const MAX_PRICE_MULTIPLIER_MIN = 0.05;

export const MAX_PRICE_BID_STRATEGY = 'LOWEST_COST_WITH_BID_CAP';

/** Error codes from Meta's max price reference. */
export const MAX_PRICE_CODES = {
  cloudApiRefused: '131061',
  bsuidRefused: '131062',
  countryUnavailable: '131065',
  heldBack: '131066',
} as const;

export type MaxPriceUnavailableAction = 'send_uncapped' | 'skip';
export const MAX_PRICE_UNAVAILABLE_OPTIONS: ReadonlyArray<{
  value: MaxPriceUnavailableAction;
  label: string;
  hint: string;
}> = [
  {
    value: 'send_uncapped',
    label: 'Send at the normal rate',
    hint: 'The template’s cap is turned off and the message goes at Meta’s published rate.',
  },
  {
    value: 'skip',
    label: 'Skip those customers',
    hint: 'Nobody is charged more than your cap; customers in those countries do not get the message.',
  },
];

export interface MaxPriceSettings {
  enabled: boolean;
  defaultCapPaise: number | null;
  unavailableAction: MaxPriceUnavailableAction;
  /** A higher cap for likely buyers; null means one cap for everyone. */
  buyerCapPaise: number | null;
  /** Countries (ISO alpha-2) where Meta answered 131065. */
  unsupportedCountries: string[];
}

export const DEFAULT_MAX_PRICE_SETTINGS: MaxPriceSettings = {
  enabled: false,
  defaultCapPaise: null,
  unavailableAction: 'send_uncapped',
  buyerCapPaise: null,
  unsupportedCountries: [],
};

export type CampaignMaxPriceMode = 'default' | 'off' | 'custom';
export interface CampaignMaxPrice {
  mode: CampaignMaxPriceMode;
  capPaise: number | null;
  buyerCapPaise: number | null;
}

/** "₹0.80" style text for a cap in paise. */
export function formatCapPaise(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}

/** Rupees typed per message ("0.75", "₹1", "1.2") → integer paise, or null. */
export function capRupeesToPaise(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  const s = String(input).replace(/[₹,\s]/g, '');
  if (!s) return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const [r, p = ''] = s.split('.');
  return Number(r) * 100 + Number((p + '00').slice(0, 2));
}

/** Problems with a cap (and the optional buyer cap) in plain words; empty when fine. */
export function validateCaps(
  capPaise: number | null,
  buyerCapPaise: number | null,
  opts: { required?: boolean } = {},
): string[] {
  const errs: string[] = [];
  const L = MAX_PRICE_LIMITS;
  const range = `between ${formatCapPaise(L.minPaise)} and ${formatCapPaise(L.maxPaise)} a message`;
  if (capPaise === null) {
    if (opts.required) errs.push('Enter the most you will pay per delivered message.');
  } else if (!Number.isInteger(capPaise) || capPaise < L.minPaise || capPaise > L.maxPaise)
    errs.push(`Set the max price ${range}.`);
  if (buyerCapPaise !== null) {
    if (
      !Number.isInteger(buyerCapPaise) ||
      buyerCapPaise < L.minPaise ||
      buyerCapPaise > L.maxPaise
    )
      errs.push(`Set the likely-buyer max price ${range}.`);
    else if (capPaise !== null && buyerCapPaise < capPaise)
      errs.push('The likely-buyer max price should be at least the normal max price.');
  }
  return errs;
}

/** The caps a campaign uses: its own, the brand's, or none (rate card). */
export function effectiveCaps(
  brand: MaxPriceSettings,
  campaign: CampaignMaxPrice,
): { capPaise: number; buyerCapPaise: number | null } | null {
  if (campaign.mode === 'off') return null;
  if (campaign.mode === 'custom') {
    if (!campaign.capPaise) return null;
    return {
      capPaise: campaign.capPaise,
      buyerCapPaise:
        campaign.buyerCapPaise && campaign.buyerCapPaise > campaign.capPaise
          ? campaign.buyerCapPaise
          : null,
    };
  }
  if (!brand.enabled || !brand.defaultCapPaise) return null;
  return {
    capPaise: brand.defaultCapPaise,
    buyerCapPaise:
      brand.buyerCapPaise && brand.buyerCapPaise > brand.defaultCapPaise
        ? brand.buyerCapPaise
        : null,
  };
}

/**
 * Can this send carry a cap? Only marketing templates on the Marketing Messages API of a real Meta
 * number, sent to a phone number (not a BSUID).
 */
export function maxPriceApplies(input: {
  provider: string;
  category: string | null | undefined;
  route: 'mm_api' | 'cloud_api';
  toPhone: boolean;
}): boolean {
  return (
    input.provider === 'meta_cloud' &&
    input.category === 'marketing' &&
    input.route === 'mm_api' &&
    input.toPhone
  );
}

/** Template bid_amount (paise per 1,000 deliveries) for a cap per delivered message. */
export const bidAmountForCap = (capPaise: number): number => Math.round(capPaise * 1000);
/** Cap per delivered message (paise, may be fractional) from a template bid_amount. */
export const capForBidAmount = (bidAmount: number): number => bidAmount / 1000;

/**
 * The template cap to set at Meta: the highest cap this send needs (Meta's advice: the template
 * at the highest acceptable price, scaled down per message). Null when no cap is needed. When the
 * template already has a cap that every message can reach with a multiplier in range, keep it
 * (template edits are rate-limited and take up to an hour to apply).
 */
export function templateBidFor(
  caps: { capPaise: number; buyerCapPaise: number | null } | null,
  currentBid: number | null,
): number | null {
  if (!caps) return currentBid;
  const top = bidAmountForCap(Math.max(caps.capPaise, caps.buyerCapPaise ?? 0));
  const low = bidAmountForCap(caps.capPaise);
  if (currentBid && currentBid >= top && low / currentBid >= MAX_PRICE_MULTIPLIER_MIN)
    return currentBid;
  return top;
}

/**
 * `per_message_bid_multiplier` for a message: its cap divided by the template's cap, to 4
 * decimals, kept within (0, 10]. Null when the message needs no multiplier (exactly 1).
 */
export function bidMultiplier(capPaise: number, templateBid: number): number | null {
  if (!(templateBid > 0) || !(capPaise > 0)) return null;
  const m = Math.round((bidAmountForCap(capPaise) / templateBid) * 10_000) / 10_000;
  const clamped = Math.min(Math.max(m, 0.0001), MAX_PRICE_MULTIPLIER_MAX);
  return clamped === 1 ? null : clamped;
}

/** The send-body piece Meta reads (only ever sent to /marketing_messages). */
export function bidSpecFor(
  multiplier: number | null | undefined,
): { bid_spec: { per_message_bid_multiplier: string } } | Record<string, never> {
  return multiplier && multiplier > 0 && multiplier !== 1
    ? { bid_spec: { per_message_bid_multiplier: String(multiplier) } }
    : {};
}

/** The template update body: set a cap, or go back to the rate card with both fields null. */
export function optimizationSpec(bidAmount: number | null): {
  optimization_spec: Record<string, unknown>;
} {
  return bidAmount
    ? {
        optimization_spec: {
          bid_amount: Math.round(bidAmount),
          bid_strategy: MAX_PRICE_BID_STRATEGY,
        },
      }
    : { optimization_spec: { bid_amount: null, bid_strategy: null } };
}

// ---------------------------------------------------------------------------
// Likely buyers (tiered caps)
// ---------------------------------------------------------------------------

export interface BuyerSignals {
  /** BG/NBD probability the customer is still active (contacts.p_alive). */
  pAlive: number | null;
  /** Expected orders in the next 90 days (contacts.expected_orders_90d). */
  expectedOrders90d: number | null;
  /** Predicted next order date (contacts.next_order_on). */
  nextOrderOn: Date | string | null;
}

/** Thresholds for "likely buyer"; also used in SQL (see db/max-price.ts). */
export const LIKELY_BUYER = {
  minPAlive: 0.6,
  minExpectedOrders90d: 0.3,
  dueWithinDays: 14,
} as const;

/**
 * A likely buyer: active with repeat orders expected soon, or their predicted next order is due
 * within two weeks (from the existing predictions, migration 073). No prediction = not a buyer.
 */
export function isLikelyBuyer(s: BuyerSignals, now: Date): boolean {
  const pAlive = s.pAlive === null ? null : Number(s.pAlive);
  const exp = s.expectedOrders90d === null ? null : Number(s.expectedOrders90d);
  if (
    pAlive !== null &&
    exp !== null &&
    pAlive >= LIKELY_BUYER.minPAlive &&
    exp >= LIKELY_BUYER.minExpectedOrders90d
  )
    return true;
  if (s.nextOrderOn && (pAlive === null || pAlive >= LIKELY_BUYER.minPAlive / 2)) {
    const due = new Date(s.nextOrderOn).getTime();
    if (Number.isFinite(due) && due - now.getTime() <= LIKELY_BUYER.dueWithinDays * 86_400_000)
      return true;
  }
  return false;
}

/** The cap for one message: the buyer cap for likely buyers, else the normal cap. */
export function capForMessage(
  caps: { capPaise: number; buyerCapPaise: number | null },
  likelyBuyer: boolean,
): number {
  return likelyBuyer && caps.buyerCapPaise ? caps.buyerCapPaise : caps.capPaise;
}

// ---------------------------------------------------------------------------
// Countries and 131065
// ---------------------------------------------------------------------------

/** Calling code → ISO country, longest first (only the ones our brands meet; unknown = null). */
const CALLING_CODES: Array<[string, string]> = [
  ['971', 'AE'],
  ['966', 'SA'],
  ['974', 'QA'],
  ['968', 'OM'],
  ['965', 'KW'],
  ['973', 'BH'],
  ['977', 'NP'],
  ['880', 'BD'],
  ['94', 'LK'],
  ['91', 'IN'],
  ['65', 'SG'],
  ['60', 'MY'],
  ['61', 'AU'],
  ['64', 'NZ'],
  ['44', 'GB'],
  ['49', 'DE'],
  ['33', 'FR'],
  ['31', 'NL'],
  ['62', 'ID'],
  ['63', 'PH'],
  ['66', 'TH'],
  ['55', 'BR'],
  ['52', 'MX'],
  ['27', 'ZA'],
  ['1', 'US'],
];

/** Country of an E.164 number from its calling code (North America counts as US). */
export function countryOfPhone(e164: string | null | undefined): string | null {
  const d = (e164 ?? '').replace(/^\+/, '');
  if (!/^\d{6,15}$/.test(d)) return null;
  for (const [code, iso] of CALLING_CODES) if (d.startsWith(code)) return iso;
  return null;
}

export type MaxPriceDecision =
  | { kind: 'cap'; capPaise: number }
  | { kind: 'uncapped' }
  | { kind: 'skip'; reason: 'max_price_unavailable' };

/**
 * What to do for one recipient: no cap needed; capped; or (Meta said 131065 for their country
 * before) the brand's choice of sending at the normal rate or skipping.
 */
export function maxPriceDecision(input: {
  caps: { capPaise: number; buyerCapPaise: number | null } | null;
  likelyBuyer: boolean;
  country: string | null;
  settings: Pick<MaxPriceSettings, 'unavailableAction' | 'unsupportedCountries'>;
}): MaxPriceDecision {
  if (!input.caps) return { kind: 'uncapped' };
  if (input.country && input.settings.unsupportedCountries.includes(input.country))
    return input.settings.unavailableAction === 'skip'
      ? { kind: 'skip', reason: 'max_price_unavailable' }
      : { kind: 'uncapped' };
  return { kind: 'cap', capPaise: capForMessage(input.caps, input.likelyBuyer) };
}

/** What a 131065 failure turns into: retry once at the normal rate (template cap off), or fail. */
export function on131065(action: MaxPriceUnavailableAction): 'retry_uncapped' | 'fail' {
  return action === 'send_uncapped' ? 'retry_uncapped' : 'fail';
}

// ---------------------------------------------------------------------------
// Cost estimate and the actual price
// ---------------------------------------------------------------------------

/** Meta's India marketing rate per message in paise (planning rate, see campaigns.ts). */
export const MARKETING_RATE_PAISE_IN = 86.31;

export interface MaxPriceEstimate {
  /** The most the campaign can cost at the caps (Meta charges the cap or less), in rupees. */
  upToInr: number;
  /** At Meta's published rate, for comparison, in rupees. */
  rateCardInr: number;
  capPaise: number;
  buyerCapPaise: number | null;
  buyers: number;
  others: number;
  /** The cap is below Meta's published rate: fewer messages may be delivered. */
  belowRate: boolean;
}

/** "Up to ₹X": every sendable message delivered at its cap (Meta charges per delivery). */
export function maxPriceEstimate(input: {
  sendable: number;
  buyers: number;
  caps: { capPaise: number; buyerCapPaise: number | null };
  ratePaise?: number;
}): MaxPriceEstimate {
  const sendable = Math.max(0, Math.floor(input.sendable));
  const buyers = input.caps.buyerCapPaise
    ? Math.min(Math.max(0, Math.floor(input.buyers)), sendable)
    : 0;
  const others = sendable - buyers;
  const rate = input.ratePaise ?? MARKETING_RATE_PAISE_IN;
  const upToPaise =
    others * input.caps.capPaise + buyers * (input.caps.buyerCapPaise ?? input.caps.capPaise);
  return {
    upToInr: Math.round(upToPaise) / 100,
    rateCardInr: Math.round(sendable * rate) / 100,
    capPaise: input.caps.capPaise,
    buyerCapPaise: input.caps.buyerCapPaise,
    buyers,
    others,
    belowRate: input.caps.capPaise < rate,
  };
}

/** `pricing.cost` from a status webhook: amount in the currency's base unit (rupees). */
export function parsePricingCost(raw: unknown): { amount: number; currency: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const amount =
    typeof o.amount === 'number' ? o.amount : typeof o.amount === 'string' ? Number(o.amount) : NaN;
  const currency = typeof o.currency === 'string' ? o.currency.toUpperCase() : '';
  if (!Number.isFinite(amount) || amount < 0 || amount > 1000 || !/^[A-Z]{3}$/.test(currency))
    return null;
  return { amount: Math.round(amount * 100_000) / 100_000, currency };
}

/** The max-price pricing category in webhooks. */
export const MAX_PRICE_PRICING_CATEGORY = 'marketing_lite_dynamic';
