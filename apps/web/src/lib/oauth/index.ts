import 'server-only';
import { oauthBaseUrl, oauthUrls, type OAuthUrls } from '@nudgely/core';
import {
  authenticateOAuthClient,
  exchangeAuthorizationCode,
  hitRateLimit,
  refreshOAuthTokens,
  registerOAuthClient,
  revokeOAuthToken,
} from '@nudgely/db';
import { clientIp } from '@/lib/client-ip';
import { appPool } from '@/lib/db';
import type { OAuthDeps } from './handlers';

/**
 * The public address of this app, for the OAuth issuer and the MCP resource: APP_BASE_URL, else
 * BETTER_AUTH_URL, else http://localhost:3000 (dev). Must be https in production and must be
 * the exact URL people paste into claude.ai / ChatGPT, minus "/mcp".
 */
export function oauthBase(): string {
  return oauthBaseUrl(process.env.APP_BASE_URL || process.env.BETTER_AUTH_URL);
}

/** Issuer, endpoints, the MCP resource URL and the resource metadata URL (for WWW-Authenticate). */
export function oauthEndpoints(): OAuthUrls {
  return oauthUrls(oauthBase());
}

const logCimd = (clientId: string, reason: string) =>
  console.warn('oauth client metadata', { clientId, reason });

export const oauthDeps: OAuthDeps = {
  get baseUrl() {
    return oauthBase();
  },
  register: (meta) => registerOAuthClient(appPool(), meta),
  authenticateClient: (input) =>
    authenticateOAuthClient(appPool(), input, { onCimdError: logCimd }),
  exchangeCode: (client, input) => exchangeAuthorizationCode(appPool(), client, input),
  refresh: (client, input) => refreshOAuthTokens(appPool(), client, input),
  revoke: (client, token) => revokeOAuthToken(appPool(), client, token),
  rateLimit: (scope, key, rule) => hitRateLimit(appPool(), scope, key, rule),
  clientIp,
  logError: (where, err) =>
    console.error(where, err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error'),
};
