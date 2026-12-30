import { describe, expect, it } from 'vitest';
import type { OAuthClient, OAuthTokenResponse } from '@nudgely/db';
import {
  handleRegister,
  handleRevoke,
  handleToken,
  resourceMetadataResponse,
  serverMetadataResponse,
  type OAuthDeps,
} from './handlers';

const BASE = 'https://app.nudgely.in';
class OAuthError extends Error {
  override name = 'OAuthError';
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const client = (over: Partial<OAuthClient> = {}): OAuthClient => ({
  id: '0190a000-0000-7000-8000-000000000001',
  clientId: 'nmcl_AAAAAAAAAAAAAAAAAAAAAA',
  name: 'Claude',
  logoUrl: null,
  clientUri: 'https://claude.ai',
  redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  kind: 'dcr',
  tokenEndpointAuthMethod: 'none',
  grantTypes: ['authorization_code', 'refresh_token'],
  ...over,
});

const tokens: OAuthTokenResponse = {
  access_token: 'nma_x',
  token_type: 'Bearer',
  expires_in: 3600,
  refresh_token: 'nmr_x',
  scope: 'contacts:read',
};

function deps(over: Partial<OAuthDeps> = {}) {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const d: OAuthDeps = {
    baseUrl: BASE,
    async register(meta) {
      calls.push({ fn: 'register', args: [meta] });
      return {
        client: client({
          name: meta.clientName,
          redirectUris: meta.redirectUris,
          tokenEndpointAuthMethod: meta.tokenEndpointAuthMethod,
          grantTypes: meta.grantTypes,
        }),
        clientSecret: meta.tokenEndpointAuthMethod === 'none' ? null : 'nmcs_secret',
        issuedAt: new Date(1_700_000_000_000),
      };
    },
    async authenticateClient(input) {
      calls.push({ fn: 'auth', args: [input] });
      if (input.clientId !== client().clientId)
        throw new OAuthError('invalid_client', 'Client authentication failed.');
      return client();
    },
    async exchangeCode(c, input) {
      calls.push({ fn: 'exchange', args: [c.clientId, input] });
      if (input.code !== 'good')
        throw new OAuthError('invalid_grant', 'The authorization code is not valid.');
      return tokens;
    },
    async refresh(c, input) {
      calls.push({ fn: 'refresh', args: [c.clientId, input] });
      return tokens;
    },
    async revoke(c, token) {
      calls.push({ fn: 'revoke', args: [c.clientId, token] });
    },
    async rateLimit() {
      return { allowed: true, remaining: 10, resetSeconds: 30 };
    },
    clientIp: () => '203.0.113.9',
    ...over,
  };
  return { d, calls };
}

const form = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  });

describe('metadata documents', () => {
  it('serves RFC 8414 and RFC 9728 metadata with CORS', async () => {
    const as = serverMetadataResponse(BASE);
    expect(as.headers.get('access-control-allow-origin')).toBe('*');
    const m = await as.json();
    expect(m.issuer).toBe(BASE);
    expect(m.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(m.code_challenge_methods_supported).toEqual(['S256']);
    const r = await resourceMetadataResponse(BASE).json();
    expect(r).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
  });
});

describe('/oauth/register', () => {
  const post = (body: unknown, type = 'application/json') =>
    new Request(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': type },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('registers a public client like Claude does', async () => {
    const { d } = deps();
    const res = await handleRegister(
      post({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      }),
      d,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({
      client_id: client().clientId,
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
      client_id_issued_at: 1_700_000_000,
    });
    expect(body.client_secret).toBeUndefined();
  });

  it('issues a secret for confidential clients', async () => {
    const res = await handleRegister(post({ redirect_uris: ['https://x.example/cb'] }), deps().d);
    expect(await res.json()).toMatchObject({
      client_secret: 'nmcs_secret',
      client_secret_expires_at: 0,
      token_endpoint_auth_method: 'client_secret_basic',
    });
  });

  it('refuses bad metadata with RFC 7591 errors', async () => {
    const { d, calls } = deps();
    const bad = await handleRegister(post({ redirect_uris: ['http://evil.example/cb'] }), d);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    expect((await (await handleRegister(post('{nope'), d)).json()).error).toBe(
      'invalid_client_metadata',
    );
    expect((await handleRegister(post('a=b', 'application/x-www-form-urlencoded'), d)).status).toBe(
      400,
    );
    expect((await handleRegister(post('x'.repeat(30_000)), d)).status).toBe(413);
    expect(calls).toEqual([]);
  });

  it('rate limits by address', async () => {
    const { d } = deps({
      rateLimit: async () => ({ allowed: false, remaining: 0, resetSeconds: 42 }),
    });
    const res = await handleRegister(post({ redirect_uris: ['https://x.example/cb'] }), d);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
  });

  it('answers CORS preflight', async () => {
    const res = await handleRegister(
      new Request(`${BASE}/oauth/register`, { method: 'OPTIONS' }),
      deps().d,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('/oauth/token', () => {
  const id = client().clientId;

  it('exchanges a code (public client, form body)', async () => {
    const { d, calls } = deps();
    const res = await handleToken(
      form('/oauth/token', {
        grant_type: 'authorization_code',
        code: 'good',
        code_verifier: 'v',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        client_id: id,
        resource: `${BASE}/mcp`,
      }),
      d,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(await res.json()).toEqual(tokens);
    expect(calls[0]).toEqual({
      fn: 'auth',
      args: [{ clientId: id, clientSecret: null, method: 'none' }],
    });
    expect(calls[1]!.args[1]).toMatchObject({
      code: 'good',
      codeVerifier: 'v',
      expectedResource: `${BASE}/mcp`,
      resource: `${BASE}/mcp`,
    });
  });

  it('refreshes', async () => {
    const { d, calls } = deps();
    const res = await handleToken(
      form('/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: 'nmr_y',
        client_id: id,
        scope: 'contacts:read',
      }),
      d,
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toMatchObject({
      fn: 'refresh',
      args: [id, { refreshToken: 'nmr_y', scope: 'contacts:read' }],
    });
  });

  it('reads Basic client credentials (form-urlencoded inside base64)', async () => {
    const { d, calls } = deps();
    const basic = Buffer.from(
      `${encodeURIComponent(id)}:${encodeURIComponent('nmcs_a+b')}`,
    ).toString('base64');
    await handleToken(
      form(
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: 'nmr_y' },
        { authorization: `Basic ${basic}` },
      ),
      d,
    );
    expect(calls[0]).toEqual({
      fn: 'auth',
      args: [{ clientId: id, clientSecret: 'nmcs_a+b', method: 'client_secret_basic' }],
    });
  });

  it('returns RFC 6749 errors', async () => {
    const { d } = deps();
    const r1 = await handleToken(
      form('/oauth/token', {
        grant_type: 'authorization_code',
        code: 'bad',
        code_verifier: 'v',
        client_id: id,
      }),
      d,
    );
    expect(r1.status).toBe(400);
    expect(await r1.json()).toMatchObject({ error: 'invalid_grant' });
    const r2 = await handleToken(
      form('/oauth/token', { grant_type: 'password', client_id: id }),
      d,
    );
    expect(await r2.json()).toMatchObject({ error: 'unsupported_grant_type' });
    const r3 = await handleToken(
      form('/oauth/token', {
        grant_type: 'authorization_code',
        code: 'good',
        client_id: 'nmcl_nope',
      }),
      d,
    );
    expect(r3.status).toBe(401);
    expect(await r3.json()).toMatchObject({ error: 'invalid_client' });
    const basic = Buffer.from('nmcl_nope:x').toString('base64');
    const r4 = await handleToken(
      form(
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: 'r' },
        { authorization: `Basic ${basic}` },
      ),
      d,
    );
    expect(r4.status).toBe(401);
    expect(r4.headers.get('www-authenticate')).toMatch(/^Basic/);
    const r5 = await handleToken(
      new Request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      d,
    );
    expect(await r5.json()).toMatchObject({ error: 'invalid_request' });
    const r6 = await handleToken(
      new Request(`${BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&client_id=${id}&client_id=${id}`,
      }),
      d,
    );
    expect(await r6.json()).toMatchObject({ error: 'invalid_request' });
    const r7 = await handleToken(form('/oauth/token', { grant_type: 'refresh_token' }), d);
    expect(r7.status).toBe(401);
  });

  it('hides unexpected failures', async () => {
    const logged: string[] = [];
    const { d } = deps({
      exchangeCode: async () => {
        throw new Error('db down');
      },
      logError: (w) => logged.push(w),
    });
    const res = await handleToken(
      form('/oauth/token', {
        grant_type: 'authorization_code',
        code: 'good',
        code_verifier: 'v',
        client_id: id,
      }),
      d,
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'server_error' });
    expect(logged).toEqual(['oauth token']);
  });
});

describe('/oauth/revoke', () => {
  const id = client().clientId;
  it('answers 200 for any token and revokes through the client', async () => {
    const { d, calls } = deps();
    const res = await handleRevoke(
      form('/oauth/revoke', { token: 'nmr_z', token_type_hint: 'refresh_token', client_id: id }),
      d,
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({ fn: 'revoke', args: [id, 'nmr_z'] });
  });
  it('needs client authentication and a token', async () => {
    const { d } = deps();
    expect(
      (await handleRevoke(form('/oauth/revoke', { token: 'nmr_z', client_id: 'nmcl_nope' }), d))
        .status,
    ).toBe(401);
    expect((await handleRevoke(form('/oauth/revoke', { client_id: id }), d)).status).toBe(400);
  });
});
