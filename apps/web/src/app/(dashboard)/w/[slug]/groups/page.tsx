import type { Metadata } from 'next';
import Link from 'next/link';
import { ShieldCheck, UsersRound } from 'lucide-react';
import { can, GROUP_CONSENT_NOTE, GROUP_MAX_PARTICIPANTS } from '@nudgely/core';
import { listWaGroups } from '@nudgely/db';
import { createGroupAction } from '@/app/wa-group-actions';
import { TopBar } from '@/components/top-bar';
import { CreateGroupForm } from '@/components/wa-group-forms';
import { GroupStatus } from '@/components/wa-group-status';
import { listTime } from '@/components/wa-chat';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'WhatsApp groups' };
export const dynamic = 'force-dynamic';

export default async function GroupsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read'))
    return (
      <>
        <TopBar title="WhatsApp groups" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see WhatsApp groups.</p>
        </main>
      </>
    );
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const page = await listWaGroups(appPool(), actor);
  return (
    <>
      <TopBar title="WhatsApp groups" />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <section className="space-y-2">
          <p className="max-w-2xl text-fg-muted">
            Small WhatsApp groups run from your business number: a VIP or loyalty circle, a
            launch-day drop group, or one group per workshop batch. Share the invite link or QR
            code, post offers and updates, and answer members from one place.
          </p>
          <ul className="max-w-2xl list-disc space-y-1 pl-5 text-sm text-fg-muted">
            <li>
              WhatsApp allows groups only for numbers with the blue tick (Official Business Account)
              on the Cloud API, and not for numbers that also use the WhatsApp Business app.
            </li>
            <li>
              Up to {GROUP_MAX_PARTICIPANTS} people per group for now. People join only with the
              invite link.
            </li>
            <li>
              Groups take text, photos, videos, documents and templates. Buttons, lists and catalogs
              are not allowed. Every member a paid message reaches is charged as one message.
            </li>
          </ul>
          <p className="flex max-w-2xl items-start gap-2 rounded-md bg-surface-2 px-3 py-2 text-sm">
            <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
            {GROUP_CONSENT_NOTE}
          </p>
        </section>

        <section aria-labelledby="groups-h" className="space-y-3">
          <h2 id="groups-h" className="text-h4 font-semibold">
            Your groups
          </h2>
          {page.groups.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {page.groups.map((g) => (
                <li key={g.id}>
                  <Link
                    href={`/w/${slug}/groups/${g.id}`}
                    className="flex items-center gap-3 px-4 py-3 hover:bg-surface-2"
                  >
                    <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                      <UsersRound aria-hidden className="size-5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-medium">{g.subject}</span>
                        <GroupStatus status={g.status} />
                        {g.sandbox ? (
                          <span className="rounded-full bg-surface-2 px-2 text-xs text-fg-muted">
                            Test
                          </span>
                        ) : null}
                      </span>
                      <span className="block truncate text-sm text-fg-muted">
                        {g.purposeLabel} · {g.members} of {GROUP_MAX_PARTICIPANTS} members
                        {g.requests ? ` · ${g.requests} waiting to join` : ''}
                        {g.lastText ? ` · ${g.lastText}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-xs text-fg-subtle">
                      {g.lastAt ? listTime(g.lastAt) : null}
                      {g.unread ? (
                        <span className="ml-2 inline-grid h-5 min-w-5 place-items-center rounded-full bg-wa-accent px-1.5 font-semibold text-white">
                          {g.unread}
                        </span>
                      ) : null}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No groups yet.</p>
          )}
        </section>

        {page.canEdit ? (
          <section
            aria-labelledby="new-group-h"
            className="space-y-3 rounded-lg border border-border bg-surface p-4"
          >
            <h2 id="new-group-h" className="text-h4 font-semibold">
              New group
            </h2>
            {page.numbers.length ? (
              <CreateGroupForm
                action={createGroupAction.bind(null, slug)}
                numbers={page.numbers}
                templates={page.templates}
              />
            ) : (
              <p className="text-sm text-fg-muted">
                Connect a WhatsApp number first in{' '}
                <Link
                  href={`/w/${slug}/settings/channels`}
                  className="text-primary hover:underline"
                >
                  Settings → Channels
                </Link>
                .
              </p>
            )}
          </section>
        ) : null}
      </main>
    </>
  );
}
