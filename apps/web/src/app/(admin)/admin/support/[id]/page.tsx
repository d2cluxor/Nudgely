import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import clsx from 'clsx';
import {
  TICKET_CATEGORY_LABELS,
  TICKET_STATUSES,
  TICKET_STATUS_STAFF_LABELS,
  firstReplyTargetLabel,
} from '@nudgely/core';
import { supportStaffOptions, supportTicket } from '@nudgely/db';
import { assignTicketAction, staffReplyAction, ticketStatusAction } from '@/app/support-actions';
import { BrandStatus, Card, PageHead, fmtTime } from '@/components/admin-ui';
import { SelectForm, StaffReplyForm } from '@/components/support-forms';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Ticket' };
export const dynamic = 'force-dynamic';

export default async function ConsoleTicketPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await requireStaff(['owner', 'developer', 'support']);
  const [t, people] = await Promise.all([
    supportTicket(appPool(), user.id, id),
    supportStaffOptions(appPool(), user.id),
  ]);
  if (!t) notFound();

  return (
    <>
      <PageHead
        title={`#${t.number} ${t.subject}`}
        subtitle={`${TICKET_CATEGORY_LABELS[t.category]} · opened ${fmtTime(t.createdAt)}${t.createdByEmail ? ` by ${t.createdByEmail}` : ''}`}
      >
        <Link href="/admin/support" className="text-sm font-medium text-primary hover:underline">
          All tickets
        </Link>
      </PageHead>
      <div className="grid gap-6 p-4 lg:grid-cols-[1fr_20rem] lg:p-8">
        <div className="space-y-4">
          {t.overdue ? (
            <p
              role="alert"
              className="rounded-md border border-danger bg-danger-bg p-3 text-sm text-danger"
            >
              First reply is overdue: it was due {fmtTime(t.firstReplyDueAt)} IST.
            </p>
          ) : null}
          <ol className="space-y-3" data-testid="console-thread">
            {t.messages.map((m) => (
              <li
                key={m.id}
                className={clsx(
                  'rounded-lg border p-4',
                  m.internal
                    ? 'border-warning bg-warning-bg'
                    : m.authorType === 'staff'
                      ? 'border-primary/30 bg-primary/5'
                      : 'border-border bg-surface',
                )}
              >
                <p className="mb-1 text-sm font-medium">
                  {m.internal ? 'Internal note · ' : ''}
                  {m.author ?? (m.authorType === 'staff' ? 'Nudgely' : 'Brand')}{' '}
                  <span className="font-normal text-fg-muted">· {fmtTime(m.createdAt)}</span>
                </p>
                <p className="whitespace-pre-wrap text-sm">{m.body}</p>
                {m.attachment ? (
                  <a
                    href={`/admin/support/attachments/${m.attachment.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-2 inline-block text-sm text-primary underline"
                  >
                    Screenshot: {m.attachment.filename}
                  </a>
                ) : null}
              </li>
            ))}
          </ol>
          <Card>
            <StaffReplyForm action={staffReplyAction.bind(null, t.id)} />
          </Card>
        </div>

        <aside className="space-y-4">
          <Card title="Brand">
            {t.brand ? (
              <div className="space-y-1 text-sm">
                <Link
                  href={`/admin/brands/${t.brand.id}`}
                  className="font-medium text-primary hover:underline"
                >
                  {t.brand.name}
                </Link>
                <p className="flex items-center gap-2">
                  <BrandStatus status={t.brand.status} /> {t.brand.plan}
                </p>
              </div>
            ) : (
              <p className="text-sm text-fg-muted">Unknown brand.</p>
            )}
          </Card>
          <Card title="First reply">
            <p className="text-sm">
              Target {firstReplyTargetLabel(t.planCode)}: due {fmtTime(t.firstReplyDueAt)} IST.
            </p>
            <p className={clsx('mt-1 text-sm', t.overdue && 'font-semibold text-danger')}>
              {t.firstRepliedAt
                ? `Replied ${fmtTime(t.firstRepliedAt)}: ${new Date(t.firstRepliedAt) <= new Date(t.firstReplyDueAt) ? 'met' : 'missed'}.`
                : t.overdue
                  ? 'Not replied yet: overdue.'
                  : 'Not replied yet.'}
            </p>
          </Card>
          <Card>
            <SelectForm
              action={ticketStatusAction.bind(null, t.id)}
              name="status"
              label="Status"
              value={t.status}
              button="Change status"
              options={TICKET_STATUSES.map((s) => ({
                value: s,
                label: TICKET_STATUS_STAFF_LABELS[s],
              }))}
            />
          </Card>
          <Card>
            <SelectForm
              action={assignTicketAction.bind(null, t.id)}
              name="staff"
              label="Assigned to"
              value={t.assignedTo ?? ''}
              button="Assign"
              options={[
                { value: '', label: 'Nobody' },
                ...people.staff.map((s) => ({
                  value: s.id,
                  label: s.id === people.me ? `${s.email} (me)` : s.email,
                })),
              ]}
            />
          </Card>
          {t.otherTickets.length ? (
            <Card title="Other tickets from this brand">
              <ul className="space-y-1 text-sm">
                {t.otherTickets.map((o) => (
                  <li key={o.id}>
                    <Link href={`/admin/support/${o.id}`} className="hover:underline">
                      #{o.number} {o.subject}
                    </Link>{' '}
                    <span className="text-fg-muted">· {TICKET_STATUS_STAFF_LABELS[o.status]}</span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </aside>
      </div>
    </>
  );
}
