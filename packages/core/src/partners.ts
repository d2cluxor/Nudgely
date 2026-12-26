/**
 * Agency and partner program (doc 01 §11.3).
 *
 * An agency signs up once, links its client brands (by creating them, or by the brand entering the
 * agency's code), and opens each brand with the access the brand grants. Agency staff in a brand
 * are partner seats: they do not count against the brand's seat limit.
 *
 * Commission: a share of each paid subscription invoice (before tax) of a linked brand, for the
 * first 12 months after the link. The share depends on the agency's tier, set by how many linked
 * brands are paying. Nudgely staff can set a custom share per agency. These numbers are proposals
 * (HYPOTHESIS in doc 01) until the program terms are signed off; the database mirrors them in
 * app.partner_tier_rate().
 */

export const PARTNER_TIERS = ['registered', 'silver', 'gold'] as const;
export type PartnerTier = (typeof PARTNER_TIERS)[number];

export const PARTNER_TIER_INFO: Record<
  PartnerTier,
  { label: string; minPaying: number; ratePercent: number }
> = {
  registered: { label: 'Registered', minPaying: 0, ratePercent: 15 },
  silver: { label: 'Silver', minPaying: 5, ratePercent: 20 },
  gold: { label: 'Gold', minPaying: 15, ratePercent: 25 },
};

/** Months after the link during which a brand's invoices earn commission. */
export const COMMISSION_MONTHS = 12;

/** What an agency's staff can do in a client brand. 'none' keeps the link (and commission) only. */
export const PARTNER_ACCESS = ['none', 'analyst', 'marketer', 'admin'] as const;
export type PartnerAccess = (typeof PARTNER_ACCESS)[number];

export const PARTNER_ACCESS_INFO: Record<PartnerAccess, { label: string; description: string }> = {
  none: { label: 'No access', description: 'The agency is credited but cannot open your account.' },
  analyst: {
    label: 'Reports only',
    description: 'Can see reports and lists. Phone numbers stay masked.',
  },
  marketer: {
    label: 'Run campaigns',
    description: 'Can build and send campaigns, journeys and templates. No billing or team.',
  },
  admin: {
    label: 'Full admin',
    description: 'Everything except billing ownership and deleting the account.',
  },
};

export function isPartnerAccess(v: unknown): v is PartnerAccess {
  return typeof v === 'string' && (PARTNER_ACCESS as readonly string[]).includes(v);
}

export function tierFor(payingClients: number): PartnerTier {
  if (payingClients >= PARTNER_TIER_INFO.gold.minPaying) return 'gold';
  if (payingClients >= PARTNER_TIER_INFO.silver.minPaying) return 'silver';
  return 'registered';
}

/** The share in percent: a custom share set by Nudgely wins over the tier's. */
export function commissionRate(tier: PartnerTier, overridePercent?: number | null): number {
  if (overridePercent !== null && overridePercent !== undefined) return overridePercent;
  return PARTNER_TIER_INFO[tier].ratePercent;
}

/** Commission in paise for an invoice subtotal in paise, rounded down to the paisa. */
export function commissionMinor(subtotalMinor: number, ratePercent: number): number {
  if (!Number.isFinite(subtotalMinor) || subtotalMinor <= 0) return 0;
  return Math.floor((subtotalMinor * Math.round(ratePercent * 100)) / 10_000);
}

/** Whether an invoice paid at `paidAt` falls in the commission window of a link made at `linkedAt`. */
export function inCommissionWindow(linkedAt: Date, paidAt: Date): boolean {
  if (paidAt < linkedAt) return false;
  const end = new Date(linkedAt);
  end.setUTCMonth(end.getUTCMonth() + COMMISSION_MONTHS);
  return paidAt < end;
}

/** The next tier and how many more paying brands reach it, or null at the top. */
export function nextTier(payingClients: number): { tier: PartnerTier; needed: number } | null {
  const current = tierFor(payingClients);
  const i = PARTNER_TIERS.indexOf(current);
  const next = PARTNER_TIERS[i + 1];
  if (!next) return null;
  return { tier: next, needed: PARTNER_TIER_INFO[next].minPaying - payingClients };
}

/** Partner codes: 4–20 letters, digits or dashes, shown in capitals. */
export const PARTNER_CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,18}[A-Z0-9]$/;

export function cleanPartnerCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase().replace(/\s+/g, '');
  return PARTNER_CODE_RE.test(code) ? code : null;
}

/** A first code from the agency's name: "Rose & Thorn Digital" → "ROSETHORN". */
export function suggestPartnerCode(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/&/g, ' ')
    .replace(/[^A-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter(
      (w) => w && !['THE', 'AND', 'DIGITAL', 'AGENCY', 'MEDIA', 'LLP', 'PVT', 'LTD'].includes(w),
    );
  let code = words.join('').slice(0, 12);
  if (code.length < 4) code = (code + 'PARTNER').slice(0, 8);
  return code;
}

/** Brand colour for white label: a 6-digit hex colour, or null. */
export function cleanBrandColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(v) ? v : null;
}
