import 'server-only';
import { keyProviderFromEnv, type KeyProvider } from '@nudgely/crypto';
import { IdentityHasher } from '@nudgely/db';

// One key provider per process (doc 10 §8): AWS KMS in staging/prod, a local KEK in dev/test.
const g = globalThis as unknown as {
  __nudgelyKeys?: KeyProvider;
  __nudgelyHasher?: IdentityHasher;
};

export function keyProvider(): KeyProvider {
  g.__nudgelyKeys ??= keyProviderFromEnv(process.env);
  return g.__nudgelyKeys;
}

export function identityHasher(): IdentityHasher {
  g.__nudgelyHasher ??= new IdentityHasher(keyProvider());
  return g.__nudgelyHasher;
}
