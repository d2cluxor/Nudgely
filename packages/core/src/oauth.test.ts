import { describe, expect, it } from 'vitest';
import {
  MCP_OAUTH_API_SCOPES,
  MCP_OAUTH_SCOPES,
  authorizationRedirectUrl,
  authorizationServerMetadata,
  capScopesToRole,
  checkAuthorizeRequest,
  cimdCacheSeconds,
  clientDisplayHost,
  generateOAuthToken,
  isAllowedRedirectUri,
  isCimdClientId,
  isOAuthToken,
  isPublicIpAddress,
  mcpBearerChallenge,
  oauthClientKind,
  oauthUrls,
  onlyLoopbackRedirects,
  parseClientRegistration,
  parseOAuthBearer,
  parseScopeParam,
  pkceS256,
  protectedResourceMetadata,
  redirectUriMatches,
  resourceMatches,
  scopeLabel,
  scopesRoleCannotGrant,
  validateCimdDocument,
  verifyPkce,
} from './oauth';
import { API_SCOPES } from './api-scopes';

const BASE = 'https://app.nudgely.in';

describe('scopes', () => {
  it('offers only real API scopes, never sending', () => {
    for (const s of MCP_OAUTH_API_SCOPES) expect(API_SCOPES).toContain(s);
    expect(MCP_OAUTH_SCOPES).not.toContain('campaigns:send');
    expect(MCP_OAUTH_SCOPES).not.toContain('messages:send');
    expect(MCP_OAUTH_SCOPES).toContain('offline_access');
  });

  it('labels every scope in plain words', () => {
    for (const s of MCP_OAUTH_SCOPES) expect(scopeLabel(s)).not.toBe(s);
    expect(scopeLabel('campaigns:write')).toMatch(/approve/);
    expect(scopeLabel('weird:thing')).toBe('weird:thing');
  });

  it('parses the scope parameter, ignoring unknown scopes', () => {
    expect(parseScopeParam('segments:read  contacts:read offline_access campaigns:send x')).toEqual(
      {
        scopes: ['contacts:read', 'segments:read', 'offline_access'],
        unknown: ['campaigns:send', 'x'],
      },
    );
    expect(parseScopeParam(null).scopes).toEqual([...MCP_OAUTH_API_SCOPES]);
    expect(parseScopeParam('').scopes).toEqual([...MCP_OAUTH_API_SCOPES]);
  });

  it('caps scopes by role like API keys', () => {
    const all = [...MCP_OAUTH_SCOPES];
    expect(capScopesToRole('owner', all)).toEqual(all);
    expect(capScopesToRole('admin', all)).toEqual(all);
    const analyst = capScopesToRole('analyst', all);
    expect(analyst).not.toContain('contacts:read'); // full phone numbers need contacts.read_pii
    expect(analyst).toContain('offline_access');
    expect(scopesRoleCannotGrant('analyst', all)).toContain('contacts:read');
    expect(scopesRoleCannotGrant('owner', all)).toEqual([]);
  });
});

describe('metadata', () => {
  it('has what MCP clients, claude.ai and ChatGPT check', () => {
    const m = authorizationServerMetadata(`${BASE}/`);
    expect(m.issuer).toBe(BASE);
    expect(m.code_challenge_methods_supported).toEqual(['S256']);
    expect(m.token_endpoint_auth_methods_supported).toContain('none');
    expect(m.client_id_metadata_document_supported).toBe(true);
    expect(m.authorization_response_iss_parameter_supported).toBe(true);
    expect(m.registration_endpoint).toBe(`${BASE}/oauth/register`);
    expect(m.scopes_supported).toContain('offline_access');
    const r = protectedResourceMetadata(BASE);
    expect(r.resource).toBe(`${BASE}/mcp`);
    expect(r.authorization_servers).toEqual([BASE]);
    expect(r.scopes_supported).not.toContain('offline_access');
  });

  it('builds the WWW-Authenticate challenge', () => {
    expect(mcpBearerChallenge(BASE)).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(
      mcpBearerChallenge(BASE, {
        error: 'insufficient_scope',
        scope: ['segments:write'],
        description: 'Needs "x"',
      }),
    ).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", scope="segments:write", error_description="Needs  x "`,
    );
  });

  it('matches the resource leniently on case and trailing slash only', () => {
    const r = oauthUrls(BASE).resource;
    expect(resourceMatches(r, r)).toBe(true);
    expect(resourceMatches('HTTPS://APP.nudgely.in/mcp/', r)).toBe(true);
    expect(resourceMatches('https://app.nudgely.in', r)).toBe(false);
    expect(resourceMatches('https://evil.example/mcp', r)).toBe(false);
    expect(resourceMatches('https://app.nudgely.in/mcp#x', r)).toBe(false);
    expect(resourceMatches('not a url', r)).toBe(false);
  });
});

describe('redirect URIs', () => {
  it('allows https and loopback http only', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect')).toBe(
      true,
    );
    expect(isAllowedRedirectUri('http://localhost:3118/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://[::1]:9000/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://example.com/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://example.com/cb#frag')).toBe(false);
    expect(isAllowedRedirectUri('https://user:pw@example.com/cb')).toBe(false);
    expect(isAllowedRedirectUri('cursor://anysphere/cb')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('https://localhost/cb')).toBe(false);
  });

  it('matches exactly, except the loopback port', () => {
    const reg = [
      'https://claude.ai/api/mcp/auth_callback',
      'http://localhost/callback',
      'http://127.0.0.1/callback',
    ];
    expect(redirectUriMatches(reg, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectUriMatches(reg, 'https://claude.ai/api/mcp/auth_callback/')).toBe(false);
    expect(redirectUriMatches(reg, 'https://claude.ai/api/mcp/auth_callback?x=1')).toBe(false);
    expect(redirectUriMatches(reg, 'http://localhost:3118/callback')).toBe(true);
    expect(redirectUriMatches(reg, 'http://127.0.0.1:50000/callback')).toBe(true);
    expect(redirectUriMatches(reg, 'http://localhost:3118/other')).toBe(false);
    expect(redirectUriMatches(['http://localhost/callback'], 'http://127.0.0.1:1/callback')).toBe(
      false,
    );
    expect(onlyLoopbackRedirects(['http://localhost/callback'])).toBe(true);
    expect(onlyLoopbackRedirects(reg)).toBe(false);
  });

  it('adds code, state and iss to the redirect', () => {
    const u = new URL(
      authorizationRedirectUrl('https://claude.ai/api/mcp/auth_callback?a=1', BASE, {
        code: 'nmc_x',
        state: 's 1',
      }),
    );
    expect(u.searchParams.get('a')).toBe('1');
    expect(u.searchParams.get('code')).toBe('nmc_x');
    expect(u.searchParams.get('state')).toBe('s 1');
    expect(u.searchParams.get('iss')).toBe(BASE);
    const e = new URL(
      authorizationRedirectUrl('http://localhost:1/cb', BASE, { error: 'access_denied' }),
    );
    expect(e.searchParams.get('error')).toBe('access_denied');
    expect(e.searchParams.get('iss')).toBe(BASE);
    expect(e.searchParams.has('state')).toBe(false);
  });
});

describe('PKCE', () => {
  it('computes and verifies S256 (RFC 7636 appendix B)', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    expect(await pkceS256(verifier)).toBe(challenge);
    expect(await verifyPkce(verifier, challenge)).toBe(true);
    expect(await verifyPkce(`${verifier}x`, challenge)).toBe(false);
    expect(await verifyPkce('short', challenge)).toBe(false);
    expect(await verifyPkce(verifier, 'plain')).toBe(false);
  });
});

describe('tokens and client ids', () => {
  it('makes prefixed random tokens', () => {
    const a = generateOAuthToken('access');
    expect(isOAuthToken('access', a)).toBe(true);
    expect(isOAuthToken('refresh', a)).toBe(false);
    expect(generateOAuthToken('access')).not.toBe(a);
    expect(isOAuthToken('clientId', generateOAuthToken('clientId'))).toBe(true);
    expect(parseOAuthBearer(`Bearer ${a}`)).toBe(a);
    expect(parseOAuthBearer(`bearer  ${a} `)).toBe(a);
    expect(parseOAuthBearer('Bearer pk_live_abcdefgh.xyz')).toBeNull();
    expect(parseOAuthBearer(null)).toBeNull();
  });

  it('recognises CIMD client ids', () => {
    expect(isCimdClientId('https://claude.ai/oauth/claude-code-client-metadata')).toBe(true);
    expect(isCimdClientId('https://chatgpt.com/oauth/client.json')).toBe(true);
    expect(isCimdClientId('https://chatgpt.com/')).toBe(false);
    expect(isCimdClientId('https://chatgpt.com')).toBe(false);
    expect(isCimdClientId('http://chatgpt.com/client.json')).toBe(false);
    expect(isCimdClientId('https://10.0.0.1/client.json')).toBe(false);
    expect(isCimdClientId('https://[::1]/client.json')).toBe(false);
    expect(isCimdClientId('https://localhost/client.json')).toBe(false);
    expect(isCimdClientId('https://metadata.internal/x')).toBe(false);
    expect(isCimdClientId('https://example.com:8443/client.json')).toBe(false);
    expect(isCimdClientId('https://example.com/a/../client.json')).toBe(false);
    expect(isCimdClientId('https://example.com/client.json#x')).toBe(false);
    expect(isCimdClientId('https://u@example.com/client.json')).toBe(false);
    expect(isCimdClientId('https://EXAMPLE.com/client.json')).toBe(false); // not normalised
    expect(oauthClientKind('https://chatgpt.com/oauth/client.json')).toBe('cimd');
    expect(oauthClientKind(generateOAuthToken('clientId'))).toBe('dcr');
    expect(oauthClientKind('anything')).toBeNull();
    expect(
      clientDisplayHost({
        clientId: 'https://chatgpt.com/oauth/client.json',
        clientUri: null,
        kind: 'cimd',
      }),
    ).toBe('chatgpt.com');
    expect(
      clientDisplayHost({ clientId: 'nmcl_x', clientUri: 'https://claude.ai', kind: 'dcr' }),
    ).toBe('claude.ai');
  });
});

describe('client registration (RFC 7591)', () => {
  it('accepts what Claude sends', () => {
    const r = parseClientRegistration({
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'contacts:read',
    });
    expect(r).toMatchObject({
      ok: true,
      value: {
        clientName: 'Claude',
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
      },
    });
  });

  it('defaults to client_secret_basic and cleans names', () => {
    const r = parseClientRegistration({
      redirect_uris: ['https://x.example/cb'],
      client_name: ' Evil\u202eApp\n',
      logo_uri: 'http://x.example/logo.png',
    });
    expect(r).toMatchObject({
      ok: true,
      value: {
        tokenEndpointAuthMethod: 'client_secret_basic',
        clientName: 'Evil App',
        logoUri: null,
        grantTypes: ['authorization_code'],
      },
    });
  });

  it('refuses bad metadata', () => {
    expect(parseClientRegistration(null)).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    });
    expect(parseClientRegistration({})).toMatchObject({ ok: false, error: 'invalid_redirect_uri' });
    expect(parseClientRegistration({ redirect_uris: ['http://x.example/cb'] })).toMatchObject({
      ok: false,
      error: 'invalid_redirect_uri',
    });
    expect(
      parseClientRegistration({
        redirect_uris: Array.from({ length: 11 }, (_, i) => `https://x.example/${i}`),
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseClientRegistration({
        redirect_uris: ['https://x.example/cb'],
        grant_types: ['client_credentials'],
      }),
    ).toMatchObject({ ok: false, error: 'invalid_client_metadata' });
    expect(
      parseClientRegistration({
        redirect_uris: ['https://x.example/cb'],
        grant_types: ['refresh_token'],
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseClientRegistration({
        redirect_uris: ['https://x.example/cb'],
        response_types: ['token'],
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseClientRegistration({
        redirect_uris: ['https://x.example/cb'],
        token_endpoint_auth_method: 'private_key_jwt',
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('client metadata documents (CIMD)', () => {
  const url = 'https://chatgpt.com/oauth/client.json';
  const doc = {
    client_id: url,
    client_name: 'ChatGPT',
    redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
    token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
    token_endpoint_auth_method: 'private_key_jwt',
    grant_types: ['authorization_code', 'refresh_token'],
  };
  it('accepts a public client document and records it as "none"', () => {
    expect(validateCimdDocument(doc, url)).toMatchObject({
      ok: true,
      value: { clientName: 'ChatGPT', tokenEndpointAuthMethod: 'none' },
    });
    expect(
      validateCimdDocument(
        { client_id: url, client_name: 'X', redirect_uris: ['http://localhost/cb'] },
        url,
      ),
    ).toMatchObject({ ok: true });
  });
  it('refuses mismatched, secret-bearing or incomplete documents', () => {
    expect(
      validateCimdDocument({ ...doc, client_id: 'https://chatgpt.com/other.json' }, url),
    ).toMatchObject({ ok: false });
    expect(validateCimdDocument({ ...doc, client_secret: 'x' }, url)).toMatchObject({ ok: false });
    expect(validateCimdDocument({ ...doc, client_name: undefined }, url)).toMatchObject({
      ok: false,
    });
    expect(validateCimdDocument({ ...doc, redirect_uris: [] }, url)).toMatchObject({ ok: false });
    expect(
      validateCimdDocument({ ...doc, token_endpoint_auth_methods_supported: undefined }, url),
    ).toMatchObject({ ok: false });
    expect(validateCimdDocument([], url)).toMatchObject({ ok: false });
  });
  it('caches between 5 minutes and a day', () => {
    expect(cimdCacheSeconds(null)).toBe(3600);
    expect(cimdCacheSeconds('public, max-age=60')).toBe(300);
    expect(cimdCacheSeconds('max-age=999999')).toBe(86_400);
    expect(cimdCacheSeconds('max-age=7200')).toBe(7200);
    expect(cimdCacheSeconds('no-store')).toBe(300);
  });
});

describe('authorize request', () => {
  const resource = `${BASE}/mcp`;
  const client = { redirectUris: ['https://claude.ai/api/mcp/auth_callback'] };
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  const q = (o: Record<string, string>) => new URLSearchParams(o);
  const good = {
    response_type: 'code',
    client_id: 'nmcl_x',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'contacts:read offline_access',
    resource,
    state: 'abc',
  };

  it('accepts a good request', () => {
    expect(checkAuthorizeRequest(q(good), client, resource)).toEqual({
      ok: true,
      value: {
        clientId: 'nmcl_x',
        redirectUri: good.redirect_uri,
        scopes: ['contacts:read', 'offline_access'],
        unknownScopes: [],
        codeChallenge: challenge,
        resource,
        state: 'abc',
      },
    });
  });

  it('never redirects to an unverified address', () => {
    expect(checkAuthorizeRequest(q(good), null, resource)).toMatchObject({
      ok: false,
      redirect: false,
    });
    expect(
      checkAuthorizeRequest(
        q({ ...good, redirect_uri: 'https://evil.example/cb' }),
        client,
        resource,
      ),
    ).toMatchObject({ ok: false, redirect: false });
  });

  it('sends other errors back to the client', () => {
    const { code_challenge: _c, ...noPkce } = good;
    expect(checkAuthorizeRequest(q(noPkce), client, resource)).toMatchObject({
      ok: false,
      redirect: true,
      error: 'invalid_request',
      state: 'abc',
    });
    expect(
      checkAuthorizeRequest(q({ ...good, code_challenge_method: 'plain' }), client, resource),
    ).toMatchObject({ redirect: true, error: 'invalid_request' });
    expect(
      checkAuthorizeRequest(q({ ...good, response_type: 'token' }), client, resource),
    ).toMatchObject({ error: 'unsupported_response_type' });
    expect(
      checkAuthorizeRequest(q({ ...good, resource: 'https://evil.example/mcp' }), client, resource),
    ).toMatchObject({ error: 'invalid_target' });
    expect(
      checkAuthorizeRequest(q({ ...good, scope: 'campaigns:send' }), client, resource),
    ).toMatchObject({ error: 'invalid_scope' });
    const dup = q(good);
    dup.append('code_challenge', challenge);
    expect(checkAuthorizeRequest(dup, client, resource)).toMatchObject({
      error: 'invalid_request',
    });
  });

  it('defaults a missing resource to the MCP server', () => {
    const { resource: _r, ...rest } = good;
    expect(checkAuthorizeRequest(q(rest), client, resource)).toMatchObject({
      ok: true,
      value: { resource },
    });
  });
});

describe('isPublicIpAddress', () => {
  it('accepts public addresses', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '160.79.104.10',
      '2606:4700:4700::1111',
      '2a00:1450:4001:82a::200e',
      '::ffff:8.8.8.8',
    ])
      expect(isPublicIpAddress(ip), ip).toBe(true);
  });
  it('refuses private, local and special addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '192.0.2.1',
      '198.18.0.1',
      '203.0.113.5',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a00:1',
      '2002:c0a8:101::1',
      '2001:db8::1',
      '2001::1',
      '::127.0.0.1',
      'fe80::1%eth0',
      'not-an-ip',
      '1.2.3',
      '256.1.1.1',
      '1::2::3',
    ])
      expect(isPublicIpAddress(ip), ip).toBe(false);
  });
});
