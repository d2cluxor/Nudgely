import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import clsx from 'clsx';
import { TICKET_CATEGORY_LABELS, TICKET_STATUS_LABELS, firstReplyTargetLabel } from '@nudgely/core';
import { getMyTicket } from '@nudgely/db';
import { replyTicketAction, resolveTicketAction } from '@/app/support-actions';
import { PlainActionButton, TicketReplyForm } from '@/components/support-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { SlaBadge, StatusBadge, when } from '../../help-ui';

export const metadata: Metadata = { title: 'Support ticket' };
export const dynamic = 'force-dynamic';

export default async function TicketPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ new?: string }>;
}) {
  const { slug, id } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const t = await getMyTicket(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id },
    id,
  );
  if (!t) notFound();

  return (
    <>
      <TopBar title={`Ticket #${t.number}`} />
      <main className="max-w-3xl space-y-5 p-4 lg:p-6">
        <Link href={`/w/${slug}/help`} className="text-sm text-primary underline">
          All tickets
        </Link>
        {sp.new ? (
          <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
            Thanks: we have your ticket. We aim to reply within {firstReplyTargetLabel(t.planCode)}{' '}
            and will email you when we do.
          </p>
        ) : null}
        <header className="space-y-2">
          <h2 className="text-h2 font-semibold">{t.subject}</h2>
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
            <StatusBadge status={t.status} label={TICKET_STATUS_LABELS[t.status]} />
            <SlaBadge sla={t.sla} due={t.firstReplyDueAt} />
            <span>
              {TICKET_CATEGORY_LABELS[t.category]} · opened {when(t.createdAt)}
              {t.createdByEmail ? ` by ${t.createdByEmail}` : ''}
            </span>
          </div>
          <p className="text-xs text-fg-muted">
            First reply target: {firstReplyTargetLabel(t.planCode)} (Mon–Sat, 10:00–19:00 IST).
          </p>
        </header>

        <ol className="space-y-3" data-testid="ticket-thread">
          {t.messages.map((msg) => (
            <li
              key={msg.id}
              className={clsx(
                'rounded-lg border p-4',
                msg.authorType === 'staff'
                  ? 'border-primary/30 bg-primary/5'
                  : 'border-border bg-surface',
              )}
            >
              <p className="mb-1 text-sm font-medium">
                {msg.author ?? 'Someone'}{' '}
                <span className="font-normal text-fg-muted">· {when(msg.createdAt)}</span>
              </p>
              <p className="whitespace-pre-wrap text-sm">{msg.body}</p>
              {msg.attachment ? (
                <a
                  href={`/w/${slug}/help/attachments/${msg.attachment.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-2 inline-block text-sm text-primary underline"
                >
                  Screenshot: {msg.attachment.filename}
                </a>
              ) : null}
            </li>
          ))}
        </ol>

        <section className="rounded-lg border border-border bg-surface p-5">
          <TicketReplyForm
            action={replyTicketAction.bind(null, slug, t.id)}
            label={t.status === 'resolved' ? 'Reopen with this reply' : 'Send reply'}
          />
        </section>
        {t.status !== 'resolved' ? (
          <PlainActionButton
            action={resolveTicketAction.bind(null, slug, t.id)}
            label="My problem is solved: close the ticket"
          />
        ) : null}
      </main>
    </>
  );
}
