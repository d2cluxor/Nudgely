import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capScopesToRole, apiScopesOf, oauthUrls } from '@nudgely/core';
import {
  authenticateOAuthClient,
  createPool,
  createWorkspace,
  exchangeAuthorizationCode,
  getOAuthClient,
  hitRateLimit,
  listOAuthGrants,
  refreshOAuthTokens,
  registerOAuthClient,
  revokeOAuthGrant,
  revokeOAuthToken,
  type Membership,
} from '@nudgely/db';
import { approveConsent, consentKey, denyConsent, prepareConsent } from '@/lib/oauth-consent';
import {
  handleRegister,
  handleRevoke,
  handleToken,
  resourceMetadataResponse,
  serverMetadataResponse,
  type OAuthDeps,
} from '@/lib/oauth/handlers';
import { handleMcp } from './handler';
import { createMcpDeps } from './backend';

/**
 * The whole connector flow, in process, against Postgres: the official MCP SDK client (the same
 * OAuth code claude.ai-style clients use) talks to our real /mcp handler, metadata, registration
 * and token endpoints through a fetch that routes to them, and a person approves on the consent
 * logic the /oauth/authorize page runs. Covers DCR and CIMD clients, deny, role caps, refresh
 * rotation, audience binding and Disconnect.
 */
const url = process.env.DATABASE_URL_TEST;
const BASE = 'https://app.nudgely.test';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CIMD_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

describe.skipIf(!url)('MCP OAuth end to end (SDK client, real handlers, Postgres)', () => {
  const pool = createPool(url ?? '');
  const urls = oauthUrls(BASE);
  const key = consentKey(randomBytes(32).toString('base64'));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `oauth-owner-${run}@example.test` };
  const analyst = { id: randomUUID(), email: `oauth-analyst-${run}@example.test` };
  let ws: Membership;

  const oauthDeps: OAuthDeps = {
    baseUrl: BASE,
    register: (meta) => registerOAuthClient(pool, meta),
    authenticateClient: (input) => authenticateOAuthClient(pool, input),
    exchangeCode: (client, input) => exchangeAuthorizationCode(pool, client, input),
    refresh: (client, input) => refreshOAuthTokens(pool, client, input),
    revoke: (client, token) => revokeOAuthToken(pool, client, token),
    rateLimit: (scope, k, rule) => hitRateLimit(pool, `${scope}-${run}`, k, rule),
    clientIp: () => '203.0.113.7',
  };
  const mcpDeps = createMcpDeps({
    pool: () => pool,
    apiKeyPepper: () => randomBytes(32),
    baseUrl: () => BASE,
    clientIp: () => '203.0.113.7',
  });
  const hits: string[] = [];

  /** The app, as the client sees it over HTTPS. */
  const appFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    hits.push(`${req.method} ${path}`);
    if (path === '/mcp') return handleMcp(req, mcpDeps);
    if (
      path === '/.well-known/oauth-protected-resource/mcp' ||
      path === '/.well-known/oauth-protected-resource'
    )
      return resourceMetadataResponse(BASE);
    if (path === '/.well-known/oauth-authorization-server') return serverMetadataResponse(BASE);
    if (path === '/oauth/register') return handleRegister(req, oauthDeps);
    if (path === '/oauth/token') return handleToken(req, oauthDeps);
    if (path === '/oauth/revoke') return handleRevoke(req, oauthDeps);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  /** An in-memory OAuth client, like the one claude.ai keeps per connection. */
  function provider(opts: { cimd?: boolean; scope?: string } = {}) {
    const s: {
      info?: OAuthClientInformationMixed;
      tokens?: OAuthTokens;
      verifier?: string;
      authUrl?: URL;
    } = {};
    const metadata: OAuthClientMetadata = {
      client_name: 'Claude',
      client_uri: 'https://claude.ai',
      redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(opts.scope ? { scope: opts.scope } : {}),
    };
    const p: OAuthClientProvider = {
      get redirectUrl() {
        return CALLBACK;
      },
      ...(opts.cimd ? { clientMetadataUrl: CIMD_ID } : {}),
      get clientMetadata() {
        return metadata;
      },
      state: () => `st-${run}`,
      clientInformation: () => s.info,
      saveClientInformation: (i) => {
        s.info = i;
      },
      tokens: () => s.tokens,
      saveTokens: (t) => {
        s.tokens = t;
      },
      redirectToAuthorization: (u) => {
        s.authUrl = u;
      },
      saveCodeVerifier: (v) => {
        s.verifier = v;
      },
      codeVerifier: () => s.verifier!,
    };
    return { p, s };
  }

  const transport = (p: OAuthClientProvider) =>
    new StreamableHTTPClientTransport(new URL(urls.resource), { authProvider: p, fetch: appFetch });

  async function connect(p: OAuthClientProvider) {
    const client = new Client({ name: 'claude-like', version: '1.0.0' });
    await client.connect(transport(p));
    return client;
  }

  /** First connect: 401 → discovery → registration → the browser is sent to /oauth/authorize. */
  async function startAuth(opts: { cimd?: boolean; scope?: string } = {}) {
    const pr = provider(opts);
    await expect(connect(pr.p)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(pr.s.authUrl, 'redirectToAuthorization was called').toBeDefined();
    return pr;
  }

  /** The person signed in and sees the consent page. */
  async function consentPage(authUrl: URL, userId: string) {
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(urls.authorizationEndpoint);
    return prepareConsent(pool, { params: authUrl.searchParams, userId, urls, key });
  }

  async function approve(authUrl: URL, user: { id: string }) {
    const page = await consentPage(authUrl, user.id);
    if (page.kind !== 'consent') throw new Error(`no consent page: ${JSON.stringify(page)}`);
    const r = await approveConsent(pool, {
      key,
      ticket: page.ticket,
      userId: user.id,
      workspaceId: ws.workspaceId,
      issuer: urls.issuer,
    });
    if (!r.url) throw new Error(r.error);
    const back = new URL(r.url);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get('state')).toBe(`st-${run}`);
    expect(back.searchParams.get('iss')).toBe(urls.issuer);
    return { page, code: back.searchParams.get('code')! };
  }

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [
      owner.id,
      owner.email,
      analyst.id,
      analyst.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'OAuth Co', slug: `oauth-${run}` });
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role, invited_by) values ($1, $2, 'analyst', $3)`,
      [ws.workspaceId, analyst.id, owner.id],
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  it('connects a DCR client: 401 with resource_metadata, consent, code, tokens, tools', async () => {
    // The very first request: 401 pointing at the protected resource metadata.
    const first = await appFetch(urls.resource, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(first.status).toBe(401);
    expect(first.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${urls.resourceMetadata}"`,
    );

    hits.length = 0;
    const { p, s } = await startAuth();
    expect(hits).toEqual(
      expect.arrayContaining([
        'GET /.well-known/oauth-protected-resource/mcp',
        'GET /.well-known/oauth-authorization-server',
        'POST /oauth/register',
      ]),
    );
    const q = s.authUrl!.searchParams;
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('resource')).toBe(urls.resource);

    const { page, code } = await approve(s.authUrl!, owner);
    if (page.kind !== 'consent') throw new Error('unreachable');
    expect(page.client.name).toBe('Claude');
    expect(page.client.kind).toBe('dcr');
    expect(page.workspaces).toEqual([
      expect.objectContaining({ id: ws.workspaceId, role: 'owner', cannot: [] }),
    ]);

    const t = transport(p);
    await t.finishAuth(code);
    expect(s.tokens?.access_token).toMatch(/^nma_/);
    expect(s.tokens?.refresh_token).toMatch(/^nmr_/);

    const client = await connect(p);
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).toEqual(
      expect.arrayContaining(['find_contacts', 'list_segments', 'draft_campaign']),
    );
    const r = await client.callTool({ name: 'list_segments', arguments: {} });
    expect(r.isError).toBeFalsy();
    await client.close();

    // Connected apps lists it, with who approved it.
    const owner_ = { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const };
    const grant = (await listOAuthGrants(pool, owner_)).find(
      (g) =>
        g.clientName === 'Claude' && g.clientId === (s.info as { client_id: string }).client_id,
    );
    expect(grant).toMatchObject({ userId: owner.id, approvedBy: owner.email });

    // A code works once; replaying it ends the whole grant (OAuth 2.1 §4.1.3 code reuse).
    const again = await appFetch(urls.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: s.verifier!,
        client_id: (s.info as { client_id: string }).client_id,
        redirect_uri: CALLBACK,
        resource: urls.resource,
      }),
    });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe('invalid_grant');
    expect((await listOAuthGrants(pool, owner_)).map((g) => g.id)).not.toContain(grant!.id);
  });

  it('refreshes an expired access token by itself (rotation), and Disconnect ends it at once', async () => {
    const { p, s } = await startAuth();
    const { code } = await approve(s.authUrl!, owner);
    await transport(p).finishAuth(code);
    const oldRefresh = s.tokens!.refresh_token!;
    // The access token is no longer accepted (as if it expired): the SDK refreshes on the 401.
    s.tokens = { ...s.tokens!, access_token: `nma_${'A'.repeat(43)}` };
    const client = await connect(p);
    await client.listTools();
    expect(s.tokens.access_token).not.toBe(`nma_${'A'.repeat(43)}`);
    expect(s.tokens.refresh_token).not.toBe(oldRefresh);
    await client.close();

    const grant = (
      await listOAuthGrants(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' })
    ).find((g) => g.clientName === 'Claude')!;
    await revokeOAuthGrant(
      pool,
      { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' },
      grant.id,
    );
    const res = await appFetch(urls.resource, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    // And the refresh token is dead too (invalid_grant), so the client must ask the person again.
    await expect(connect(p)).rejects.toThrow(/refresh token|unauthorized/i);
  });

  it('connects a CIMD client (URL client_id) without registering', async () => {
    // Our CIMD fetcher is SSRF-safe and does real network calls; load the document once here as
    // the fetcher would, and the cached copy is what the flow below uses.
    await getOAuthClient(pool, CIMD_ID, {
      fetchDocument: async () => ({
        body: {
          client_id: CIMD_ID,
          client_name: 'Claude',
          client_uri: 'https://claude.ai',
          redirect_uris: [CALLBACK],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        cacheControl: 'max-age=3600',
      }),
    });
    hits.length = 0;
    const { p, s } = await startAuth({ cimd: true });
    expect(hits).not.toContain('POST /oauth/register');
    expect(s.authUrl!.searchParams.get('client_id')).toBe(CIMD_ID);
    const { page, code } = await approve(s.authUrl!, owner);
    if (page.kind !== 'consent') throw new Error('unreachable');
    expect(page.client.kind).toBe('cimd');
    await transport(p).finishAuth(code);
    const client = await connect(p);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it('caps what a non-admin can give, and answers a call beyond it with 403 insufficient_scope', async () => {
    const { p, s } = await startAuth();
    const { page, code } = await approve(s.authUrl!, analyst);
    if (page.kind !== 'consent') throw new Error('unreachable');
    const mine = page.workspaces.find((w) => w.id === ws.workspaceId)!;
    const expected = apiScopesOf(capScopesToRole('analyst', page.request.scopes));
    expect(mine.granted).toEqual(expected);
    expect(mine.cannot.length).toBeGreaterThan(0);
    await transport(p).finishAuth(code);
    const client = await connect(p);
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).not.toContain('draft_campaign');
    await client.close();

    const res = await appFetch(urls.resource, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.tokens!.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'draft_campaign', arguments: {} },
      }),
    });
    expect(res.status).toBe(403);
    const h = res.headers.get('www-authenticate')!;
    expect(h).toContain('error="insufficient_scope"');
    expect(h).toContain('campaigns:write');
    expect(h).toContain(`resource_metadata="${urls.resourceMetadata}"`);
  });

  it('sends a denial back with access_denied, state and iss; a forged or foreign ticket is refused', async () => {
    const { s } = await startAuth();
    const page = await consentPage(s.authUrl!, owner.id);
    if (page.kind !== 'consent') throw new Error('unreachable');
    const r = denyConsent({ key, ticket: page.ticket, userId: owner.id, issuer: urls.issuer });
    const back = new URL(r.url!);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe(`st-${run}`);
    expect(back.searchParams.get('iss')).toBe(urls.issuer);
    expect(back.searchParams.get('code')).toBeNull();

    // The ticket is bound to the person it was shown to, and to this server's key.
    const other = await approveConsent(pool, {
      key,
      ticket: page.ticket,
      userId: analyst.id,
      workspaceId: ws.workspaceId,
      issuer: urls.issuer,
    });
    expect(other.error).toMatch(/expired/);
    const forged = await approveConsent(pool, {
      key: consentKey(randomBytes(32).toString('base64')),
      ticket: page.ticket,
      userId: owner.id,
      workspaceId: ws.workspaceId,
      issuer: urls.issuer,
    });
    expect(forged.error).toMatch(/expired/);
    // A workspace the person does not belong to.
    const notMine = await approveConsent(pool, {
      key,
      ticket: page.ticket,
      userId: owner.id,
      workspaceId: randomUUID(),
      issuer: urls.issuer,
    });
    expect(notMine.error).toMatch(/Pick one of your workspaces/);
  });

  it('never redirects to an unregistered address, and sends other errors back to the app', async () => {
    const { s } = await startAuth();
    const bad = new URL(s.authUrl!);
    bad.searchParams.set('redirect_uri', 'https://evil.example/cb');
    expect(await consentPage(bad, owner.id)).toMatchObject({ kind: 'error' });

    const plain = new URL(s.authUrl!);
    plain.searchParams.set('code_challenge_method', 'plain');
    const r = await consentPage(plain, owner.id);
    expect(r.kind).toBe('redirect');
    const back = new URL((r as { url: string }).url);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get('error')).toBe('invalid_request');

    const wrongResource = new URL(s.authUrl!);
    wrongResource.searchParams.set('resource', 'https://other.example/mcp');
    const w = await consentPage(wrongResource, owner.id);
    expect(new URL((w as { url: string }).url).searchParams.get('error')).toBe('invalid_target');
  });
});
