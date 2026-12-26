import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';

/**
 * Identity normalisation (FR-CON-001, FR-CON-003). The same person must always produce the same
 * identity value, because identities are matched by HMAC of the normalised value.
 */
export type PhoneResult =
  { ok: true; e164: string; country?: string } | { ok: false; reason: 'empty' | 'invalid' };

/** Normalise to E.164, defaulting to India (+91) for national numbers. */
export function normalizePhone(
  raw: string | null | undefined,
  defaultCountry: CountryCode = 'IN',
): PhoneResult {
  const input = (raw ?? '').trim();
  if (!input) return { ok: false, reason: 'empty' };
  // "0091…" and "91XXXXXXXXXX" (12 digits, no +) are common in Indian exports.
  let candidate = input.replace(/^00/, '+');
  const digits = candidate.replace(/\D/g, '');
  if (
    !candidate.startsWith('+') &&
    defaultCountry === 'IN' &&
    digits.length === 12 &&
    digits.startsWith('91')
  ) {
    candidate = `+${digits}`;
  }
  const parsed = parsePhoneNumberFromString(candidate, defaultCountry);
  if (!parsed || !parsed.isValid()) return { ok: false, reason: 'invalid' };
  return { ok: true, e164: parsed.number, country: parsed.country };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  return EMAIL_RE.test(v) ? v : null;
}

// ---------------------------------------------------------------------------
// Consent (doc 00 §6.1, doc 07 §8). Mirrors enums in db/migrations/003.
// ---------------------------------------------------------------------------
export const CHANNELS = [
  'whatsapp',
  'email',
  'sms',
  'rcs',
  'instagram',
  'web_push',
  'voice',
] as const;
export type Channel = (typeof CHANNELS)[number];
/** Channels with consent in P1 (SMS arrives in P2). */
export const P1_CONSENT_CHANNELS = [
  'whatsapp',
  'email',
  'sms',
] as const satisfies readonly Channel[];

export const CONSENT_PURPOSES = ['marketing', 'transactional', 'service'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const CONSENT_ACTIONS = ['grant', 'withdraw', 'reconfirm'] as const;
export type ConsentAction = (typeof CONSENT_ACTIONS)[number];

export type ConsentState = 'granted' | 'withdrawn' | 'unknown';

/**
 * Pre-send consent decision for marketing/transactional (doc 07 §8.3). `service` depends on the
 * customer-service window and is decided by the messaging layer. Withdrawn always wins;
 * unknown is never enough. Suppression is checked separately (it survives erasure).
 */
export function consentAllows(
  purpose: Exclude<ConsentPurpose, 'service'>,
  state: ConsentState,
  opts: { orderDerivedTransactional?: boolean } = {},
): boolean {
  if (state === 'withdrawn') return false;
  if (state === 'granted') return true;
  // Derived transactional consent from a recent order: OPEN with counsel (doc 07 §8.4).
  return purpose === 'transactional' && Boolean(opts.orderDerivedTransactional);
}
