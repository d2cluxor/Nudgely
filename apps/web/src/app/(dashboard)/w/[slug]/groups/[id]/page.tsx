import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Download, MousePointerClick, QrCode, ShieldCheck, UsersRound } from 'lucide-react';
import { can, GROUP_CONSENT_NOTE, GROUP_MAX_PARTICIPANTS } from '@nudgely/core';
import {
  getWaGroup,
  listSegments,
  markWaGroupRead,
  waGroupAnalytics,
  type GroupMessageView,
  type WaGroupAnalytics,
} from '@nudgely/db';
import {
  decideJoinAction,
  deleteGroupAction,
  inviteGroupAction,
  postGroupAction,
  removeMemberAction,
  resetInviteAction,
  simulateGroupAction,
  updateGroupAction,
} from '@/app/wa-group-actions';
import { CopyField } from '@/components/channel-forms';
import { ActionButton } from '@/components/forms';
import { ScrollToBottom } from '@/components/scroll-to-bottom';
import { TopBar } from '@/components/top-bar';
import {
  chatTime,
  dayLabel,
  WaBubble,
  WaDayChip,
  WaHeader,
  WaMedia,
  WaNote,
  WaText,
} from '@/components/wa-chat';
import {
  GroupComposer,
  GroupInviteForm,
  GroupSettingsForm,
  SimulateGroupForm,
} from '@/components/wa-group-forms';
import { GroupStatus } from '@/components/wa-group-status';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'WhatsApp group' };
export const dynamic = 'force-dynamic';

const num = (n: number) => n.toLocaleString('en-IN');
const when = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

const EVENT_TEXT: Record<string, string> = {
  joined: 'joined with the invite link',
  left: 'left the group',
  removed: 'was removed by your team',
  join_requested: 'asked to join',
  join_request_revoked: 'withdrew the request to join',
  join_approved: 'was approved to join',
  join_rejected: 'was not approved',
};

/** The group chat, drawn like the inbox, with a group badge on the header. */
function GroupChat({
  messages,
  slug,
  charges = {},
}: {
  messages: GroupMessageView[];
  slug: string;
  charges?: Record<string, { chargeMinor: number | null }>;
}) {
  const sorted = [...messages].sort((a, b) => a.at.getTime() - b.at.getTime());
  const out: React.ReactNode[] = [];
  let lastDay = '';
  let lastSide = '';
  let lastSender = '';
  for (const m of sorted) {
    const day = dayKey.format(m.at);
    if (day !== lastDay) {
      out.push(<WaDayChip key={`d-${day}`}>{dayLabel(m.at)}</WaDayChip>);
      lastDay = day;
      lastSide = '';
    }
    const side = m.direction === 'out' ? 'out' : 'in';
    const tail = side !== lastSide || m.sender !== lastSender;
    out.push(
      <WaBubble
        key={m.id}
        side={side}
        tail={tail}
        time={chatTime(m.at)}
        {...(side === 'out' ? { status: m.status } : {})}
        label={tail ? m.sender : undefined}
        media={m.media ? <WaMedia media={m.media} base={`/w/${slug}/media`} /> : undefined}
        footer={
          side === 'out' && (m.deliveredCount || m.clicks || charges[m.id]?.chargeMinor) ? (
            <span className="inline-flex items-center gap-2">
              {charges[m.id]?.chargeMinor ? (
                <span>≈ ₹{((charges[m.id]!.chargeMinor ?? 0) / 100).toFixed(2)} ·</span>
              ) : null}
              {m.deliveredCount ? `Delivered to ${m.deliveredCount}` : null}
              {m.readCount ? ` · read by ${m.readCount}` : null}
              {m.clicks ? (
                <span className="inline-flex items-center gap-1">
                  <MousePointerClick aria-hidden className="size-3" />
                  {m.clicks} link {m.clicks === 1 ? 'click' : 'clicks'}
                </span>
              ) : null}
            </span>
          ) : undefined
        }
        problem={m.status === 'failed' ? (m.error ?? 'Not sent') : null}
      >
        {m.text ? (
          <WaText text={m.text} />
        ) : m.media ? null : (
          <span className="italic text-wa-meta">
            {m.templateName
              ? `Template “${m.templateName}”`
              : m.direction === 'in'
                ? 'Message'
                : 'Message'}
          </span>
        )}
      </WaBubble>,
    );
    lastSide = side;
    lastSender = m.sender;
  }
  return <>{out.length ? out : <WaNote>No messages in this group yet.</WaNote>}</>;
}

/** Members at the end of each day (one series: no legend; hover titles and a table view). */
function MembersChart({ a }: { a: WaGroupAnalytics }) {
  const max = Math.max(1, GROUP_MAX_PARTICIPANTS, ...a.members.map((p) => p.members));
  const last = a.members[a.members.length - 1];
  return (
    <figure
      className="space-y-2"
      aria-labelledby="members-chart-t"
      data-testid="group-members-chart"
    >
      <figcaption id="members-chart-t" className="text-sm font-medium">
        Members over the last {a.members.length} days
      </figcaption>
      <p className="text-xs text-fg-muted">
        {last ? `${num(last.members)} now.` : null} {num(a.totals.joins)} joined and{' '}
        {num(a.totals.leaves)} left since the group started.
      </p>
      <div aria-hidden className="flex h-24 items-end gap-0.5 border-b border-border">
        {a.members.map((p) => (
          <div
            key={p.day}
            title={`${p.day}: ${p.members} members (${p.joins} joined, ${p.leaves} left)`}
            className="flex h-full flex-1 items-end hover:bg-surface-2"
          >
            <div
              className="w-full rounded-t bg-primary"
              style={{ height: p.members ? `${Math.max(3, (p.members / max) * 100)}%` : 0 }}
            />
          </div>
        ))}
      </div>
      <div aria-hidden className="flex justify-between text-xs text-fg-subtle tabular-nums">
        <span>{a.members[0]?.day}</span>
        <span>{last?.day}</span>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-primary">Show numbers</summary>
        <table className="mt-2 w-full max-w-md text-left">
          <thead>
            <tr>
              <th scope="col" className="font-medium">
                Day
              </th>
              <th scope="col" className="text-right font-medium">
                Members
              </th>
              <th scope="col" className="text-right font-medium">
                Joined
              </th>
              <th scope="col" className="text-right font-medium">
                Left
              </th>
              <th scope="col" className="text-right font-medium">
                Member messages
              </th>
              <th scope="col" className="text-right font-medium">
                Your posts
              </th>
            </tr>
          </thead>
          <tbody>
            {a.members.map((p, i) => (
              <tr key={p.day}>
                <td>{p.day}</td>
                <td className="text-right tabular-nums">{p.members}</td>
                <td className="text-right tabular-nums">{p.joins}</td>
                <td className="text-right tabular-nums">{p.leaves}</td>
                <td className="text-right tabular-nums">{a.messagesByDay[i]?.fromMembers ?? 0}</td>
                <td className="text-right tabular-nums">{a.messagesByDay[i]?.fromBrand ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

export default async function GroupPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(actor.role, 'campaigns.read') && !can(actor.role, 'timeline.read')) notFound();
  const pool = appPool();
  const d = await getWaGroup(pool, actor, id);
  if (!d) notFound();
  const [analytics, segments] = await Promise.all([
    can(actor.role, 'campaigns.read') ? waGroupAnalytics(pool, actor, id) : Promise.resolve(null),
    d.canSend && can(actor.role, 'segments.read') ? listSegments(pool, actor) : Promise.resolve([]),
  ]);
  if (d.group.unread && !viewAs) await markWaGroupRead(pool, actor, id).catch(() => undefined);
  const g = d.group;
  const active = g.status === 'active';
  const windowOpen = d.windowEndsAt !== null;
  const members = d.members.filter((m) => m.status === 'member' || m.status === 'removing');
  const requests = d.members.filter((m) => m.status === 'requested');
  const past = d.members.filter(
    (m) => m.status === 'left' || m.status === 'removed' || m.status === 'rejected',
  );
  const base = `/w/${slug}/groups/${id}`;
  return (
    <>
      <TopBar title={g.subject} />
      <main className="space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/groups`} className="text-sm text-primary hover:underline">
          ← WhatsApp groups
        </Link>
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          <GroupStatus status={g.status} />
          <span>{g.purposeLabel}</span>
          <span>
            · {g.members} of {GROUP_MAX_PARTICIPANTS} members
          </span>
          {g.numberName ? <span>· from {g.numberName}</span> : null}
          {g.joinApprovalMode === 'approval_required' ? (
            <span>· you approve each person</span>
          ) : null}
          {d.pendingOps ? (
            <span>
              · {d.pendingOps} change{d.pendingOps === 1 ? '' : 's'} on the way to WhatsApp
            </span>
          ) : null}
        </div>
        {g.error ? (
          <p
            role="alert"
            className="max-w-3xl rounded-md bg-danger-bg px-3 py-2 text-sm text-danger"
          >
            {g.error}
          </p>
        ) : null}
        {g.status === 'creating' ? (
          <p className="max-w-3xl rounded-md bg-surface-2 px-3 py-2 text-sm">
            WhatsApp is creating the group. The invite link appears here within a minute. Refresh to
            check.
          </p>
        ) : null}

        <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {/* The group conversation (inbox style). */}
          <section
            aria-label="Group chat"
            className="flex min-h-[28rem] flex-col overflow-hidden rounded-lg border border-border"
          >
            <WaHeader
              name={g.subject}
              avatar={
                g.pictureFileId ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={`${base}/picture`}
                    alt=""
                    className="size-10 rounded-full object-cover"
                  />
                ) : (
                  <span className="grid size-10 place-items-center rounded-full bg-white/20">
                    <UsersRound aria-hidden className="size-5" />
                  </span>
                )
              }
              sub={
                <>
                  <span
                    className="mr-1 rounded-full bg-white/20 px-1.5 text-[0.6875rem] font-medium"
                    data-testid="group-badge"
                  >
                    Group
                  </span>
                  {members.map((m) => m.name).join(', ') || 'No members yet'}
                </>
              }
            />
            <div className="wa-wall max-h-[36rem] flex-1 overflow-y-auto px-3 py-2">
              <GroupChat messages={d.messages} slug={slug} charges={d.postCharges} />
              <ScrollToBottom signal={d.messages[0]?.id ?? 'none'} />
            </div>
            {active && (d.canSend || d.canReply) && !viewAs ? (
              <div className="border-t border-border bg-surface p-3">
                {windowOpen ? (
                  <p className="mb-2 text-xs text-fg-muted">
                    A member wrote recently: free messages allowed until{' '}
                    {when.format(d.windowEndsAt!)}.
                  </p>
                ) : null}
                <GroupComposer
                  action={postGroupAction.bind(null, slug, id, !d.canSend)}
                  templates={d.templates}
                  windowOpen={windowOpen}
                  reply={!d.canSend}
                  costLines={{
                    service: d.postCost.estimates.group_service.line,
                    marketing: d.postCost.estimates.group_marketing.line,
                    utility: d.postCost.estimates.group_utility.line,
                  }}
                />
              </div>
            ) : null}
          </section>

          <div className="space-y-6">
            <section
              aria-labelledby="invite-h"
              className="space-y-3 rounded-lg border border-border bg-surface p-4"
            >
              <h2 id="invite-h" className="font-semibold">
                Invite link and QR
              </h2>
              {g.inviteLink ? (
                <>
                  <CopyField label="Invite link" value={g.inviteLink} testId="group-invite-link" />
                  <div className="flex flex-wrap items-start gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`${base}/qr?format=svg`}
                      alt="QR code for the group invite link"
                      className="size-36 rounded-md border border-border bg-white p-1"
                    />
                    <div className="space-y-1 text-sm">
                      <a
                        href={`${base}/qr?format=png&download=1`}
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        <Download aria-hidden className="size-4" /> PNG (print)
                      </a>
                      <br />
                      <a
                        href={`${base}/qr?format=svg&download=1`}
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        <QrCode aria-hidden className="size-4" /> SVG (any size)
                      </a>
                      <p className="max-w-56 text-fg-muted">
                        Put it on workshop slides, packaging inserts or your store counter.
                      </p>
                    </div>
                  </div>
                  {d.canEdit && active ? (
                    <ActionButton
                      action={resetInviteAction.bind(null, slug, id)}
                      label="Get a new link"
                      confirmText="The current link and QR code stop working. Members stay in the group. Continue?"
                    />
                  ) : null}
                </>
              ) : (
                <p className="text-sm text-fg-muted">No invite link yet.</p>
              )}
              {d.canSend && active && g.inviteLink && !viewAs ? (
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium text-primary">
                    Send the link on WhatsApp to customers
                  </summary>
                  <div className="mt-3">
                    {segments.length && d.templates.length ? (
                      <GroupInviteForm
                        action={inviteGroupAction.bind(null, slug, id)}
                        templates={d.templates}
                        segments={segments.map((s) => ({ id: s.id, name: s.name }))}
                        defaultTemplateId={g.inviteTemplateId}
                      />
                    ) : (
                      <p className="text-fg-muted">
                        You need a segment and an approved template first.
                      </p>
                    )}
                  </div>
                </details>
              ) : null}
            </section>

            <section
              aria-labelledby="members-h"
              className="space-y-3 rounded-lg border border-border bg-surface p-4"
            >
              <h2 id="members-h" className="font-semibold">
                Members ({members.length} of {GROUP_MAX_PARTICIPANTS})
              </h2>
              {requests.length ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-medium">Waiting for your approval</h3>
                  <ul className="divide-y divide-border text-sm">
                    {requests.map((m) => (
                      <li key={m.id} className="flex flex-wrap items-center gap-2 py-2">
                        <span className="flex-1">
                          {m.name}{' '}
                          {m.phone ? <span className="text-fg-muted">{m.phone}</span> : null}
                        </span>
                        {d.canEdit && !viewAs ? (
                          <>
                            <ActionButton
                              action={decideJoinAction.bind(null, slug, id, m.id, 'approve')}
                              label="Approve"
                            />
                            <ActionButton
                              action={decideJoinAction.bind(null, slug, id, m.id, 'reject')}
                              label="Decline"
                              tone="danger"
                            />
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {members.length ? (
                <ul className="divide-y divide-border text-sm">
                  {members.map((m) => (
                    <li key={m.id} className="flex flex-wrap items-center gap-2 py-2">
                      <span className="min-w-0 flex-1">
                        {m.contactId ? (
                          <Link
                            href={`/w/${slug}/audience/${m.contactId}`}
                            className="font-medium hover:underline"
                          >
                            {m.name}
                          </Link>
                        ) : (
                          <span className="font-medium">{m.name}</span>
                        )}
                        <span className="block text-xs text-fg-muted">
                          {m.phone ?? ''}
                          {m.joinedAt ? ` · joined ${when.format(m.joinedAt)}` : ''}
                          {m.messageCount ? ` · ${m.messageCount} messages` : ''}
                        </span>
                      </span>
                      {m.status === 'removing' ? (
                        <span className="text-xs text-fg-muted">Removing…</span>
                      ) : d.canEdit && active && !viewAs ? (
                        <ActionButton
                          action={removeMemberAction.bind(null, slug, id, m.id)}
                          label="Remove"
                          tone="danger"
                          confirmText={`Remove ${m.name} from the group? WhatsApp tells them, and they cannot rejoin with the same link.`}
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-fg-muted">
                  Nobody has joined yet. Share the invite link.
                </p>
              )}
              {past.length ? (
                <details className="text-sm">
                  <summary className="cursor-pointer text-fg-muted">
                    Past members ({past.length})
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {past.map((m) => (
                      <li key={m.id}>
                        {m.name}{' '}
                        <span className="text-fg-muted">
                          ·{' '}
                          {m.status === 'left'
                            ? 'left'
                            : m.status === 'removed'
                              ? 'removed'
                              : 'not approved'}
                          {m.leftAt ? ` ${when.format(m.leftAt)}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              <p className="text-xs text-fg-muted">
                WhatsApp has no “only admins can post” setting for API groups yet. To moderate,
                remove people or turn on join approval when you create a group.
              </p>
            </section>

            {analytics ? (
              <section
                aria-labelledby="stats-h"
                className="space-y-3 rounded-lg border border-border bg-surface p-4"
              >
                <h2 id="stats-h" className="font-semibold">
                  How the group is doing
                </h2>
                <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                  <div>
                    <dt className="text-fg-muted">Your posts</dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {num(analytics.totals.posts)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted">Member messages</dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {num(analytics.totals.memberMessages)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted">Link clicks</dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {num(analytics.totals.clicks)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-muted">Invites → joined</dt>
                    <dd className="text-lg font-semibold tabular-nums">
                      {analytics.totals.inviteJoinRate === null
                        ? '—'
                        : `${analytics.totals.inviteJoinRate}%`}
                    </dd>
                  </div>
                </dl>
                <MembersChart a={analytics} />
                {analytics.posts.length ? (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-primary">Posts and clicks</summary>
                    <table className="mt-2 w-full text-left text-xs">
                      <thead>
                        <tr>
                          <th scope="col" className="font-medium">
                            Post
                          </th>
                          <th scope="col" className="text-right font-medium">
                            Delivered
                          </th>
                          <th scope="col" className="text-right font-medium">
                            Read
                          </th>
                          <th scope="col" className="text-right font-medium">
                            Clicks
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {analytics.posts.map((p) => (
                          <tr key={p.id}>
                            <td className="max-w-48 truncate">
                              {when.format(p.at)} · {p.text ?? 'Template or file'}
                            </td>
                            <td className="text-right tabular-nums">{p.delivered}</td>
                            <td className="text-right tabular-nums">{p.read}</td>
                            <td className="text-right tabular-nums">{p.clicks}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </details>
                ) : null}
              </section>
            ) : null}

            <section
              aria-labelledby="consent-h"
              className="space-y-2 rounded-lg border border-border bg-surface p-4 text-sm"
            >
              <h2 id="consent-h" className="flex items-center gap-2 font-semibold">
                <ShieldCheck aria-hidden className="size-4 text-success" /> Join and leave record
              </h2>
              <p className="text-fg-muted">{GROUP_CONSENT_NOTE}</p>
              {d.events.length ? (
                <ul className="max-h-56 space-y-1 overflow-y-auto">
                  {d.events.map((e) => (
                    <li key={e.id}>
                      <span className="text-fg-muted">{when.format(e.at)}</span> · {e.who}{' '}
                      {EVENT_TEXT[e.kind] ?? e.kind}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-fg-muted">Nothing yet.</p>
              )}
            </section>

            {g.sandbox && sandboxChannelEnabled() && active && d.canSend && !viewAs ? (
              <section
                aria-labelledby="sim-h"
                className="space-y-2 rounded-lg border border-dashed border-border p-4"
              >
                <h2 id="sim-h" className="font-semibold">
                  Try it with the test number
                </h2>
                <p className="text-sm text-fg-muted">
                  Nothing is sent. Pretend someone joins, writes or leaves.
                </p>
                <SimulateGroupForm action={simulateGroupAction.bind(null, slug, id)} />
              </section>
            ) : null}

            {d.canEdit && !viewAs && g.status !== 'deleted' && g.status !== 'deleting' ? (
              <section
                aria-labelledby="settings-h"
                className="space-y-3 rounded-lg border border-border bg-surface p-4"
              >
                <h2 id="settings-h" className="font-semibold">
                  Group settings
                </h2>
                <GroupSettingsForm
                  action={updateGroupAction.bind(null, slug, id)}
                  subject={g.subject}
                  description={g.description}
                  inviteTemplateId={g.inviteTemplateId}
                  templates={d.templates}
                />
                <ActionButton
                  action={deleteGroupAction.bind(null, slug, id)}
                  label="Delete group"
                  tone="danger"
                  confirmText="Delete the group? WhatsApp removes everyone, including you. The chat history stays here."
                />
              </section>
            ) : null}
          </div>
        </div>
      </main>
    </>
  );
}
