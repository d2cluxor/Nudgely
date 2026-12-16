import type { Metadata } from 'next';
import { MessageCircle } from 'lucide-react';
import { can } from '@nudgely/core';
import { listChannelAccounts } from '@nudgely/db';
import { addSandboxChannelAction } from '@/app/campaign-actions';
import { EmptyState } from '@/components/empty-state';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Channels' };

const STATUS_LABEL: Record<string, string> = {
  pending: 'Setting up',
  active: 'Connected',
  restricted: 'Restricted',
  disconnected: 'Disconnected',
  error: 'Needs attention',
};

export default async function ChannelsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'channels.read'))
    return (
      <>
        <TopBar title="Channels" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see channel settings.</p>
        </main>
      </>
    );
  const accounts = await listChannelAccounts(appPool(), actor);
  const canManage = can(membership.role, 'channels.manage');
  const offerSandbox = sandboxChannelEnabled() && canManage && !accounts.some((a) => a.sandbox);

  return (
    <>
      <TopBar title="Channels" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <section
          aria-labelledby="wa-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="wa-title" className="text-h3 font-semibold">
            WhatsApp
          </h2>
          {accounts.filter((a) => a.channel === 'whatsapp').length === 0 ? (
            <EmptyState
              icon={MessageCircle}
              title="No WhatsApp number yet"
              body="Connecting your WhatsApp Business number through Meta arrives soon. Until then, campaigns can't be sent."
              note={
                offerSandbox
                  ? 'On this server you can add a test number to try sending.'
                  : undefined
              }
            />
          ) : (
            <ul className="mt-3 divide-y divide-border">
              {accounts
                .filter((a) => a.channel === 'whatsapp')
                .map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-3 py-3">
                    <span className="flex-1">
                      <span className="block font-medium">
                        {a.displayName}
                        {a.sandbox ? (
                          <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                            Test number
                          </span>
                        ) : null}
                      </span>
                      <span className="block text-sm text-fg-muted">
                        {a.phone ?? '—'}
                        {a.messagingLimitTier ? ` · ${a.messagingLimitTier}` : ''}
                        {a.qualityRating ? ` · Quality ${a.qualityRating.toLowerCase()}` : ''}
                      </span>
                    </span>
                    <span className="text-sm">{STATUS_LABEL[a.status] ?? a.status}</span>
                  </li>
                ))}
            </ul>
          )}
          {offerSandbox ? (
            <div className="mt-4 rounded-md bg-surface-2 p-3 text-sm">
              <p className="mb-2 text-fg-muted">
                A test number sends nothing. Templates are approved instantly and messages are
                marked delivered, so you can try campaigns end to end.
              </p>
              <ActionButton
                action={addSandboxChannelAction.bind(null, slug)}
                label="Add test number"
              />
            </div>
          ) : null}
        </section>
        <section
          aria-labelledby="email-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="email-title" className="text-h3 font-semibold">
            Email
          </h2>
          <p className="mt-2 text-sm text-fg-muted">
            Sending from your own domain arrives with email campaigns.
          </p>
        </section>
      </main>
    </>
  );
}
