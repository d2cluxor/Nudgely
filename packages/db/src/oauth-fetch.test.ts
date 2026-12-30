import { describe, expect, it } from 'vitest';
import { CimdFetchError, fetchClientMetadataDocument, type CimdTransport } from './oauth-fetch';

const URL_ = 'https://chatgpt.com/oauth/client.json';
const doc = { client_id: URL_, client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] };
const publicDns = async () => [{ address: '104.18.32.47', family: 4 }];

function transport(res: Partial<{ status: number; type: string; cache: string; body: string }> = {}) {
  const seen: Array<{ host: string; address: string }> = [];
  const t: CimdTransport = async ({ url, address }) => {
    seen.push({ host: url.hostname, address });
    return {
      status: res.status ?? 200,
      headers: { 'content-type': res.type ?? 'application/json; charset=utf-8', 'cache-control': res.cache },
      body: Buffer.from(res.body ?? JSON.stringify(doc)),
    };
  };
  return { t, seen };
}

describe('fetchClientMetadataDocument', () => {
  it('fetches JSON from a public address, pinned to the checked address', async () => {
    const { t, seen } = transport({ cache: 'max-age=600' });
    const r = await fetchClientMetadataDocument(URL_, { resolve: publicDns, transport: t });
    expect(r).toEqual({ body: doc, cacheControl: 'max-age=600' });
    expect(seen).toEqual([{ host: 'chatgpt.com', address: '104.18.32.47' }]);
  });

  it('refuses names that resolve to private or local addresses (SSRF)', async () => {
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', 'fd00::1', '::ffff:192.168.0.1']) {
      const { t, seen } = transport();
      await expect(fetchClientMetadataDocument(URL_, { resolve: async () => [{ address, family: address.includes(':') ? 6 : 4 }], transport: t })).rejects.toBeInstanceOf(CimdFetchError);
      expect(seen).toEqual([]);
    }
    // One bad answer among good ones is enough to refuse.
    await expect(
      fetchClientMetadataDocument(URL_, { resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }], transport: transport().t }),
    ).rejects.toThrow(/public/);
  });

  it('refuses URLs that are not CIMD client ids before any lookup', async () => {
    let looked = false;
    const resolve = async () => {
      looked = true;
      return [{ address: '8.8.8.8', family: 4 }];
    };
    for (const u of ['http://chatgpt.com/c.json', 'https://127.0.0.1/c.json', 'https://localhost/c.json', 'https://chatgpt.com:8443/c.json', 'https://chatgpt.com/'])
      await expect(fetchClientMetadataDocument(u, { resolve, transport: transport().t })).rejects.toBeInstanceOf(CimdFetchError);
    expect(looked).toBe(false);
  });

  it('refuses redirects, errors, non-JSON, bad JSON and large documents', async () => {
    const go = (res: Parameters<typeof transport>[0], maxBytes?: number) => fetchClientMetadataDocument(URL_, { resolve: publicDns, transport: transport(res).t, maxBytes });
    await expect(go({ status: 302 })).rejects.toThrow(/302/);
    await expect(go({ status: 404 })).rejects.toThrow(/404/);
    await expect(go({ type: 'text/html' })).rejects.toThrow(/not JSON/);
    await expect(go({ body: '{nope' })).rejects.toThrow(/valid JSON/);
    await expect(go({ body: 'x'.repeat(6000) })).rejects.toThrow(/too large/);
    await expect(go({ type: 'application/jrd+json' })).resolves.toMatchObject({ body: doc });
  });

  it('times out slow lookups and slow servers', async () => {
    await expect(fetchClientMetadataDocument(URL_, { resolve: () => new Promise(() => undefined), transport: transport().t, timeoutMs: 30 })).rejects.toThrow(/too long/);
    await expect(fetchClientMetadataDocument(URL_, { resolve: publicDns, transport: () => new Promise(() => undefined), timeoutMs: 30 })).rejects.toThrow(/too long/);
  });

  it('reports DNS failures plainly', async () => {
    await expect(
      fetchClientMetadataDocument(URL_, {
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
        transport: transport().t,
      }),
    ).rejects.toThrow(/could not be found/);
  });
});
