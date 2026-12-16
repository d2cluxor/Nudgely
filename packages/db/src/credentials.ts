import { randomUUID } from 'node:crypto';
import { DataKeyCache, openField, sealField, type KeyProvider } from '@nudgely/crypto';
import type { Queryable } from './with-workspace';

/**
 * Provider credential vault (doc 10 §9, sprint item S1-6).
 *
 * - One data key (DEK) per workspace, wrapped by KMS, kept in workspace_keys and reached only
 *   through app.get_workspace_data_key / app.put_workspace_data_key (SECURITY DEFINER).
 * - Each credential row also stores the wrapped DEK and key_version that sealed it, so rows stay
 *   readable after the workspace key rotates (until a re-encryption job moves them).
 * - AES-256-GCM, AAD = workspace_id | credential_id | key_version | purpose.
 * - The plaintext is only handed to a callback and zeroed afterwards. Never log it, never put
 *   it in a job payload (pass the credential id instead).
 *
 * All methods take a Queryable from withWorkspace(), so RLS scopes every statement.
 */
const KEY_PURPOSE = 'provider_credentials' as const;

export interface StoreCredentialInput {
  provider: string;
  purpose: string;
  secret: string;
  expiresAt?: Date;
}

export class CredentialVault {
  readonly #keys: KeyProvider;
  readonly #cache: DataKeyCache;

  constructor(keys: KeyProvider, cache = new DataKeyCache(keys)) {
    this.#keys = keys;
    this.#cache = cache;
  }

  async store(db: Queryable, workspaceId: string, input: StoreCredentialInput): Promise<{ id: string }> {
    const ctx = { workspaceId, purpose: KEY_PURPOSE };
    const key = await this.#activeKey(db, workspaceId);
    const dek = await this.#cache.get(key.wrapped, ctx, key.version);

    const id = randomUUID();
    const sealed = sealField(dek, input.secret, {
      workspaceId,
      credentialId: id,
      keyVersion: key.version,
      fieldName: input.purpose,
    });
    // sealField layout: 1-byte version | 12-byte nonce | 16-byte tag | ciphertext
    await db.query(
      `insert into provider_credentials
         (id, workspace_id, provider, purpose, ciphertext, nonce, auth_tag,
          wrapped_data_key, kms_key_arn, key_version, fingerprint, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        workspaceId,
        input.provider,
        input.purpose,
        sealed.subarray(29),
        sealed.subarray(1, 13),
        sealed.subarray(13, 29),
        key.wrapped,
        key.keyId,
        key.version,
        fingerprint(input.secret),
        input.expiresAt ?? null,
      ],
    );
    return { id };
  }

  /** Decrypts a live credential and passes it to fn; the buffer is zeroed when fn settles. */
  async use<T>(db: Queryable, workspaceId: string, credentialId: string, fn: (secret: Buffer) => Promise<T>): Promise<T> {
    const r = await db.query<{
      purpose: string;
      ciphertext: Buffer;
      nonce: Buffer;
      auth_tag: Buffer;
      wrapped_data_key: Buffer;
      key_version: number;
    }>(
      `select purpose, ciphertext, nonce, auth_tag, wrapped_data_key, key_version
         from provider_credentials
        where id = $1 and revoked_at is null and (expires_at is null or expires_at > now())`,
      [credentialId],
    );
    const row = r.rows[0];
    if (!row) throw new CredentialNotFoundError(credentialId);

    const dek = await this.#cache.get(row.wrapped_data_key, { workspaceId, purpose: KEY_PURPOSE }, row.key_version);
    const sealed = Buffer.concat([Buffer.from([0x01]), row.nonce, row.auth_tag, row.ciphertext]);
    const secret = openField(dek, sealed, {
      workspaceId,
      credentialId,
      keyVersion: row.key_version,
      fieldName: row.purpose,
    });
    try {
      return await fn(secret);
    } finally {
      secret.fill(0);
    }
  }

  /** Soft revoke (app_user has no DELETE on provider_credentials). Overwrites the ciphertext. */
  async revoke(db: Queryable, credentialId: string): Promise<boolean> {
    const r = await db.query(
      `update provider_credentials
          set revoked_at = now(), ciphertext = '\\x00'::bytea
        where id = $1 and revoked_at is null`,
      [credentialId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async #activeKey(db: Queryable, workspaceId: string): Promise<{ wrapped: Buffer; keyId: string; version: number }> {
    const existing = await db.query<{ wrapped_data_key: Buffer; kms_key_arn: string; key_version: number }>(
      'select * from app.get_workspace_data_key($1)',
      [KEY_PURPOSE],
    );
    const row = existing.rows[0];
    if (row) return { wrapped: row.wrapped_data_key, keyId: row.kms_key_arn, version: row.key_version };

    const dk = await this.#keys.generateDataKey({ workspaceId, purpose: KEY_PURPOSE });
    dk.plaintext.fill(0); // the cache unwraps on first use; don't keep a second plaintext copy
    const created = await db.query<{ v: number }>('select app.put_workspace_data_key($1, $2, $3) as v', [
      KEY_PURPOSE,
      dk.wrapped,
      dk.keyId,
    ]);
    return { wrapped: dk.wrapped, keyId: dk.keyId, version: created.rows[0]!.v };
  }
}

export class CredentialNotFoundError extends Error {
  constructor(credentialId: string) {
    super(`credential ${credentialId} not found, revoked or expired`);
    this.name = 'CredentialNotFoundError';
  }
}

/** UI hint only: last 4 characters. Short secrets get no fingerprint. */
function fingerprint(secret: string): string | null {
  return secret.length >= 16 ? `…${secret.slice(-4)}` : null;
}
