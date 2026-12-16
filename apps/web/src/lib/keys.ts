import 'server-only';
import { AwsKmsKeyProvider, LocalKeyProvider, type KeyProvider } from '@nudgely/crypto';
import { IdentityHasher } from '@nudgely/db';

// One key provider per process (doc 10 §8): AWS KMS in staging/prod, a local KEK in dev/test.
const g = globalThis as unknown as {
  __nudgelyKeys?: KeyProvider;
  __nudgelyHasher?: IdentityHasher;
};

export function keyProvider(): KeyProvider {
  if (g.__nudgelyKeys) return g.__nudgelyKeys;
  const kek = process.env.KMS_TENANT_KEK_ID;
  const hmac = process.env.KMS_ERASURE_HMAC_KEY_ID;
  if (kek && hmac) {
    g.__nudgelyKeys = new AwsKmsKeyProvider({
      kekKeyId: kek,
      hmacKeyId: hmac,
      region: process.env.AWS_REGION,
    });
  } else if (process.env.LOCAL_KEK_BASE64) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_LOCAL_KEK !== '1') {
      throw new Error(
        'LOCAL_KEK_BASE64 is for dev/test only; set KMS_TENANT_KEK_ID and KMS_ERASURE_HMAC_KEY_ID',
      );
    }
    g.__nudgelyKeys = new LocalKeyProvider(process.env.LOCAL_KEK_BASE64);
  } else {
    throw new Error(
      'No key provider: set KMS_TENANT_KEK_ID + KMS_ERASURE_HMAC_KEY_ID, or LOCAL_KEK_BASE64 in dev',
    );
  }
  return g.__nudgelyKeys;
}

export function identityHasher(): IdentityHasher {
  g.__nudgelyHasher ??= new IdentityHasher(keyProvider());
  return g.__nudgelyHasher;
}
