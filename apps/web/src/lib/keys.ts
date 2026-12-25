import 'server-only';
import { createHmac } from 'node:crypto';
import { keyProviderFromEnv, type KeyProvider } from '@nudgely/crypto';
import { CredentialVault, IdentityHasher } from '@nudgely/db';

// One key provider per process (doc 10 §8): AWS KMS in staging/prod, a local KEK in dev/test.
const g = globalThis as unknown as {
  __nudgelyKeys?: KeyProvider;
  __nudgelyHasher?: IdentityHasher;
  __nudgelyVault?: CredentialVault;
};

export function keyProvider(): KeyProvider {
  g.__nudgelyKeys ??= keyProviderFromEnv(process.env);
  return g.__nudgelyKeys;
}

export function identityHasher(): IdentityHasher {
  g.__nudgelyHasher ??= new IdentityHasher(keyProvider());
  return g.__nudgelyHasher;
}

/** Encrypted provider secrets (webhook signing secrets today). */
export function credentialVault(): CredentialVault {
  g.__nudgelyVault ??= new CredentialVault(keyProvider());
  return g.__nudgelyVault;
}

/**
 * Pepper for API key hashes (doc 06 §3): API_KEY_PEPPER_BASE64, 32+ random bytes. In dev and
 * tests, without it, one is derived from the local KEK so keys work out of the box.
 */
export function apiKeyPepper(): Buffer {
  const g2 = globalThis as unknown as { __nudgelyPepper?: Buffer };
  if (g2.__nudgelyPepper) return g2.__nudgelyPepper;
  const raw = process.env.API_KEY_PEPPER_BASE64;
  let pepper: Buffer;
  if (raw) pepper = Buffer.from(raw, 'base64');
  else if (
    process.env.LOCAL_KEK_BASE64 &&
    (process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCAL_KEK === '1')
  )
    pepper = createHmac('sha256', Buffer.from(process.env.LOCAL_KEK_BASE64, 'base64'))
      .update('nudgely-api-key-pepper')
      .digest();
  else throw new Error('Set API_KEY_PEPPER_BASE64 (32+ random bytes, base64) to use API keys');
  if (pepper.length < 32) throw new Error('API_KEY_PEPPER_BASE64 must decode to at least 32 bytes');
  g2.__nudgelyPepper = pepper;
  return pepper;
}
