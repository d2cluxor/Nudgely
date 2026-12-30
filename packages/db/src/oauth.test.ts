import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MCP_OAUTH_SCOPES, generateOAuthToken, pkceS256, type OAuthClientMetadata } from '@nudgely/core';
import {
  OAuthError,
  apiListSegments,
  authenticateOAuthClient,
  createAuthorizationCode,
  createPool,
  createWorkspace,
  exchangeAuthorizationCode,
  getOAuthClient,
  listAuditLogs,
  listOAuthGrants,
  refreshOAuthTokens,
  registerOAuthClient,
  revokeOAuthGrant,
  revokeOAuthToken,
  verifyOAuthAccessToken,
  type Membership,
  type OAuthClient,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const BASE = 'https://app.nudgely.test';
const RESOURCE = `${BASE}/mcp`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

describe.skipIf(!url)('OAuth for MCP against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `oa-owner-${run}@example.test` };
  const analyst = { id: randomUUID(), email: `oa-analyst-${run}@example.test` };
  const outsider = { id: randomUUID(), email: `oa-out-${run}@example.test` };
  let ws: Membership;
  let claude: OAuthClient;
  const verifier = generateOAuthToken('refresh').slice(4) + 'abc'; // 46 url-safe characters
  let challenge = '';
  const meta = (over: Partial<OAuthClientMetadata> = {}): OAuthClientMetadata => ({
    clientName: 'Claude',
    redirectUris: [CALLBACK, 'http://localhost/callback'],
    tokenEndpointAuthMethod: 'none',
    grantTypes: ['authorization_code', 'refresh_token'],
    logoUri: null,
    clientUri: 'https://claude.ai',
    softwareId: null,
    softwareVersion: null,
    ...over,
  });
  const code = (who: { id: string }, over: Partial<Parameters<typeof createAuthorizationCode>[1]> = {}) =>
    createAuthorizationCode(pool, {
      clientId: claude.clientId,
      userId: who.id,
      workspaceId: ws.workspaceId,
      redirectUri: CALLBACK,
      scopes: [...MCP_OAUTH_SCOPES],
      codeChallenge: challenge,
      resource: RESOURCE,
      ...over,
    });
  const exchange = (c: string, over: Partial<Parameters<typeof exchangeAuthorizationCode>[2]> = {}, client = claude) =>
    exchangeAuthorizationCode(pool, client, { code: c, codeVerifier: verifier, redirectUri: CALLBACK, resource: RESOURCE, expectedResource: RESOURCE, ...over });
  const connect = async (who: { id: string } = owner) => exchange((await code(who)).code);

  beforeAll(async () => {
    challenge = await pkceS256(verifier);
    await pool.query('insert into users (id, email, name, email_verified) values ($1, $2, $3, true), ($4, $5, null, true), ($6, $7, null, true)', [
      owner.id, owner.email, 'Owner', analyst.id, analyst.email, outsider.id, outsider.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'OAuth Co', slug: `oa-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'analyst')`, [ws.workspaceId, analyst.id]);
    claude = (await registerOAuthClient(pool, meta())).client;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('keeps tenant hygiene', async () => {
    const r = await pool.query(`select * from app.tenant_hygiene_report() where table_name like 'oauth%'`);
    expect(r.rows).toEqual([]);
  });

  it('registers DCR clients; secrets only for confidential ones', async () => {
    expect(claude).toMatchObject({ kind: 'dcr', name: 'Claude', tokenEndpointAuthMethod: 'none', redirectUris: [CALLBACK, 'http://localhost/callback'] });
    expect(await getOAuthClient(pool, claude.clientId)).toEqual(claude);
    expect(await getOAuthClient(pool, 'nmcl_unknownunknownunkno')).toBeNull();
    expect(await getOAuthClient(pool, 'garbage')).toBeNull();

    const conf = await registerOAuthClient(pool, meta({ clientName: 'Server app', tokenEndpointAuthMethod: 'client_secret_post' }));
    expect(conf.clientSecret).toMatch(/^nmcs_/);
    const stored = await pool.query(`select secret_hash from oauth_clients where client_id = $1`, [conf.client.clientId]);
    expect(stored.rows[0].secret_hash).toHaveLength(32);
    await expect(authenticateOAuthClient(pool, { clientId: conf.client.clientId, clientSecret: conf.clientSecret, method: 'client_secret_post' })).resolves.toMatchObject({ id: conf.client.id });
    await expect(authenticateOAuthClient(pool, { clientId: conf.client.clientId, clientSecret: generateOAuthToken('clientSecret'), method: 'client_secret_post' })).rejects.toMatchObject({ code: 'invalid_client' });
    await expect(authenticateOAuthClient(pool, { clientId: conf.client.clientId, clientSecret: conf.clientSecret, method: 'client_secret_basic' })).rejects.toMatchObject({ code: 'invalid_client' });
    await expect(authenticateOAuthClient(pool, { clientId: conf.client.clientId, clientSecret: null, method: 'none' })).rejects.toMatchObject({ code: 'invalid_client' });
    await expect(authenticateOAuthClient(pool, { clientId: claude.clientId, clientSecret: null, method: 'none' })).resolves.toMatchObject({ id: claude.id });
    await expect(authenticateOAuthClient(pool, { clientId: claude.clientId, clientSecret: 'x', method: 'client_secret_post' })).rejects.toMatchObject({ code: 'invalid_client' });
  });

  it('loads CIMD clients, caches them, and falls back to a stale copy', async () => {
    const id = `https://cimd-${run}.example.com/oauth/client.json`;
    let fetches = 0;
    let body: unknown = { client_id: id, client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'], token_endpoint_auth_method: 'none' };
    const fetchDocument = async () => {
      fetches++;
      if (body instanceof Error) throw body;
      return { body, cacheControl: 'max-age=600' };
    };
    const c = await getOAuthClient(pool, id, { fetchDocument });
    expect(c).toMatchObject({ kind: 'cimd', name: 'ChatGPT', clientId: id, tokenEndpointAuthMethod: 'none' });
    expect(await getOAuthClient(pool, id, { fetchDocument })).toEqual(c);
    expect(fetches).toBe(1);

    // Expired: refetched; the new name wins.
    await pool.query(`update oauth_clients set expires_at = now() - interval '1 minute' where client_id = $1`, [id]);
    body = { ...(body as object), client_name: 'ChatGPT 2' };
    expect(await getOAuthClient(pool, id, { fetchDocument })).toMatchObject({ name: 'ChatGPT 2' });
    expect(fetches).toBe(2);

    // Expired and the site is down: the stale copy is used for a day, then not at all.
    await pool.query(`update oauth_clients set expires_at = now() - interval '1 hour' where client_id = $1`, [id]);
    body = new Error('down');
    const errors: string[] = [];
    expect(await getOAuthClient(pool, id, { fetchDocument, onCimdError: (_i, r) => errors.push(r) })).toMatchObject({ name: 'ChatGPT 2' });
    expect(errors).toEqual(['down']);
    await pool.query(`update oauth_clients set expires_at = now() - interval '2 days' where client_id = $1`, [id]);
    expect(await getOAuthClient(pool, id, { fetchDocument })).toBeNull();

    // An invalid document (wrong client_id) is never stored.
    const other = `https://cimd2-${run}.example.com/client.json`;
    expect(await getOAuthClient(pool, other, { fetchDocument: async () => ({ body: { client_id: id, client_name: 'X', redirect_uris: [CALLBACK] }, cacheControl: null }) })).toBeNull();
    expect((await pool.query(`select 1 from oauth_clients where client_id = $1`, [other])).rowCount).toBe(0);
  });

  it('issues a code only to members, capped by role, for registered redirects', async () => {
    await expect(code(outsider)).rejects.toMatchObject({ code: 'access_denied' });
    await expect(code(owner, { redirectUri: 'https://evil.example/cb' })).rejects.toBeInstanceOf(OAuthError);
    await expect(code(owner, { codeChallenge: 'plain' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(code(owner, { clientId: 'nmcl_unknownunknownunkno' })).rejects.toMatchObject({ code: 'invalid_client' });
    // Loopback redirect: any port.
    await expect(code(owner, { redirectUri: 'http://localhost:51234/callback' })).resolves.toMatchObject({ code: expect.stringMatching(/^nmc_/) });
    const a = await code(analyst);
    expect(a.scopes).not.toContain('contacts:read');
    expect(a.scopes).toContain('segments:read');
    expect((await pool.query(`select code_hash from oauth_codes where grant_id = $1`, [a.grantId])).rows.every((r) => r.code_hash.length === 32)).toBe(true);
  });

  it('exchanges a code once, with PKCE, for tokens that work on /mcp', async () => {
    const c = await code(owner);
    await expect(exchange(c.code, { redirectUri: 'https://claude.ai/other' })).rejects.toMatchObject({ code: 'invalid_grant' });
    // That try spent the code.
    const c2 = await code(owner);
    await expect(exchange(c2.code, { resource: 'https://evil.example/mcp' })).rejects.toMatchObject({ code: 'invalid_target' });
    const t = await exchange(c2.code, { redirectUri: null, resource: null });
    expect(t).toMatchObject({ token_type: 'Bearer', expires_in: 3600, access_token: expect.stringMatching(/^nma_/), refresh_token: expect.stringMatching(/^nmr_/) });
    expect(t.scope.split(' ')).toEqual([...MCP_OAUTH_SCOPES]);

    const p = await verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`, { resource: RESOURCE });
    expect(p).toMatchObject({ workspaceId: ws.workspaceId, userId: owner.id, oauthGrantId: c2.grantId, apiKeyId: c2.grantId, keyId: null, via: 'mcp', environment: 'live', clientName: 'Claude', label: 'Claude via MCP' });
    expect(p.scopes).not.toContain('offline_access');
    expect(p.scopes).toContain('contacts:read');
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`, { resource: 'https://other.example/mcp' })).rejects.toMatchObject({ status: 401 });
    await expect(verifyOAuthAccessToken(pool, `Bearer ${generateOAuthToken('access')}`)).rejects.toMatchObject({ status: 401, code: 'invalid_token' });
    await expect(verifyOAuthAccessToken(pool, 'Bearer pk_live_abcdefgh.x')).rejects.toMatchObject({ status: 401 });
    // Works with the API functions behind the MCP tools.
    await expect(apiListSegments(pool, p, 'req_test', { limit: 5 })).resolves.toBeTruthy();
    const stamped = await pool.query(`select last_used_at from oauth_grants where id = $1`, [c2.grantId]);
    expect(stamped.rows[0].last_used_at).not.toBeNull();

    // A code coming back after it was used revokes the grant and its tokens.
    await expect(exchange(c2.code)).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`)).rejects.toMatchObject({ status: 401 });
    const g = await pool.query(`select revoked_reason from oauth_grants where id = $1`, [c2.grantId]);
    expect(g.rows[0].revoked_reason).toBe('code_reuse');
  });

  it('refuses expired codes and codes of another client', async () => {
    const c = await code(owner);
    await pool.query(`update oauth_codes set expires_at = now() - interval '1 second' where grant_id = $1 and used_at is null`, [c.grantId]);
    await expect(exchange(c.code)).rejects.toMatchObject({ code: 'invalid_grant' });
    const other = (await registerOAuthClient(pool, meta({ clientName: 'Other' }))).client;
    const c2 = await code(owner);
    await expect(exchange(c2.code, {}, other)).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('rotates refresh tokens and revokes the grant when an old one comes back', async () => {
    const t1 = await connect();
    const t2 = await refreshOAuthTokens(pool, claude, { refreshToken: t1.refresh_token, scope: null, resource: RESOURCE, expectedResource: RESOURCE });
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t2.access_token}`)).resolves.toBeTruthy();
    // Narrowing is allowed; widening is not.
    const t3 = await refreshOAuthTokens(pool, claude, { refreshToken: t2.refresh_token, scope: 'segments:read', resource: null, expectedResource: RESOURCE });
    expect(t3.scope).toBe('segments:read');
    expect((await verifyOAuthAccessToken(pool, `Bearer ${t3.access_token}`)).scopes).toEqual(['segments:read']);
    await expect(refreshOAuthTokens(pool, claude, { refreshToken: t3.refresh_token, scope: 'campaigns:send', resource: null, expectedResource: RESOURCE })).rejects.toMatchObject({ code: 'invalid_scope' });
    // Reuse of t1's refresh token: everything for this grant stops.
    await expect(refreshOAuthTokens(pool, claude, { refreshToken: t1.refresh_token, scope: null, resource: null, expectedResource: RESOURCE })).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t3.access_token}`)).rejects.toMatchObject({ status: 401 });
    await expect(refreshOAuthTokens(pool, claude, { refreshToken: t3.refresh_token, scope: null, resource: null, expectedResource: RESOURCE })).rejects.toMatchObject({ code: 'invalid_grant' });
    const audit = await listAuditLogs(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' });
    expect(audit.entries.some((e) => e.action === 'oauth.app_revoked' && /used sign-in token/.test(e.summary))).toBe(true);
  });

  it('lets the client revoke: an access token alone, or the whole grant with a refresh token', async () => {
    const t = await connect();
    const other = (await registerOAuthClient(pool, meta({ clientName: 'Other' }))).client;
    await revokeOAuthToken(pool, other, t.access_token); // not its token: ignored
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`)).resolves.toBeTruthy();
    await revokeOAuthToken(pool, claude, t.access_token);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`)).rejects.toMatchObject({ status: 401 });
    const t2 = await refreshOAuthTokens(pool, claude, { refreshToken: t.refresh_token, scope: null, resource: null, expectedResource: RESOURCE });
    await revokeOAuthToken(pool, claude, t2.refresh_token);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${t2.access_token}`)).rejects.toMatchObject({ status: 401 });
    await revokeOAuthToken(pool, claude, 'nonsense');
  });

  it('lists and revokes grants in Connected apps; members see their own', async () => {
    const tOwner = await connect(owner);
    const tAnalyst = await connect(analyst);
    const all = await listOAuthGrants(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' });
    expect(all.map((g) => g.userId).sort()).toEqual([owner.id, analyst.id].sort());
    expect(all.find((g) => g.userId === owner.id)).toMatchObject({ clientName: 'Claude', kind: 'dcr', approvedBy: 'Owner', clientId: claude.clientId });
    const mine = await listOAuthGrants(pool, { workspaceId: ws.workspaceId, userId: analyst.id, role: 'analyst' });
    expect(mine.map((g) => g.userId)).toEqual([analyst.id]);
    // One live grant per app, person and brand.
    expect(all.filter((g) => g.userId === owner.id)).toHaveLength(1);

    const ownerGrant = all.find((g) => g.userId === owner.id)!;
    await expect(revokeOAuthGrant(pool, { workspaceId: ws.workspaceId, userId: analyst.id, role: 'analyst' }, ownerGrant.id)).rejects.toMatchObject({ code: 'not_found' });
    await revokeOAuthGrant(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' }, ownerGrant.id);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${tOwner.access_token}`)).rejects.toMatchObject({ status: 401 });
    await expect(refreshOAuthTokens(pool, claude, { refreshToken: tOwner.refresh_token, scope: null, resource: null, expectedResource: RESOURCE })).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(revokeOAuthGrant(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' }, ownerGrant.id)).rejects.toMatchObject({ code: 'not_found' });
    const audit = await listAuditLogs(pool, { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' });
    expect(audit.entries.find((e) => e.action === 'oauth.app_revoked' && e.targetId === ownerGrant.id)).toMatchObject({ summary: 'Claude disconnected', actorEmail: owner.email });
    expect(audit.entries.some((e) => e.action === 'oauth.app_connected')).toBe(true);

    // A suspended member's apps stop working; a demoted member's apps lose scopes.
    await pool.query(`update workspace_members set status = 'suspended' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, analyst.id]);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${tAnalyst.access_token}`)).rejects.toMatchObject({ status: 401 });
    await pool.query(`update workspace_members set status = 'active' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, analyst.id]);
    await expect(verifyOAuthAccessToken(pool, `Bearer ${tAnalyst.access_token}`)).resolves.toBeTruthy();
  });

  it('caps scopes again at use time when the role changes', async () => {
    const t = await connect(owner);
    await pool.query(`update workspace_members set role = 'analyst' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, owner.id]);
    try {
      const p = await verifyOAuthAccessToken(pool, `Bearer ${t.access_token}`);
      expect(p.scopes).not.toContain('contacts:read');
    } finally {
      await pool.query(`update workspace_members set role = 'owner' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, owner.id]);
    }
  });

  it('stores no raw tokens or codes', async () => {
    const t = await connect();
    const r = await pool.query(`select count(*)::int as n from oauth_tokens where encode(token_hash, 'escape') like '%' || $1 || '%'`, [t.access_token.slice(4, 20)]);
    expect(r.rows[0].n).toBe(0);
  });
});
