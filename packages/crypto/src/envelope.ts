import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { KeyContext, KeyProvider } from './key-provider';

/**
 * Field-level AES-256-GCM for provider credentials (doc 10 §9.3).
 * Sealed format (bytea): 1-byte format version (0x01) | 12-byte nonce | 16-byte tag | ciphertext.
 * AAD = workspace_id | credential_id | key_version | field_name, so a ciphertext cannot be
 * moved to another row, field or key version without failing authentication.
 */
const FORMAT_V1 = 0x01;

export interface FieldBinding {
  workspaceId: string;
  credentialId: string;
  keyVersion: number;
  fieldName: string;
}

function aad(b: FieldBinding): Buffer {
  return Buffer.from(`${b.workspaceId}|${b.credentialId}|${b.keyVersion}|${b.fieldName}`);
}

export function sealField(dek: Buffer, plaintext: string | Buffer, binding: FieldBinding): Buffer {
  if (dek.length !== 32) throw new Error('sealField: DEK must be 32 bytes');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dek, nonce);
  cipher.setAAD(aad(binding));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([FORMAT_V1]), nonce, cipher.getAuthTag(), ct]);
}

export function openField(dek: Buffer, sealed: Buffer, binding: FieldBinding): Buffer {
  if (sealed.length < 29 || sealed[0] !== FORMAT_V1) throw new Error('openField: unknown format');
  const decipher = createDecipheriv('aes-256-gcm', dek, sealed.subarray(1, 13), {
    authTagLength: 16,
  });
  decipher.setAAD(aad(binding));
  decipher.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]);
}

/**
 * Caches unwrapped DEKs in process memory for at most 5 minutes (doc 10 §9.3).
 * Never put DEKs in Redis or any shared cache.
 */
export class DataKeyCache {
  readonly #entries = new Map<string, { dek: Buffer; expiresAt: number }>();

  constructor(
    private readonly provider: KeyProvider,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {
    if (ttlMs > 5 * 60_000) throw new Error('DataKeyCache: TTL may not exceed 5 minutes');
  }

  async get(wrapped: Buffer, ctx: KeyContext, keyVersion: number): Promise<Buffer> {
    const cacheKey = `${ctx.workspaceId}:${ctx.purpose}:${keyVersion}`;
    const hit = this.#entries.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) return hit.dek;
    if (hit) hit.dek.fill(0);
    const dek = await this.provider.decryptDataKey(wrapped, ctx);
    this.#entries.set(cacheKey, { dek, expiresAt: this.now() + this.ttlMs });
    return dek;
  }

  /** Zero and drop every cached key (call on shutdown or after rotation). */
  clear(): void {
    for (const e of this.#entries.values()) e.dek.fill(0);
    this.#entries.clear();
  }
}
