import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  apiScopesOf,
  authorizationRedirectUrl,
  capScopesToRole,
  checkAuthorizeRequest,
  redirectUriMatches,
  scopesRoleCannotGrant,
  type AuthorizeRequest,
  type OAuthUrls,
  type WorkspaceRole,
} from '@nudgely/core';
import {
  OAuthError,
  createAuthorizationCode,
  getOAuthClient,
  listMyWorkspaces,
  type OAuthClient,
  type Pool,
} from '@nudgely/db';

/**
 * The consent page's CSRF and tamper guard. The checked authorization request (client, redirect
 * URI, scopes, PKCE challenge, resource, state) is put into a short-lived ticket signed with a
 * key derived from BETTER_AUTH_SECRET and bound to the signed-in user. Approve and Deny accept
 * only a ticket this server signed for the same user in the last 10 minutes, and read every OAuth
 * parameter from it, never from the form. That is on top of Next's own Origin check for server
 * actions (which skips requests without an Origin header).
 *
 * The flow functions below take the pool, so the end-to-end test drives the same code as the page.
 * Kept free of 'server-only' and app imports for that.
 */
export interface ConsentTicket {
  /** Better Auth user id the page was shown to. */
  userId: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge: string;
  resource: string;
  state: string | null;
  /** Expiry, ms since epoch. */
  exp: number;
}

export const CONSENT_TICKET_TTL_MS = 10 * 60 * 1000;

/** A 32-byte key for consent tickets, derived (not equal to) the auth secret. */
export function consentKey(secret: string): Buffer {
  if (!secret || secret.length < 16) throw new Error('BETTER_AUTH_SECRET must be set');
  return createHmac('sha256', secret).update('nudgely-oauth-consent-v1').digest();
}

const mac = (key: Buffer, body: string) => createHmac('sha256', key).update(body).digest();

export function signConsentTicket(
  key: Buffer,
  t: Omit<ConsentTicket, 'exp'>,
  now = Date.now(),
): string {
  const body = Buffer.from(
    JSON.stringify({ ...t, exp: now + CONSENT_TICKET_TTL_MS } satisfies ConsentTicket),
  ).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

/** The ticket when the signature is good, it has not expired and it was made for `userId`. */
export function verifyConsentTicket(
  key: Buffer,
  token: unknown,
  userId: string,
  now = Date.now(),
): ConsentTicket | null {
  if (typeof token !== 'string' || token.length > 8000) return null;
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const want = mac(key, body);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let t: ConsentTicket;
  try {
    t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConsentTicket;
  } catch {
    return null;
  }
  if (typeof t.exp !== 'number' || t.exp < now) return null;
  if (t.userId !== userId) return null;
  if (!Array.isArray(t.scopes) || typeof t.clientId !== 'string') return null;
  return t;
}

// -- the consent flow (page and server actions call these; the end-to-end test too) ------------

export interface ConsentWorkspaceChoice {
  id: string;
  name: string;
  role: WorkspaceRole;
  /** API scopes this member can give in this workspace. */
  granted: string[];
  /** Requested scopes their role cannot give here. */
  cannot: string[];
}

export type ConsentPage =
  /** Show this on our page; never redirect (the client or redirect URI is not trusted). */
  | { kind: 'error'; title: string; message: string; needsWorkspace?: boolean }
  /** Send the browser back to the client with an OAuth error. */
  | { kind: 'redirect'; url: string }
  | {
      kind: 'consent';
      ticket: string;
      client: OAuthClient;
      request: AuthorizeRequest;
      workspaces: ConsentWorkspaceChoice[];
    };

/** GET /oauth/authorize for a signed-in user: check the request and get the page ready. */
export async function prepareConsent(
  pool: Pool,
  o: { params: URLSearchParams; userId: string; urls: OAuthUrls; key: Buffer; now?: number },
): Promise<ConsentPage> {
  const clientId = o.params.get('client_id');
  const client = clientId ? await getOAuthClient(pool, clientId).catch(() => null) : null;
  const check = checkAuthorizeRequest(o.params, client, o.urls.resource);
  if (!check.ok)
    return check.redirect
      ? {
          kind: 'redirect',
          url: authorizationRedirectUrl(check.redirectUri, o.urls.issuer, {
            error: check.error,
            errorDescription: check.description,
            state: check.state,
          }),
        }
      : { kind: 'error', title: 'This connection can’t go ahead', message: check.description };
  const req = check.value;
  const memberships = await listMyWorkspaces(pool, o.userId);
  if (!memberships.length)
    return {
      kind: 'error',
      title: 'No workspace yet',
      message: `Create a Nudgely workspace for your brand first, then connect ${client!.name} again.`,
      needsWorkspace: true,
    };
  const ticket = signConsentTicket(
    o.key,
    {
      userId: o.userId,
      clientId: req.clientId,
      redirectUri: req.redirectUri,
      scopes: req.scopes,
      codeChallenge: req.codeChallenge,
      resource: req.resource,
      state: req.state,
    },
    o.now,
  );
  return {
    kind: 'consent',
    ticket,
    client: client!,
    request: req,
    workspaces: memberships.map((w) => ({
      id: w.workspaceId,
      name: w.name,
      role: w.role,
      granted: apiScopesOf(capScopesToRole(w.role, req.scopes)),
      cannot: scopesRoleCannotGrant(w.role, req.scopes),
    })),
  };
}

export type ConsentResult = { url: string; error?: undefined } | { url?: undefined; error: string };
const EXPIRED = 'This page has expired. Go back to the app and connect again.';

/** Allow: a single-use code for the chosen workspace, capped by the member's role there. */
export async function approveConsent(
  pool: Pool,
  o: { key: Buffer; ticket: unknown; userId: string; workspaceId: string; issuer: string },
): Promise<ConsentResult> {
  const t = verifyConsentTicket(o.key, o.ticket, o.userId);
  if (!t) return { error: EXPIRED };
  // The client could have changed (a CIMD document) since the page was shown: check again.
  const client = await getOAuthClient(pool, t.clientId).catch(() => null);
  if (!client || !redirectUriMatches(client.redirectUris, t.redirectUri)) return { error: EXPIRED };
  const ws = (await listMyWorkspaces(pool, o.userId)).find((w) => w.workspaceId === o.workspaceId);
  if (!ws) return { error: 'Pick one of your workspaces.' };
  if (!apiScopesOf(capScopesToRole(ws.role, t.scopes)).length)
    return {
      error: `Your role in ${ws.name} cannot give any of these permissions. Ask an owner or admin to connect it.`,
    };
  try {
    const { code } = await createAuthorizationCode(pool, {
      clientId: t.clientId,
      userId: o.userId,
      workspaceId: ws.workspaceId,
      redirectUri: t.redirectUri,
      scopes: t.scopes,
      codeChallenge: t.codeChallenge,
      resource: t.resource,
      state: t.state,
    });
    return { url: authorizationRedirectUrl(t.redirectUri, o.issuer, { code, state: t.state }) };
  } catch (err) {
    if (err instanceof OAuthError) return { error: err.message };
    throw err;
  }
}

/** Cancel: back to the client with access_denied (and state and iss). */
export function denyConsent(o: {
  key: Buffer;
  ticket: unknown;
  userId: string;
  issuer: string;
}): ConsentResult {
  const t = verifyConsentTicket(o.key, o.ticket, o.userId);
  if (!t) return { error: EXPIRED };
  return {
    url: authorizationRedirectUrl(t.redirectUri, o.issuer, {
      error: 'access_denied',
      errorDescription: 'The person did not allow access.',
      state: t.state,
    }),
  };
}
