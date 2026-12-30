import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getAlertSettings, openHealthAlertCount } from '@nudgely/db';
import { saveAlertSettingsAction } from '@/app/health-alert-actions';
import { AlertSettingsForm } from '@/components/health-alert-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Alerts and safety brake' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

// F3: tell owners and admins when messages stop or fail, and pause risky campaigns.
export default async function AlertSettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [s, open] = await Promise.all([
    getAlertSettings(appPool(), actor),
    openHealthAlertCount(appPool(), actor),
  ]);
  return (
    <>
      <TopBar title="Alerts and safety brake" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section
          aria-labelledby="open-title"
          className={`rounded-lg border p-5 ${open.open ? 'border-warning bg-warning-bg' : 'border-border bg-surface'}`}
        >
          <h2 id="open-title" className="font-semibold">
            {open.open
              ? `${open.open} open ${open.open === 1 ? 'alert' : 'alerts'}${open.danger ? ` (${open.danger} serious)` : ''}`
              : 'No open alerts'}
          </h2>
          <p className="mt-1 text-sm">
            We check sending, failures, connections, WhatsApp quality, templates in use and updates
            from Meta every few minutes
            {s.lastCheckedAt ? ` (last check ${timeFmt.format(s.lastCheckedAt)})` : ''}.{' '}
            <Link
              href={`/w/${slug}/settings/alerts/history`}
              className="text-primary hover:underline"
            >
              See alert history
            </Link>
          </p>
        </section>
        <section
          aria-labelledby="alert-settings-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="alert-settings-title" className="mb-1 font-semibold">
            Alert settings
          </h2>
          <p className="mb-5 text-sm text-fg-muted">
            {s.updatedAt
              ? `Changed ${timeFmt.format(s.updatedAt)}${s.updatedBy ? ` by ${s.updatedBy}` : ''}. Every change is in the audit log.`
              : 'Using the recommended settings.'}
          </p>
          <AlertSettingsForm
            action={saveAlertSettingsAction.bind(null, slug)}
            current={s.settings}
            templates={s.templates}
            hasNumber={s.hasNumber}
            canEdit={can(membership.role, 'workspace.settings.edit')}
          />
        </section>
      </main>
    </>
  );
}
