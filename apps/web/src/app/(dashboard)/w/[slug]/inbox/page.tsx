import type { Metadata } from 'next';
import Link from 'next/link';
import {
  CircleSlash,
  MessageSquareText,
  MousePointerClick,
  RotateCcw,
  Inbox,
  type LucideIcon,
} from 'lucide-react';
import { can, type InboundIntent, type KeywordAction } from '@nudgely/core';
import {
  REPLY_FILTERS,
  getAutoReplies,
  listChannelAccounts,
  listKeywordRules,
  listReplies,
  type ReplyFilter,
} from '@nudgely/db';
import {
  addKeywordAction,
  deleteKeywordAction,
  saveAutoRepliesAction,
  simulateReplyAction,
} from '@/app/reply-actions';
import { EmptyState } from '@/components/empty-state';
import { ActionButton } from '@/components/forms';
import { AddKeywordForm, AutoRepliesForm, SimulateReplyForm } from '@/components/reply-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Replies' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

const FILTER_LABEL: Record<ReplyFilter, string> = {
  all: 'All',
  stop: 'Opt-outs',
  start: 'Opt-ins',
  buttons: 'Button replies',
  free_text: 'Messages',
};

// Icon + word, never colour alone (doc 09 §6).
const CHOICE: Record<string, string> = {
  confirm: 'Confirmed',
  cancel: 'Cancel',
  change_address: 'Change address',
};

const INTENT: Record<InboundIntent, { label: string; icon: LucideIcon; className: string }> = {
  stop: { label: 'Opted out', icon: CircleSlash, className: 'bg-danger-bg text-danger' },
  start: { label: 'Opted in', icon: RotateCcw, className: 'bg-success-bg text-success' },
  button_reply: { label: 'Button', icon: MousePointerClick, className: 'bg-info-bg text-info' },
  quick_reply: { label: 'Button', icon: MousePointerClick, className: 'bg-info-bg text-info' },
  free_text: { label: 'Message', icon: MessageSquareText, className: 'bg-surface-2 text-fg-muted' },
  other: { label: 'Other', icon: MessageSquareText, className: 'bg-surface-2 text-fg-muted' },
};

const ACTION_TEXT: Record<KeywordAction, string> = {
  optout_marketing: 'Opt out of promotions',
  optout_all: 'Opt out of all WhatsApp messages',
  optin_marketing: 'Subscribe again (only people who opted in before)',
};

export default async function RepliesPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ filter?: string }>;
}) {
  const { slug } = await params;
  const { filter: rawFilter } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'timeline.read'))
    return (
      <>
        <TopBar title="Replies" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see customer replies.</p>
        </main>
      </>
    );
  const filter = (REPLY_FILTERS as readonly string[]).includes(rawFilter ?? '')
    ? (rawFilter as ReplyFilter)
    : 'all';
  const canManageKeywords = can(membership.role, 'workspace.settings.edit');
  const [replies, keywords, accounts, autoReplies] = await Promise.all([
    listReplies(appPool(), actor, { filter }),
    can(membership.role, 'consents.read')
      ? listKeywordRules(appPool(), actor)
      : Promise.resolve([]),
    can(membership.role, 'channels.read')
      ? listChannelAccounts(appPool(), actor)
      : Promise.resolve([]),
    can(membership.role, 'consents.read')
      ? getAutoReplies(appPool(), actor)
      : Promise.resolve(null),
  ]);
  const offerSimulate =
    sandboxChannelEnabled() &&
    can(membership.role, 'campaigns.send') &&
    accounts.some((a) => a.sandbox && a.status === 'active');
  const builtIn = keywords.filter((k) => k.builtIn);
  const custom = keywords.filter((k) => !k.builtIn);

  return (
    <>
      <TopBar title="Replies" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          What customers send back on WhatsApp. Opt-out keywords and the “Stop promotions” button
          take effect at once. Replying from here arrives with the shared inbox.
        </p>
        <nav aria-label="Filter replies" className="flex flex-wrap gap-2">
          {REPLY_FILTERS.map((f) => (
            <Link
              key={f}
              href={f === 'all' ? `/w/${slug}/inbox` : `/w/${slug}/inbox?filter=${f}`}
              aria-current={f === filter ? 'page' : undefined}
              className={`inline-flex min-h-9 items-center rounded-full px-3 text-sm ${f === filter ? 'bg-primary text-primary-fg' : 'border border-border hover:bg-surface-2'}`}
            >
              {FILTER_LABEL[f]}
            </Link>
          ))}
        </nav>

        {replies.length === 0 ? (
          <EmptyState
            icon={Inbox}
            title={filter === 'all' ? 'No replies yet' : 'Nothing here'}
            body="Replies to your campaigns and messages show up here, including STOP and button taps."
          />
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-fg-muted">
              <tr>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Received
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  From
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Message
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Type
                </th>
                <th scope="col" className="py-2 font-medium">
                  In reply to
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {replies.map((r) => {
                const i = INTENT[r.intent];
                const Icon = i.icon;
                return (
                  <tr key={r.id}>
                    <td className="py-2 pr-4 whitespace-nowrap text-fg-muted">
                      {timeFmt.format(r.receivedAt)}
                    </td>
                    <td className="py-2 pr-4">
                      {r.contactId ? (
                        <Link
                          href={`/w/${slug}/audience/${r.contactId}`}
                          className="font-medium text-primary hover:underline"
                        >
                          {r.contactName ?? r.phone ?? 'Contact'}
                        </Link>
                      ) : (
                        <span>Unknown number</span>
                      )}
                      {r.phone && r.contactName ? (
                        <span className="block text-xs text-fg-muted">{r.phone}</span>
                      ) : null}
                    </td>
                    <td className="max-w-md py-2 pr-4 break-words">
                      {r.text ?? <span className="text-fg-muted">({r.type})</span>}
                      {r.keyword ? (
                        <span className="block text-xs text-fg-muted">Matched “{r.keyword}”</span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-4">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${i.className}`}
                      >
                        <Icon aria-hidden className="size-3.5" />
                        {i.label}
                      </span>
                    </td>
                    <td className="py-2">
                      {r.campaignId ? (
                        <Link
                          href={`/w/${slug}/campaigns/${r.campaignId}`}
                          className="text-primary hover:underline"
                        >
                          {r.campaignName}
                        </Link>
                      ) : r.journeyId ? (
                        <>
                          <Link
                            href={`/w/${slug}/journeys/${r.journeyId}`}
                            className="text-primary hover:underline"
                          >
                            {r.journeyName}
                          </Link>
                          {r.journeyChoice ? (
                            <span className="block text-xs text-fg-muted">
                              Answered: {CHOICE[r.journeyChoice] ?? r.journeyChoice}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-fg-muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          {keywords.length ? (
            <section
              aria-labelledby="keywords-title"
              className="space-y-4 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="keywords-title" className="font-semibold">
                Opt-out and opt-in keywords
              </h2>
              <p className="text-sm text-fg-muted">
                Single words count only when they are the whole message, so “don’t stop my delivery”
                never opts anyone out. Capitals, spaces and punctuation are ignored.
              </p>
              <details>
                <summary className="cursor-pointer text-sm font-medium text-primary">
                  Built-in keywords ({builtIn.length})
                </summary>
                <ul className="mt-2 space-y-1 text-sm">
                  {(['optout_all', 'optout_marketing', 'optin_marketing'] as const).map((a) => (
                    <li key={a}>
                      <span className="font-medium">{ACTION_TEXT[a]}:</span>{' '}
                      {builtIn
                        .filter((k) => k.action === a)
                        .map((k) => (k.matchType === 'prefix' ? `${k.pattern}…` : k.pattern))
                        .join(', ')}
                    </li>
                  ))}
                </ul>
              </details>
              {custom.length ? (
                <ul className="divide-y divide-border text-sm" aria-label="Your keywords">
                  {custom.map((k) => (
                    <li key={k.id} className="flex items-center gap-3 py-2">
                      <span className="flex-1">
                        <span className="font-medium">
                          {k.matchType === 'prefix' ? `${k.pattern}…` : k.pattern}
                        </span>{' '}
                        <span className="text-fg-muted">— {ACTION_TEXT[k.action]}</span>
                      </span>
                      {canManageKeywords && k.id ? (
                        <ActionButton
                          action={deleteKeywordAction.bind(null, slug, k.id)}
                          label="Remove"
                          tone="danger"
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {canManageKeywords ? (
                <AddKeywordForm action={addKeywordAction.bind(null, slug)} />
              ) : null}
            </section>
          ) : null}

          {autoReplies ? (
            <section
              aria-labelledby="auto-replies-title"
              className="space-y-3 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="auto-replies-title" className="font-semibold">
                Confirmation replies
              </h2>
              <p className="text-sm text-fg-muted">
                When a keyword changes someone’s consent, we reply once on WhatsApp so they know it
                worked. It is a free reply inside the 24-hour window that their message opened.
              </p>
              <AutoRepliesForm
                action={saveAutoRepliesAction.bind(null, slug)}
                enabled={autoReplies.enabled}
                texts={autoReplies.texts}
                defaults={autoReplies.defaults}
                canEdit={canManageKeywords}
              />
            </section>
          ) : null}

          {offerSimulate ? (
            <section
              aria-labelledby="simulate-title"
              className="space-y-3 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="simulate-title" className="font-semibold">
                Try it with the test number
              </h2>
              <p className="text-sm text-fg-muted">
                Pretend a customer replied. It is processed exactly like a real reply, so opt-outs
                change their consent.
              </p>
              <SimulateReplyForm action={simulateReplyAction.bind(null, slug)} />
            </section>
          ) : null}
        </div>
      </main>
    </>
  );
}
