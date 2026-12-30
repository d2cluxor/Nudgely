import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  apiScopesOf,
  clientDisplayHost,
  isLoopbackRedirect,
  onlyLoopbackRedirects,
  scopeLabel,
} from '@nudgely/core';
import { OAuthConsent } from '@/components/oauth-consent';
import { appPool } from '@/lib/db';
import { oauthEndpoints } from '@/lib/oauth';
import { consentKey, prepareConsent } from '@/lib/oauth-consent';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Connect an app', referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

/**
 * OAuth 2.1 consent for the MCP server (/mcp): claude.ai, ChatGPT and other AI assistants send
 * people here to connect a Nudgely workspace. Not signed in: sign in (or sign up) and come back
 * with the same request. Until the client and its redirect URI are trusted, errors stay on this
 * page; after that they go back to the app (lib/oauth-consent.ts).
 */
export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(sp))
    for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) params.append(k, one);

  const user = await requireUser(`/oauth/authorize?${params.toString()}`);
  const page = await prepareConsent(appPool(), {
    params,
    userId: user.id,
    urls: oauthEndpoints(),
    key: consentKey(process.env.BETTER_AUTH_SECRET ?? ''),
  });
  if (page.kind === 'redirect') redirect(page.url);
  if (page.kind === 'error')
    return (
      <>
        <h1 className="text-h2 font-semibold">{page.title}</h1>
        <p role="alert" className="mt-2 text-fg-muted" data-testid="oauth-error">
          {page.message}
        </p>
        {page.needsWorkspace ? (
          <Link
            href="/workspaces"
            className="mt-6 inline-block font-medium text-primary underline underline-offset-2"
          >
            Create your workspace
          </Link>
        ) : null}
      </>
    );

  const { client, request } = page;
  return (
    <OAuthConsent
      ticket={page.ticket}
      email={user.email}
      app={{
        name: client.name,
        logoUrl: client.logoUrl,
        host: clientDisplayHost(client),
        verifiedHost: client.kind === 'cimd',
        redirectHost: new URL(request.redirectUri).host,
        loopback:
          isLoopbackRedirect(request.redirectUri) || onlyLoopbackRedirects(client.redirectUris),
      }}
      requested={apiScopesOf(request.scopes).map((s) => ({ scope: s, label: scopeLabel(s) }))}
      staysConnected={request.scopes.includes('offline_access')}
      ignored={request.unknownScopes}
      workspaces={page.workspaces}
    />
  );
}
