import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DataKeyCache,
  LocalKeyProvider,
  generateApiKey,
  hashApiKey,
  openField,
  parseApiKey,
  pseudonymise,
  sealField,
  signWebhook,
  verifyShopifyQueryHmac,
  verifyApiKeyHash,
  verifyHmacSha256,
  verifyWebhookSignature,
} from './index';

const WS_A = 'aaaaaaaa-0000-0000-0000-000000000000';
const WS_B = 'bbbbbbbb-0000-0000-0000-000000000000';
const kek = randomBytes(32).toString('base64');

describe('LocalKeyProvider', () => {
  it('round-trips a data key under the same context', async () => {
    const p = new LocalKeyProvider(kek);
    const ctx = { workspaceId: WS_A, purpose: 'provider_credentials' } as const;
    const dk = await p.generateDataKey(ctx);
    expect(dk.plaintext).toHaveLength(32);
    expect(await p.decryptDataKey(dk.wrapped, ctx)).toEqual(dk.plaintext);
  });

  it('refuses to unwrap a key under another workspace or purpose', async () => {
    const p = new LocalKeyProvider(kek);
    const dk = await p.generateDataKey({ workspaceId: WS_A, purpose: 'provider_credentials' });
    await expect(
      p.decryptDataKey(dk.wrapped, { workspaceId: WS_B, purpose: 'provider_credentials' }),
    ).rejects.toThrow();
    await expect(
      p.decryptDataKey(dk.wrapped, { workspaceId: WS_A, purpose: 'webhook_secrets' }),
    ).rejects.toThrow();
  });

  it('rejects a KEK of the wrong size', () => {
    expect(() => new LocalKeyProvider(randomBytes(16).toString('base64'))).toThrow();
  });
});

describe('sealField / openField', () => {
  const dek = randomBytes(32);
  const binding = {
    workspaceId: WS_A,
    credentialId: 'cred-1',
    keyVersion: 1,
    fieldName: 'access_token',
  };

  it('round-trips', () => {
    const sealed = sealField(dek, 'EAAG-secret-token', binding);
    expect(openField(dek, sealed, binding).toString()).toBe('EAAG-secret-token');
  });

  it('uses a fresh nonce each time', () => {
    expect(sealField(dek, 'x', binding).equals(sealField(dek, 'x', binding))).toBe(false);
  });

  it.each([
    ['workspace', { ...binding, workspaceId: WS_B }],
    ['credential', { ...binding, credentialId: 'cred-2' }],
    ['key version', { ...binding, keyVersion: 2 }],
    ['field', { ...binding, fieldName: 'refresh_token' }],
  ])('fails when the %s binding changes', (_label, other) => {
    const sealed = sealField(dek, 'secret', binding);
    expect(() => openField(dek, sealed, other)).toThrow();
  });

  it('fails on tampered ciphertext', () => {
    const sealed = sealField(dek, 'secret', binding);
    sealed[sealed.length - 1]! ^= 1;
    expect(() => openField(dek, sealed, binding)).toThrow();
  });
});

describe('DataKeyCache', () => {
  it('caches for the TTL then unwraps again', async () => {
    const p = new LocalKeyProvider(kek);
    const ctx = { workspaceId: WS_A, purpose: 'provider_credentials' } as const;
    const dk = await p.generateDataKey(ctx);
    const spy = vi.spyOn(p, 'decryptDataKey');
    let now = 0;
    const cache = new DataKeyCache(p, 60_000, () => now);
    await cache.get(dk.wrapped, ctx, 1);
    await cache.get(dk.wrapped, ctx, 1);
    expect(spy).toHaveBeenCalledTimes(1);
    now = 61_000;
    expect(await cache.get(dk.wrapped, ctx, 1)).toEqual(dk.plaintext);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('refuses a TTL above 5 minutes', () => {
    expect(() => new DataKeyCache(new LocalKeyProvider(kek), 6 * 60_000)).toThrow();
  });
});

describe('pseudonymise', () => {
  it('is deterministic per workspace and differs across workspaces', async () => {
    const p = new LocalKeyProvider(kek);
    const ka = await p.erasureKey(WS_A);
    const kb = await p.erasureKey(WS_B);
    expect(pseudonymise(ka, 'email', ' Asha@Example.com ')).toBe(
      pseudonymise(ka, 'email', 'asha@example.com'),
    );
    expect(pseudonymise(ka, 'phone', '+919800000001')).not.toBe(
      pseudonymise(kb, 'phone', '+919800000001'),
    );
  });
});

describe('API keys', () => {
  const pepper = Buffer.from('pepper');

  it('generates keys that match the api_keys table constraints', () => {
    const k = generateApiKey('live', pepper);
    expect(k.prefix).toMatch(/^pk_live_[a-z0-9]{8}$/);
    expect(k.fullKey.startsWith(`${k.prefix}.`)).toBe(true);
    expect(k.hash).toHaveLength(32);
    expect(parseApiKey(k.fullKey)).toEqual({ prefix: k.prefix, environment: 'live' });
    expect(verifyApiKeyHash(k.fullKey, k.hash, pepper)).toBe(true);
    expect(verifyApiKeyHash(`${k.fullKey}x`, k.hash, pepper)).toBe(false);
  });

  it('matches the hash the RLS test fixture computes in SQL', () => {
    // db/tests/rls_isolation_test.sql: hmac('pk_live_aaaaaaaa.secretA', 'pepper', 'sha256')
    expect(hashApiKey('pk_live_aaaaaaaa.secretA', pepper).toString('hex')).toBe(
      '449dee2d400f18ae039b3f33b83a9021ebb9992c2977fb23217cae34e0a969fc',
    );
  });

  it.each([
    '',
    'pk_live_aaaaaaaa',
    'pk_prod_aaaaaaaa.' + 'x'.repeat(40),
    'pk_live_AAAAAAAA.' + 'x'.repeat(40),
    'pk_live_aaaaaaaa.short',
  ])('rejects malformed key %j', (k) => expect(parseApiKey(k)).toBeNull());
});

describe('webhook signing', () => {
  const body = '{"id":"evt_1","type":"message.delivered"}';

  it('verifies within the replay window and rejects outside it', () => {
    const header = signWebhook(['whsec_new'], body, 1_000_000);
    expect(verifyWebhookSignature('whsec_new', header, body, 1_000_100)).toBe(true);
    expect(verifyWebhookSignature('whsec_new', header, body, 1_000_301)).toBe(false);
  });

  it('sends two signatures during rotation, both verify', () => {
    const header = signWebhook(['whsec_new', 'whsec_old'], body, 1_000_000);
    expect(header.match(/v1=/g)).toHaveLength(2);
    expect(verifyWebhookSignature('whsec_old', header, body, 1_000_000)).toBe(true);
    expect(verifyWebhookSignature('whsec_new', header, body, 1_000_000)).toBe(true);
    expect(verifyWebhookSignature('whsec_other', header, body, 1_000_000)).toBe(false);
  });

  it('rejects a modified body', () => {
    const header = signWebhook(['s'], body, 1_000_000);
    expect(verifyWebhookSignature('s', header, body + ' ', 1_000_000)).toBe(false);
  });

  it('verifies provider HMACs in hex and base64', () => {
    const mac = createHmac('sha256', 'app-secret').update(body).digest();
    expect(verifyHmacSha256('app-secret', body, mac.toString('hex'), 'hex')).toBe(true);
    expect(verifyHmacSha256('app-secret', body, mac.toString('base64'), 'base64')).toBe(true);
    expect(verifyHmacSha256('wrong', body, mac.toString('hex'), 'hex')).toBe(false);
  });
});

describe('verifyShopifyQueryHmac', () => {
  const secret = 'shpss_test';
  const signed = (extra: Record<string, string>, now = Math.floor(Date.now() / 1000)) => {
    const p = new URLSearchParams({
      shop: 'brand.myshopify.com',
      code: 'abc',
      state: 'n1',
      timestamp: String(now),
      ...extra,
    });
    // Signed the way Shopify's API library does it: sorted, then URL-encoded (spaces as %20).
    const msg = new URLSearchParams([...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)))
      .toString()
      .replace(/\+/g, '%20');
    p.set('hmac', createHmac('sha256', secret).update(msg).digest('hex'));
    return p;
  };
  it('accepts a correctly signed, fresh query', () => {
    expect(verifyShopifyQueryHmac(signed({}), secret)).toBe(true);
  });
  it('signs values that need URL-encoding in their encoded form', () => {
    expect(
      verifyShopifyQueryHmac(signed({ host: 'YWRtaW4/c3RvcmU+eA==', locale: 'en IN' }), secret),
    ).toBe(true);
  });
  it('rejects tampering, a wrong secret and stale timestamps', () => {
    const p = signed({});
    p.set('shop', 'other.myshopify.com');
    expect(verifyShopifyQueryHmac(p, secret)).toBe(false);
    expect(verifyShopifyQueryHmac(signed({}), 'other')).toBe(false);
    expect(verifyShopifyQueryHmac(signed({}, Math.floor(Date.now() / 1000) - 3600), secret)).toBe(
      false,
    );
  });
});
