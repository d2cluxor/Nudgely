import type { Metadata } from 'next';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { WEBHOOK_EVENT_TYPES, can } from '@nudgely/core';
import { listWebhookEndpoints } from '@nudgely/db';
import { createWebhookAction } from '@/app/webhook-actions';
import { AddWebhookForm } from '@/components/webhook-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { endpointState } from '@/lib/webhooks';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Webhooks' };
export const dynamic = 'force-dynamic';

export default async function WebhooksPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'webhooks.manage'))
    return (
      <>
        <TopBar title="Webhooks" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Only owners, admins and developers can manage webhooks.</p>
        </main>
      </>
    );
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const endpoints = await listWebhookEndpoints(appPool(), actor);
  const labels = new Map<string, string>(WEBHOOK_EVENT_TYPES.map((e) => [e.type, e.label]));

  return (
    <>
      <TopBar title="Webhooks" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <p className="text-fg-muted">
          Send events to your own systems as they happen: a COD order confirmed or cancelled, a
          customer reply, a consent change. Each event is signed, retried for about a day and a half
          if your server is down, and kept for 30 days if it never got through, so you can replay
          it.
        </p>
        <section aria-labelledby="eps-title" className="rounded-lg border border-border bg-surface">
          <h2 id="eps-title" className="border-b border-border px-5 py-3 text-h3 font-semibold">
            Endpoints
          </h2>
          {endpoints.length ? (
            <ul className="divide-y divide-border">
              {endpoints.map((e) => {
                const st = endpointState(e);
                return (
                  <li key={e.id}>
                    <Link
                      href={`/w/${slug}/settings/webhooks/${e.id}`}
                      className="flex min-h-16 items-center gap-3 px-5 py-3 hover:bg-surface-2"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{e.url}</span>
                        <span className="block text-sm text-fg-muted">
                          {e.description ? `${e.description} · ` : ''}
                          {e.eventTypes.map((t) => labels.get(t) ?? t).join(', ')}
                        </span>
                        <span className="block text-xs text-fg-subtle">
                          {e.counts.succeeded} delivered in 7 days · {e.counts.pending} waiting
                          {e.counts.failing ? ` · ${e.counts.failing} retrying` : ''}
                          {e.counts.deadLetters ? ` · ${e.counts.deadLetters} failed for good` : ''}
                        </span>
                      </span>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.tone}`}>
                        {st.label}
                      </span>
                      <ChevronRight aria-hidden className="size-4 text-fg-muted" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-5 py-4 text-fg-muted">
              No endpoints yet. Add one below to start receiving events.
            </p>
          )}
        </section>
        <section
          aria-labelledby="add-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="add-title" className="mb-3 text-h3 font-semibold">
            Add an endpoint
          </h2>
          <AddWebhookForm
            action={createWebhookAction.bind(null, slug)}
            slug={slug}
            events={WEBHOOK_EVENT_TYPES.map((e) => ({
              type: e.type,
              label: e.label,
              group: e.group,
            }))}
          />
        </section>
      </main>
    </>
  );
}
