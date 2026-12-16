import { createHmac } from 'node:crypto';

/**
 * Erasure pseudonymisation (doc 00 §6.2, doc 10 §18.2): HMAC-SHA256 with the
 * per-workspace erasure key from KeyProvider.erasureKey(). Not plain SHA-256 + salt.
 * Inputs are normalised so the same phone/email always maps to the same token.
 */
export function pseudonymise(
  erasureKey: Buffer,
  kind: 'phone' | 'email' | 'external_id',
  value: string,
): string {
  const normalised = kind === 'email' ? value.trim().toLowerCase() : value.trim();
  return createHmac('sha256', erasureKey).update(`${kind}:${normalised}`).digest('hex');
}

/**
 * Identity lookup hash for contact_identities.value_hmac and suppression_list.address_hmac
 * (doc 07 §5.7): HMAC-SHA256(per-workspace erasure key, "<type>:<normalised value>").
 * Callers must normalise first (E.164 phones, lowercased emails).
 */
export function identityHmac(erasureKey: Buffer, type: string, normalisedValue: string): Buffer {
  return createHmac('sha256', erasureKey).update(`${type}:${normalisedValue}`).digest();
}
