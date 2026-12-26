import type { Metadata } from 'next';
import Link from 'next/link';
import { AtSign, MessageCircle, MessagesSquare, Send } from 'lucide-react';
import { can, describeCommentRule } from '@nudgely/core';
import {
  listCommentRules,
  listInstagramAccounts,
  recentComments,
  type CommentView,
} from '@nudgely/db';
import {
  addTestInstagramAction,
  connectInstagramAction,
  deleteCommentRuleAction,
  disconnectInstagramAction,
  saveCommentRuleAction,
  setCommentRuleActiveAction,
  simulateInstagramAction,
} from '@/app/instagram-actions';
import {
  AddTestAccountButton,
  CommentRuleForm,
  ConnectInstagramForm,
  SimulateForm,
  SmallAction,
} from '@/components/instagram-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Instagram' };
export const dynamic = 'force-dynamic';

const SKIP: Record<string, string> = {
  too_old: 'older than 7 days',
  already_sent_today: 'already got this DM today',
  no_commenter: 'commenter unknown',
};

function outcome(c: CommentView): { text: string; tone: string } {
  if (c.outcome === 'no_match')
    return { text: 'No rule matched', tone: 'bg-surface-2 text-fg-muted' };
  if (c.outcome === 'skipped')
    return {
      text: `Skipped: ${SKIP[c.skipReason ?? ''] ?? c.skipReason ?? ''}`,
      tone: 'bg-warning-bg text-warning',
    };
  const dm =
    c.dmStatus === 'failed'
      ? 'DM failed'
      : c.dmStatus === 'queued' || c.dmStatus === 'sending'
        ? 'DM on its way'
        : c.dmStatus === 'read'
          ? 'DM read'
          : 'DM sent';
  return {
    text: dm,
    tone: c.dmStatus === 'failed' ? 'bg-danger-bg text-danger' : 'bg-success-bg text-success',
  };
}

const when = (d: Date) =>
  d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

export default async function InstagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ a?: string }>;
}) {
  const { slug } = await params;
  const q = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const pool = appPool();
  const canSee = can(membership.role, 'channels.read') && can(membership.role, 'journeys.read');
  if (!canSee)
    return (
      <>
        <TopBar title="Instagram" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see Instagram settings.</p>
        </main>
      </>
    );
  const accounts = await listInstagramAccounts(pool, actor);
  const account = accounts.find((a) => a.id === q.a) ?? accounts[0] ?? null;
  const [rules, comments] = account
    ? await Promise.all([
        listCommentRules(pool, actor, account.id),
        recentComments(pool, actor, account.id, 30),
      ])
    : [[], []];
  const canManage = can(membership.role, 'channels.manage');
  const canEdit = can(membership.role, 'journeys.write');
  const isTest = account?.provider === 'instagram_sandbox';
  const offerTest =
    sandboxChannelEnabled() &&
    canManage &&
    !accounts.some((a) => a.provider === 'instagram_sandbox');

  return (
    <>
      <TopBar title="Instagram" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <p className="max-w-3xl text-fg-muted">
          Instagram DMs land in the same inbox as WhatsApp, so your team answers both in one place.
          When someone comments a keyword on a post or reel — “price”, “link”, “details” — they get
          a DM straight away, and the comment can get a public reply too.
        </p>

        <section
          aria-labelledby="accounts-title"
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="accounts-title" className="text-h4 font-semibold">
            Accounts
          </h2>
          {accounts.length ? (
            <ul className="divide-y divide-border">
              {accounts.map((a) => (
                <li
                  key={a.id}
                  className="flex flex-wrap items-center gap-3 py-3"
                  data-testid="ig-account"
                >
                  <span className="grid size-10 place-items-center rounded-full bg-gradient-to-br from-[#f58529] via-[#dd2a7b] to-[#8134af] text-white">
                    <AtSign aria-hidden className="size-5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">
                      {a.username ? `@${a.username}` : a.displayName}
                      {a.provider === 'instagram_sandbox' ? (
                        <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs text-warning">
                          Test account
                        </span>
                      ) : null}
                    </span>
                    <span className="block text-sm text-fg-muted">
                      Last 7 days: {a.stats.chats7d} {a.stats.chats7d === 1 ? 'chat' : 'chats'} ·{' '}
                      {a.stats.comments7d} {a.stats.comments7d === 1 ? 'comment' : 'comments'} ·{' '}
                      {a.stats.dms7d} automatic {a.stats.dms7d === 1 ? 'DM' : 'DMs'}
                    </span>
                  </span>
                  {accounts.length > 1 ? (
                    <Link
                      href={`/w/${slug}/instagram?a=${a.id}`}
                      className="text-sm text-primary hover:underline"
                      aria-current={a.id === account?.id ? 'true' : undefined}
                    >
                      {a.id === account?.id ? 'Showing' : 'Show rules'}
                    </Link>
                  ) : null}
                  {canManage ? (
                    <SmallAction
                      action={disconnectInstagramAction.bind(null, slug, a.id)}
                      label="Disconnect"
                      danger
                      confirm="Disconnect this Instagram account? DMs and comments stop arriving; past chats stay."
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No Instagram account yet.</p>
          )}
          {canManage ? (
            <details className="rounded-md border border-border bg-bg p-4" open={!accounts.length}>
              <summary className="cursor-pointer font-medium">
                Connect an Instagram business or creator account
              </summary>
              <div className="mt-3 grid gap-6 lg:grid-cols-2">
                <ConnectInstagramForm action={connectInstagramAction.bind(null, slug)} />
                <div className="space-y-2 text-sm text-fg-muted">
                  <p className="font-medium text-fg">Before you connect</p>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>Switch the account to Business or Creator in the Instagram app.</li>
                    <li>
                      In Instagram settings → Messages and story replies → Message controls, allow
                      access to messages.
                    </li>
                    <li>
                      Meta must have approved the app for instagram_business_manage_messages and
                      instagram_business_manage_comments.
                    </li>
                  </ul>
                  <p>
                    Instagram rules: you can only message people who wrote to you (24 hours; up to 7
                    days for a person on your team), and one DM per comment.
                  </p>
                </div>
              </div>
            </details>
          ) : null}
          {offerTest ? (
            <div className="flex flex-wrap items-center gap-3 text-sm text-fg-muted">
              <AddTestAccountButton action={addTestInstagramAction.bind(null, slug)} />
              Try comment-to-DM without a real account: you play the customer.
            </div>
          ) : null}
        </section>

        {account ? (
          <>
            <section
              aria-labelledby="rules-title"
              className="space-y-4 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="rules-title" className="flex items-center gap-2 text-h4 font-semibold">
                <MessageCircle aria-hidden className="size-5" />
                Comment-to-DM rules
              </h2>
              {rules.length ? (
                <ul className="space-y-3">
                  {rules.map((r) => (
                    <li
                      key={r.id}
                      className="rounded-md border border-border bg-bg"
                      data-testid="ig-rule"
                    >
                      <div className="flex flex-wrap items-center gap-3 p-4">
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2 font-medium">
                            {r.name}
                            <span
                              className={`rounded-full px-2 py-0.5 text-xs ${r.active ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'}`}
                            >
                              {r.active ? 'On' : 'Off'}
                            </span>
                          </span>
                          <span className="block text-sm text-fg-muted">
                            {describeCommentRule(r)}
                          </span>
                          <span
                            className="block text-sm text-fg-subtle"
                            data-testid="ig-rule-stats"
                          >
                            {r.stats.comments} {r.stats.comments === 1 ? 'comment' : 'comments'} ·{' '}
                            {r.stats.dms} {r.stats.dms === 1 ? 'DM' : 'DMs'} sent
                            {r.stats.skipped ? ` · ${r.stats.skipped} skipped` : ''}
                            {r.stats.lastAt ? ` · last ${when(r.stats.lastAt)}` : ''}
                          </span>
                        </span>
                        {canEdit ? (
                          <span className="flex gap-2">
                            <SmallAction
                              action={setCommentRuleActiveAction.bind(null, slug, r.id, !r.active)}
                              label={r.active ? 'Turn off' : 'Turn on'}
                            />
                            <SmallAction
                              action={deleteCommentRuleAction.bind(null, slug, r.id)}
                              label="Delete"
                              danger
                              confirm={`Delete the rule “${r.name}”?`}
                            />
                          </span>
                        ) : null}
                      </div>
                      <details className="border-t border-border px-4 py-3">
                        <summary className="cursor-pointer text-sm text-primary">
                          {canEdit ? 'Edit' : 'Details'}
                        </summary>
                        <div className="mt-3">
                          <CommentRuleForm
                            action={saveCommentRuleAction.bind(null, slug, account.id, r.id)}
                            initial={r}
                            canEdit={canEdit}
                          />
                        </div>
                      </details>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-fg-muted">
                  No rules yet. Start with the comment people leave most, like “price” or “link”.
                </p>
              )}
              {canEdit ? (
                <details
                  className="rounded-md border border-dashed border-border bg-bg p-4"
                  open={!rules.length}
                >
                  <summary className="cursor-pointer font-medium">Add a rule</summary>
                  <div className="mt-3">
                    <CommentRuleForm
                      key={rules.length}
                      action={saveCommentRuleAction.bind(null, slug, account.id, null)}
                      canEdit
                    />
                  </div>
                </details>
              ) : null}
            </section>

            {isTest && can(membership.role, 'inbox.reply') ? (
              <section
                aria-labelledby="sim-title"
                className="space-y-3 rounded-lg border border-warning/40 bg-warning-bg/40 p-5"
              >
                <h2 id="sim-title" className="flex items-center gap-2 text-h4 font-semibold">
                  <Send aria-hidden className="size-5" />
                  Play the customer
                </h2>
                <p className="text-sm text-fg-muted">
                  Test account only. Post a comment or send a DM as a made-up customer and watch
                  what happens.
                </p>
                <SimulateForm
                  action={simulateInstagramAction.bind(null, slug, account.id)}
                  slug={slug}
                />
              </section>
            ) : null}

            <section
              aria-labelledby="comments-title"
              className="space-y-3 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="comments-title" className="flex items-center gap-2 text-h4 font-semibold">
                <MessagesSquare aria-hidden className="size-5" />
                Recent comments
              </h2>
              {comments.length ? (
                <ul className="divide-y divide-border" data-testid="ig-comments">
                  {comments.map((c) => {
                    const o = outcome(c);
                    return (
                      <li
                        key={c.id}
                        className="flex flex-wrap items-start gap-3 py-3 text-sm"
                        data-testid="ig-comment"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="font-medium">
                            {c.username ? `@${c.username}` : 'Someone'}
                          </span>{' '}
                          <span className="text-fg-muted">“{c.text ?? ''}”</span>
                          <span className="block text-xs text-fg-subtle">
                            {when(c.at)}
                            {c.ruleName ? ` · rule: ${c.ruleName}` : ''}
                            {c.publicReply
                              ? ` · public reply ${c.publicReply.status === 'sent' ? 'posted' : c.publicReply.status === 'failed' ? 'failed' : 'on its way'}: “${c.publicReply.text}”`
                              : ''}
                          </span>
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${o.tone}`}
                          data-testid="ig-comment-outcome"
                        >
                          {o.text}
                        </span>
                        {c.contactId && c.dmStatus ? (
                          <Link
                            href={`/w/${slug}/inbox?c=${c.contactId}`}
                            className="text-xs text-primary hover:underline"
                          >
                            Open chat
                          </Link>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-fg-muted">
                  No comments yet. New comments on your posts and reels show up here with what we
                  did.
                </p>
              )}
            </section>
          </>
        ) : null}
      </main>
    </>
  );
}
