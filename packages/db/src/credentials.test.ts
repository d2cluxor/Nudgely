import { randomBytes } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialNotFoundError, CredentialVault, createPool, withWorkspace } from './index';

// Needs the database prepared by db/tests/run_validation.sh (see with-workspace.test.ts).
const url = process.env.DATABASE_URL_TEST;
// Fresh workspaces per run: the SQL fixtures already hold placeholder keys for brand-a/brand-b.
const WS_A = randomUUID();
const WS_B = randomUUID();

describe.skipIf(!url)('CredentialVault against Postgres', () => {
  const pool = createPool(url ?? '');
  afterAll(() => pool.end());
  beforeAll(async () => {
    // Fixture setup as the connecting superuser (bypasses RLS), like rls_isolation_test.sql.
    for (const ws of [WS_A, WS_B]) {
      await pool.query('insert into workspaces (id, name, slug) values ($1, $2, $3)', [ws, `Vault ${ws}`, `vault-${ws}`]);
    }
  });
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const asA = <T>(fn: Parameters<typeof withWorkspace<T>>[2]) => withWorkspace(pool, { workspaceId: WS_A, actorType: 'system' }, fn);
  const asB = <T>(fn: Parameters<typeof withWorkspace<T>>[2]) => withWorkspace(pool, { workspaceId: WS_B, actorType: 'system' }, fn);

  it('stores a secret encrypted and gives it back only through use()', async () => {
    const token = `shpat_${randomBytes(16).toString('hex')}`;
    const { id } = await asA((db) => vault.store(db, WS_A, { provider: 'shopify', purpose: 'offline_access_token', secret: token }));

    const row = await asA(async (db) => (await db.query('select ciphertext, fingerprint, key_version from provider_credentials where id = $1', [id])).rows[0]);
    expect(Buffer.from(row.ciphertext).toString('utf8')).not.toContain(token);
    expect(row.fingerprint).toBe(`…${token.slice(-4)}`);

    let seen: Buffer | undefined;
    const plain = await asA((db) =>
      vault.use(db, WS_A, id, async (secret) => {
        seen = secret;
        return secret.toString('utf8');
      }),
    );
    expect(plain).toBe(token);
    expect(seen!.every((b) => b === 0)).toBe(true); // zeroed after use
  });

  it('reuses one workspace data key for many credentials', async () => {
    const a = await asA((db) => vault.store(db, WS_A, { provider: 'meta_cloud', purpose: 'system_user_token', secret: 'EAAG-one-xxxxxxxxxx' }));
    const b = await asA((db) => vault.store(db, WS_A, { provider: 'meta_cloud', purpose: 'system_user_token', secret: 'EAAG-two-xxxxxxxxxx' }));
    const versions = await asA(async (db) =>
      (await db.query('select distinct key_version, wrapped_data_key from provider_credentials where id = any($1)', [[a.id, b.id]])).rows,
    );
    expect(versions).toHaveLength(1);
  });

  it('another workspace cannot read the credential', async () => {
    const { id } = await asA((db) => vault.store(db, WS_A, { provider: 'shopify', purpose: 'offline_access_token', secret: 'shpat_secret_for_a_only' }));
    await expect(asB((db) => vault.use(db, WS_B, id, async () => 'leak'))).rejects.toBeInstanceOf(CredentialNotFoundError);
  });

  it('revoked credentials cannot be used', async () => {
    const { id } = await asA((db) => vault.store(db, WS_A, { provider: 'shopify', purpose: 'offline_access_token', secret: 'shpat_to_be_revoked' }));
    expect(await asA((db) => vault.revoke(db, id))).toBe(true);
    await expect(asA((db) => vault.use(db, WS_A, id, async () => 'x'))).rejects.toBeInstanceOf(CredentialNotFoundError);
  });
});
