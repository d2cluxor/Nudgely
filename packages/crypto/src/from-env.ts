import { AwsKmsKeyProvider, LocalKeyProvider, type KeyProvider } from './key-provider';

/**
 * One key provider per process (doc 10 §8): AWS KMS in staging/prod, a local KEK in dev/test.
 * Shared by the web app and the worker so both pick keys the same way.
 */
export function keyProviderFromEnv(env: Record<string, string | undefined>): KeyProvider {
  const kek = env.KMS_TENANT_KEK_ID;
  const hmac = env.KMS_ERASURE_HMAC_KEY_ID;
  if (kek && hmac)
    return new AwsKmsKeyProvider({ kekKeyId: kek, hmacKeyId: hmac, region: env.AWS_REGION });
  if (env.LOCAL_KEK_BASE64) {
    if (env.NODE_ENV === 'production' && env.ALLOW_LOCAL_KEK !== '1') {
      throw new Error(
        'LOCAL_KEK_BASE64 is for dev/test only; set KMS_TENANT_KEK_ID and KMS_ERASURE_HMAC_KEY_ID',
      );
    }
    return new LocalKeyProvider(env.LOCAL_KEK_BASE64);
  }
  throw new Error(
    'No key provider: set KMS_TENANT_KEK_ID + KMS_ERASURE_HMAC_KEY_ID, or LOCAL_KEK_BASE64 in dev',
  );
}
