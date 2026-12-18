import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import {
  erasureOriginLabel,
  getCompliance,
  getSendingRules,
  listErasureRequests,
} from '@nudgely/db';
import {
  publishNoticeAction,
  saveNoticeDraftAction,
  setDeriveTransactionalAction,
} from '@/app/compliance-actions';
import {
  DeriveTransactionalForm,
  NoticeDraftForm,
  PublishNoticeForm,
} from '@/components/compliance-forms';
import { decideErasureAction } from '@/app/erasure-actions';
import { DecideErasureForm } from '@/components/erasure-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Compliance' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const timeLabel = (t: string) => {
  const [h, m] = t.split(':').map(Number) as [number, number];
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

// Doc 09 S8: notice versions (fixed once published), opt-out keywords, sending rules and the
// order-derived consent switch, in one place.
export default async function CompliancePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [c, rules] = await Promise.all([
    getCompliance(appPool(), actor),
    getSendingRules(appPool(), actor),
  ]);
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const canErase = can(membership.role, 'erasure.execute');
  const seeErasures = canErase || can(membership.role, 'erasure.create');
  const erasures = seeErasures ? await listErasureRequests(appPool(), actor) : [];
  const STATUS: Record<string, string> = {
    received: 'Waiting for approval',
    verifying: 'Waiting for approval',
    approved: 'Approved, running',
    in_progress: 'Running',
    completed: 'Erased',
    rejected: 'Rejected',
  };
  const W = `/w/${slug}`;
  const card = 'rounded-lg border border-border bg-surface p-5';
  const txLive = c.notices.some((n) => n.purpose === 'transactional' && n.live);

  return (
    <>
      <TopBar title="Compliance" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>

        <section aria-labelledby="notices-title" className="space-y-4">
          <div>
            <h2 id="notices-title" className="text-h3 font-semibold">
              Consent notices
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              The words customers see when they agree to messages. Consent records quote the version
              that was live, so a published version can never be edited: write a new one instead.
              Imports offer the live offers notice as the text customers were shown.
            </p>
          </div>
          {c.notices.map((n) => {
            const id = `${n.channel}-${n.purpose}`;
            const next = n.draft?.version ?? (n.live?.version ?? n.past[0]?.version ?? 0) + 1;
            return (
              <article key={id} aria-labelledby={`${id}-title`} className={card}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 id={`${id}-title`} className="font-semibold">
                    {n.label}
                  </h3>
                  <p className="text-sm text-fg-muted">
                    {n.live
                      ? `Version ${n.live.version} live since ${dateFmt.format(n.live.publishedAt!)}`
                      : 'Nothing published yet'}
                    {n.grantsRecorded ? ` · quoted by ${n.grantsRecorded} consent records` : ''}
                  </p>
                </div>
                {n.live ? (
                  <blockquote className="mt-3 whitespace-pre-line rounded-md bg-surface-2 p-3 text-sm">
                    {n.live.text}
                    {n.live.url ? (
                      <span className="mt-1 block text-xs text-fg-muted">{n.live.url}</span>
                    ) : null}
                  </blockquote>
                ) : null}
                {canEdit ? (
                  <div className="mt-4 space-y-3">
                    <NoticeDraftForm
                      key={`${id}-${next}`}
                      hasDraft={!!n.draft}
                      action={saveNoticeDraftAction.bind(null, slug)}
                      channel={n.channel}
                      purpose={n.purpose}
                      idPrefix={id}
                      nextVersion={next}
                      initial={{
                        text: n.draft?.text ?? n.live?.text ?? '',
                        url: n.draft?.url ?? n.live?.url ?? '',
                      }}
                    />
                    {n.draft ? (
                      <PublishNoticeForm
                        action={publishNoticeAction.bind(null, slug)}
                        id={n.draft.id}
                        version={n.draft.version}
                        replaces={n.live?.version ?? null}
                      />
                    ) : null}
                  </div>
                ) : n.draft ? (
                  <p className="mt-3 text-sm text-fg-muted">
                    Version {n.draft.version} is drafted and not published.
                  </p>
                ) : null}
                {n.past.length ? (
                  <details className="mt-4 text-sm">
                    <summary className="cursor-pointer text-primary">
                      Earlier versions ({n.past.length})
                    </summary>
                    <ul className="mt-2 space-y-2">
                      {n.past.map((p) => (
                        <li key={p.id} className="rounded-md border border-border p-3">
                          <span className="block text-xs text-fg-muted">
                            Version {p.version}: {dateFmt.format(p.publishedAt!)} to{' '}
                            {dateFmt.format(p.retiredAt!)}
                          </span>
                          <span className="whitespace-pre-line">{p.text}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </article>
            );
          })}
        </section>

        <section aria-labelledby="derive-title" className={card}>
          <h2 id="derive-title" className="font-semibold">
            Order updates without a separate opt-in
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            When on, a customer who orders with a phone number or email is recorded as agreeing to
            order updates on that channel, quoting your live order-updates notice. It never
            overrides a customer who opted out, and never covers offers. Whether this is enough
            consent is still with legal counsel: check with yours before turning it on.
          </p>
          {!txLive ? (
            <p className="mt-2 rounded-md bg-warning-bg p-3 text-sm">
              Publish a WhatsApp or email order-updates notice above before turning this on.
            </p>
          ) : null}
          <div className="mt-3">
            <DeriveTransactionalForm
              action={setDeriveTransactionalAction.bind(null, slug)}
              on={c.deriveTransactionalConsent}
              canEdit={canEdit}
            />
          </div>
        </section>

        <section aria-labelledby="optout-title" className={card}>
          <h2 id="optout-title" className="font-semibold">
            Opting out
          </h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            <li>
              {c.keywords.builtIn} built-in keywords (STOP, UNSUBSCRIBE, बंद, band karo and others)
              and {c.keywords.custom} of your own stop offers or all messages; START and similar
              words subscribe again.
            </li>
            <li>
              Confirmation replies are {c.autoRepliesOn ? 'on' : 'off'}: customers{' '}
              {c.autoRepliesOn ? 'get' : 'do not get'} a message confirming the change.
            </li>
          </ul>
          <Link
            href={`${W}/inbox#keywords-title`}
            className="mt-2 inline-block text-sm text-primary hover:underline"
          >
            Manage keywords and replies
          </Link>
        </section>

        <section aria-labelledby="rules-title" className={card}>
          <h2 id="rules-title" className="font-semibold">
            Sending rules
          </h2>
          <p className="mt-1 text-sm">
            Quiet hours {timeLabel(rules.quiet.start)} to {timeLabel(rules.quiet.end)}; at most{' '}
            {rules.dailyCap} marketing {rules.dailyCap === 1 ? 'message' : 'messages'} a day and{' '}
            {rules.weeklyCap} a week per customer.
          </p>
          <Link
            href={`${W}/settings/sending`}
            className="mt-2 inline-block text-sm text-primary hover:underline"
          >
            Change sending rules
          </Link>
        </section>

        <section aria-labelledby="erasure-title" className={card}>
          <h2 id="erasure-title" className="font-semibold">
            Erasure requests
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Requests start from a contact’s page (Erase this contact) or from Shopify. Owners and
            admins approve them; approval erases at once. Aim to finish within the due date.
          </p>
          {!seeErasures ? (
            <p className="mt-2 text-sm text-fg-muted">Your role cannot see erasure requests.</p>
          ) : erasures.length === 0 ? (
            <p className="mt-2 text-sm text-fg-muted">No requests yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-border">
              {erasures.map((e) => {
                const open = ['received', 'verifying'].includes(e.status);
                return (
                  <li key={e.id} className="space-y-2 py-3 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p>
                        <span className="font-medium">{e.contact}</span>
                        <span className="text-fg-muted">
                          {' '}
                          · {erasureOriginLabel(e.origin)} · {dateFmt.format(e.requestedAt)}
                          {e.requestedBy ? ` by ${e.requestedBy}` : ''}
                        </span>
                      </p>
                      <p className={e.overdue ? 'font-medium text-danger' : 'text-fg-muted'}>
                        {STATUS[e.status] ?? e.status}
                        {open || e.status === 'approved' || e.status === 'in_progress'
                          ? ` · due ${dateFmt.format(e.dueAt)}${e.overdue ? ' (overdue)' : ''}`
                          : e.completedAt
                            ? ` · ${dateFmt.format(e.completedAt)}`
                            : ''}
                      </p>
                    </div>
                    {e.steps[0]?.note && e.steps[0].step === 'received' ? (
                      <p className="text-fg-muted">Verified: “{e.steps[0].note}”</p>
                    ) : null}
                    {e.rejectionReason ? (
                      <p className="text-fg-muted">Reason: “{e.rejectionReason}”</p>
                    ) : null}
                    {open && canErase && e.origin !== 'shopify_shop_redact' ? (
                      <DecideErasureForm
                        action={decideErasureAction.bind(null, slug, e.id)}
                        label={e.contact}
                      />
                    ) : null}
                    {e.origin === 'shopify_shop_redact' && open ? (
                      <p className="text-fg-muted">
                        Removing a whole store’s data is done by support; they have been told.
                      </p>
                    ) : null}
                    {e.status === 'completed' ? (
                      <Link
                        href={`${W}/settings/compliance/erasure/${e.id}`}
                        className="text-primary hover:underline"
                      >
                        Certificate of erasure
                      </Link>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>
    </>
  );
}
