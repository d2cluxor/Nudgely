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
