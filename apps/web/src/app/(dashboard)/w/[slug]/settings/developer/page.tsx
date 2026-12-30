import type { Metadata } from 'next';
import Link from 'next/link';
import { BookOpen } from 'lucide-react';
import { SCOPE_GROUPS, can, clientDisplayHost, scopeLabel, scopesBeyondRole } from '@nudgely/core';
import { listApiKeys, listOAuthGrants, type OAuthGrantRow } from '@nudgely/db';
import { ApiKeyList, CreateApiKey } from '@/components/api-keys';
import { ConnectedApps } from '@/components/connected-apps';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Developer' };
export const dynamic = 'force-dynamic';

export default async function DeveloperPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const managesKeys = can(membership.role, 'api_keys.manage');
  const grants = await listOAuthGrants(appPool(), actor);
  const connected = (
    <section
      aria-labelledby="apps-title"
      className="rounded-lg border border-border bg-surface"
      id="connected-apps"
    >
      <div className="border-b border-border px-5 py-3">
        <h2 id="apps-title" className="text-h3 font-semibold">
          Connected apps
        </h2>
        <p className="text-sm text-fg-muted">
          AI assistants such as Claude and ChatGPT that someone signed in to with Nudgely.{' '}
          {managesKeys
            ? 'You see every app connected to this workspace.'
            : 'You see the apps you connected.'}
        </p>
      </div>
      <ConnectedApps slug={slug} seesAll={managesKeys} apps={grants.map(grantView(user.id))} />
    </section>
  );
  if (!managesKeys)
    return (
      <>
        <TopBar title="Developer" />
        <main className="max-w-4xl space-y-6 p-4 lg:p-6">
          <p className="text-fg-muted">Only owners, admins and developers can manage API keys.</p>
          {connected}
        </main>
      </>
    );
  const keys = await listApiKeys(appPool(), actor);
  const baseUrl = (process.env.BETTER_AUTH_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const groups = SCOPE_GROUPS.map((g) => ({
    label: g.label,
    help: g.help,
    scopes: g.scopes.map((s) => ({
      scope: s,
      allowed: scopesBeyondRole(membership.role, [s]).length === 0,
    })),
  }));
  return (
    <>
      <TopBar title="Developer" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-start gap-3">
          <p className="flex-1 text-fg-muted">
            Connect your own systems with the REST API: add customers and consent, send approved
            WhatsApp templates, start journeys with events and read delivery status. The API is on
            every plan; plans only change how many requests a minute you can make.
          </p>
          <Link
            href="/developers"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
          >
            <BookOpen aria-hidden className="size-4" /> API docs
          </Link>
        </div>
        <section
          aria-labelledby="keys-title"
          className="rounded-lg border border-border bg-surface"
        >
          <h2 id="keys-title" className="border-b border-border px-5 py-3 text-h3 font-semibold">
            API keys
          </h2>
          <ApiKeyList
            slug={slug}
            keys={keys.map((k) => ({
              ...k,
              createdAt: k.createdAt.toISOString(),
              expiresAt: k.expiresAt?.toISOString() ?? null,
              revokedAt: k.revokedAt?.toISOString() ?? null,
              lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
            }))}
          />
        </section>
        {connected}
        <section
          aria-labelledby="new-key-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="new-key-title" className="text-h3 font-semibold">
            Create a key
          </h2>
          <p className="mb-4 mt-1 text-sm text-fg-muted">
            Base URL: <code className="font-mono">{baseUrl}/v1</code>. Test keys run every check but
            never send anything.
          </p>
          <CreateApiKey slug={slug} groups={groups} baseUrl={baseUrl} />
        </section>
      </main>
    </>
  );
}

const grantView = (me: string) => (g: OAuthGrantRow) => ({
  id: g.id,
  name: g.clientName,
  logoUrl: g.logoUrl,
  host:
    g.kind && g.clientId
      ? clientDisplayHost({ clientId: g.clientId, clientUri: g.clientUri, kind: g.kind })
      : null,
  approvedBy: g.approvedBy,
  mine: g.userId === me,
  permissions: g.scopes
    .filter((s) => s !== 'offline_access')
    .map((s) => ({ scope: s, label: scopeLabel(s) })),
  createdAt: g.createdAt.toISOString(),
  lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
});
