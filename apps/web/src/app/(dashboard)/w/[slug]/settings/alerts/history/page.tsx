import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { HEALTH_KIND_LABELS, can } from '@nudgely/core';
import { listHealthAlerts } from '@nudgely/db';
import { acknowledgeAlertAction } from '@/app/health-alert-actions';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Alert history' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

export default async function AlertHistoryPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const alerts = await listHealthAlerts(appPool(), actor, { limit: 200 });
  const canAck = can(membership.role, 'workspace.settings.edit');
  return (
    <>
      <TopBar title="Alert history" />
      <main className="max-w-4xl space-y-4 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings/alerts`} className="text-sm text-primary hover:underline">
          ← Alerts and safety brake
        </Link>
        {alerts.length ? (
          <ul className="space-y-3" data-testid="alert-history">
            {alerts.map((a) => {
              const open = a.status === 'open';
              return (
                <li
                  key={a.id}
                  className={`rounded-lg border bg-surface p-4 ${open ? (a.severity === 'danger' ? 'border-danger' : 'border-warning') : 'border-border'}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${open ? (a.severity === 'danger' ? 'bg-danger-bg text-danger' : 'bg-warning-bg text-warning') : 'bg-success-bg text-success'}`}
                    >
                      {open ? (a.severity === 'danger' ? 'Open · serious' : 'Open') : 'Resolved'}
                    </span>
                    <span className="text-sm text-fg-muted">{HEALTH_KIND_LABELS[a.kind]}</span>
                  </div>
                  <h2 className="mt-2 font-semibold">
                    <Link href={`/w/${slug}${a.copy.href}`} className="hover:underline">
                      {healthTitle(a.copy.title)}
                    </Link>
                  </h2>
                  {open ? <p className="mt-1 text-sm">{a.copy.body}</p> : null}
                  <p className="mt-2 text-xs text-fg-muted">
                    Opened {timeFmt.format(a.openedAt)}
                    {a.resolvedAt
                      ? ` · resolved ${timeFmt.format(a.resolvedAt)}`
                      : ` · last seen ${timeFmt.format(a.lastSeenAt)}`}
                    {a.reminders
                      ? ` · ${a.reminders} ${a.reminders === 1 ? 'reminder' : 'reminders'}`
                      : ''}
                    {` · notices: ${a.notices.sent} sent`}
                    {a.notices.skipped ? `, ${a.notices.skipped} skipped` : ''}
                    {a.notices.failed ? `, ${a.notices.failed} failed` : ''}
                    {a.notices.pending ? `, ${a.notices.pending} waiting` : ''}
                    {a.acknowledgedAt
                      ? ` · ${a.acknowledgedBy ?? 'Someone'} is on it (no more reminders)`
                      : ''}
                  </p>
                  {open && canAck && !a.acknowledgedAt ? (
                    <div className="mt-2">
                      <ActionButton
                        action={acknowledgeAlertAction.bind(null, slug, a.id)}
                        label={
                          a.kind === 'limit_reduced'
                            ? 'Accept the new limit'
                            : 'I’m on it (stop reminders)'
                        }
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="rounded-lg border border-border bg-surface p-5 text-sm text-fg-muted">
            No alerts yet. When sending stops or fails, a connection breaks, or WhatsApp quality
            drops, it shows here.
          </p>
        )}
      </main>
    </>
  );
}

// History shows what happened, not "Still happening".
const healthTitle = (t: string) => t.replace(/^Still happening: /, '');
