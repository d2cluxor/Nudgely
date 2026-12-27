import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  DecryptCommand,
  GenerateDataKeyCommand,
  GenerateMacCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { createHmac } from 'node:crypto';

/**
 * Encryption context bound to every wrapped data key (doc 10 §9.2).
 * KMS refuses to unwrap a key if the context does not match, so a key copied
 * to another workspace row cannot be used.
 */
export interface KeyContext {
  workspaceId: string;
  purpose: 'provider_credentials' | 'webhook_secrets' | 'pseudonymisation';
}

export interface DataKey {
  /** 32-byte plaintext DEK. Keep in memory only; never log or persist. */
  plaintext: Buffer;
  /** Wrapped DEK, stored in workspace_keys.wrapped_data_key. */
  wrapped: Buffer;
  /** Key-encryption key id, stored in workspace_keys.kms_key_arn. */
  keyId: string;
}

/** Wraps and unwraps per-workspace data keys. AWS KMS in staging/prod, local KEK in dev/test. */
export interface KeyProvider {
  generateDataKey(ctx: KeyContext): Promise<DataKey>;
  decryptDataKey(wrapped: Buffer, ctx: KeyContext): Promise<Buffer>;
  /** Deterministic per-workspace erasure key: MAC("erasure-v1|" + workspaceId). Never stored. */
  erasureKey(workspaceId: string): Promise<Buffer>;
}

function contextString(ctx: KeyContext): string {
  return `workspace_id=${ctx.workspaceId};purpose=${ctx.purpose}`;
}

/**
 * Dev/test key provider. The KEK comes from an env var (32 bytes, base64).
 * Wrapped format: 12-byte nonce | 16-byte tag | 32-byte ciphertext, AAD = encryption context.
 * Must never be used in staging or production (doc 10 §8).
 */
export class LocalKeyProvider implements KeyProvider {
  readonly keyId: string;
  readonly #kek: Buffer;

  constructor(kekBase64: string, keyId = 'local-dev-kek') {
    const kek = Buffer.from(kekBase64, 'base64');
    if (kek.length !== 32) throw new Error('LocalKeyProvider: KEK must be 32 bytes (base64)');
    this.#kek = kek;
    this.keyId = keyId;
  }

  async generateDataKey(ctx: KeyContext): Promise<DataKey> {
    const plaintext = randomBytes(32);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#kek, nonce);
    cipher.setAAD(Buffer.from(contextString(ctx)));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      plaintext,
      wrapped: Buffer.concat([nonce, cipher.getAuthTag(), ct]),
      keyId: this.keyId,
    };
  }

  async decryptDataKey(wrapped: Buffer, ctx: KeyContext): Promise<Buffer> {
    if (wrapped.length !== 60) throw new Error('LocalKeyProvider: bad wrapped key length');
    const decipher = createDecipheriv('aes-256-gcm', this.#kek, wrapped.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(contextString(ctx)));
    decipher.setAuthTag(wrapped.subarray(12, 28));
    return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
  }

  async erasureKey(workspaceId: string): Promise<Buffer> {
    return createHmac('sha256', this.#kek).update(`erasure-v1|${workspaceId}`).digest();
  }
}

export interface AwsKmsKeyProviderOptions {
  /** KEK alias or ARN, e.g. alias/nudgely-prod-tenant-kek. */
  kekKeyId: string;
  /** HMAC_SHA_256 KMS key used for erasure keys, e.g. alias/nudgely-prod-erasure-hmac. */
  hmacKeyId: string;
  region?: string;
  client?: KMSClient;
}

/** AWS KMS key provider (ap-south-1). Uses EncryptionContext exactly as doc 10 §9.2. */
export class AwsKmsKeyProvider implements KeyProvider {
  readonly #client: KMSClient;
  readonly #opts: AwsKmsKeyProviderOptions;

  constructor(opts: AwsKmsKeyProviderOptions) {
    this.#opts = opts;
    this.#client = opts.client ?? new KMSClient({ region: opts.region ?? 'ap-south-1' });
  }

  async generateDataKey(ctx: KeyContext): Promise<DataKey> {
    const out = await this.#client.send(
      new GenerateDataKeyCommand({
        KeyId: this.#opts.kekKeyId,
        KeySpec: 'AES_256',
        EncryptionContext: { workspace_id: ctx.workspaceId, purpose: ctx.purpose },
      }),
    );
    if (!out.Plaintext || !out.CiphertextBlob || !out.KeyId) {
      throw new Error('KMS GenerateDataKey returned an incomplete response');
    }
    return {
      plaintext: Buffer.from(out.Plaintext),
      wrapped: Buffer.from(out.CiphertextBlob),
      keyId: out.KeyId,
    };
  }

  async decryptDataKey(wrapped: Buffer, ctx: KeyContext): Promise<Buffer> {
    const out = await this.#client.send(
      new DecryptCommand({
        CiphertextBlob: wrapped,
        EncryptionContext: { workspace_id: ctx.workspaceId, purpose: ctx.purpose },
      }),
    );
    if (!out.Plaintext) throw new Error('KMS Decrypt returned no plaintext');
    return Buffer.from(out.Plaintext);
  }

  async erasureKey(workspaceId: string): Promise<Buffer> {
    const out = await this.#client.send(
      new GenerateMacCommand({
        KeyId: this.#opts.hmacKeyId,
        MacAlgorithm: 'HMAC_SHA_256',
        Message: Buffer.from(`erasure-v1|${workspaceId}`),
      }),
    );
    if (!out.Mac) throw new Error('KMS GenerateMac returned no MAC');
    return Buffer.from(out.Mac);
  }
}
