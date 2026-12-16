import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * API keys (doc 06 §2, doc 10 §10), matching the api_keys table in db/migrations/007:
 *   full key   = "<prefix>.<secret>"
 *   prefix     = "pk_live_" | "pk_test_" + 8 chars [a-z0-9]   (stored, unique, indexed)
 *   secret     = 32 random bytes, base62
 *   key_hash   = HMAC-SHA256(server pepper, full key)          (32 bytes, stored)
 * The plaintext key is shown once and never stored.
 */
export type ApiKeyEnvironment = 'live' | 'test';

const PREFIX_RE = /^pk_(live|test)_[a-z0-9]{8}$/;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const LOWER_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomString(alphabet: string, length: number): string {
  // Rejection sampling avoids modulo bias.
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < limit) out += alphabet[byte % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export interface GeneratedApiKey {
  fullKey: string;
  prefix: string;
  hash: Buffer;
}

export function generateApiKey(env: ApiKeyEnvironment, pepper: Buffer): GeneratedApiKey {
  const prefix = `pk_${env}_${randomString(LOWER_ALNUM, 8)}`;
  const fullKey = `${prefix}.${randomString(BASE62, 43)}`; // 43 base62 chars ≈ 256 bits
  return { fullKey, prefix, hash: hashApiKey(fullKey, pepper) };
}

export function hashApiKey(fullKey: string, pepper: Buffer): Buffer {
  return createHmac('sha256', pepper).update(fullKey).digest();
}

/** Splits a presented key; returns null for anything malformed (caller answers 401). */
export function parseApiKey(
  presented: string,
): { prefix: string; environment: ApiKeyEnvironment } | null {
  const dot = presented.indexOf('.');
  if (dot < 0) return null;
  const prefix = presented.slice(0, dot);
  const match = PREFIX_RE.exec(prefix);
  if (!match || presented.length - dot - 1 < 32) return null;
  return { prefix, environment: match[1] as ApiKeyEnvironment };
}

export function verifyApiKeyHash(presented: string, storedHash: Buffer, pepper: Buffer): boolean {
  const computed = hashApiKey(presented, pepper);
  return computed.length === storedHash.length && timingSafeEqual(computed, storedHash);
}
