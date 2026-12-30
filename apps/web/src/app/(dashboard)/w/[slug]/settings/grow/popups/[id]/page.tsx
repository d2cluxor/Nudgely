import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getPopup, listQuizzes, popupReportFor, usableDiscountPools } from '@nudgely/db';
import { savePopupAction, setPopupStatusAction } from '@/app/popup-actions';
import { PopupBuilder } from '@/components/popup-builder';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Pop-up' };
export const dynamic = 'force-dynamic';

const pct = (x: number | null) => (x === null ? '–' : `${(x * 100).toFixed(1)}%`);
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

export default async function PopupPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const popup = await getPopup(appPool(), actor, id);
  if (!popup) notFound();
  const canEdit = ['owner', 'admin', 'marketer'].includes(membership.role);
  const [report, pools, quizzes] = await Promise.all([
    popupReportFor(appPool(), actor, id),
    can(membership.role, 'campaigns.read')
      ? usableDiscountPools(appPool(), actor).catch(() => [])
      : Promise.resolve([]),
    listQuizzes(appPool(), actor).catch(() => []),
  ]);
  return (
    <>
      <TopBar title={popup.name} />
      <main className="max-w-6xl space-y-8 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/grow/popups`}
          className="text-sm text-primary hover:underline"
        >
          ← Pop-ups
        </Link>
        <p className="text-sm text-fg-muted">
          {popup.kindLabel} · {popup.status} · version {popup.version}
        </p>
        <PopupBuilder
          key={popup.version}
          name={popup.name}
          definition={popup.definition}
          quizId={popup.quizId}
          priority={popup.priority}
          brand={membership.name}
          pools={pools}
          quizzes={quizzes
            .filter((q) => q.status !== 'archived')
            .map((q) => ({ id: q.id, name: q.name }))}
          saveAction={savePopupAction.bind(null, slug, id)}
          statusAction={setPopupStatusAction.bind(null, slug, id)}
          status={popup.status}
          canEdit={canEdit}
        />

        {report ? (
          <section aria-labelledby="report" className="space-y-3">
            <h2 id="report" className="text-lg font-semibold">
              Results (last {report.days} days)
            </h2>
            <div className="overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="px-3 py-2">Version</th>
                    <th className="px-3 py-2">Views</th>
                    <th className="px-3 py-2">Sign-ups</th>
                    <th className="px-3 py-2">Conversion</th>
                    <th className="px-3 py-2">Orders</th>
                    <th className="px-3 py-2">Revenue</th>
                    <th className="px-3 py-2">Change vs A</th>
                  </tr>
                </thead>
                <tbody>
                  {report.arms.map((a) => (
                    <tr key={a.arm} className="border-t border-border">
                      <td className="px-3 py-2">{a.arm === 'void' ? 'Shown nothing' : a.arm}</td>
                      <td className="px-3 py-2">{a.views}</td>
                      <td className="px-3 py-2">{a.arm === 'void' ? '–' : a.signups}</td>
                      <td className="px-3 py-2">{a.arm === 'void' ? '–' : pct(a.conversion)}</td>
                      <td className="px-3 py-2">{a.orders}</td>
                      <td className="px-3 py-2">{inr.format(a.revenue)}</td>
                      <td className="px-3 py-2">
                        {a.liftVsA === null
                          ? '–'
                          : `${a.liftVsA > 0 ? '+' : ''}${(a.liftVsA * 100).toFixed(0)}%`}
                      </td>
                    </tr>
                  ))}
                  {!report.arms.length ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-4 text-fg-muted">
                        No views yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-fg-muted">
              Revenue counts orders by people who signed up here, within 30 days of signing up.
              Small numbers swing a lot: wait for a few hundred views per version before picking a
              winner.
            </p>
            {report.prizes.length ? (
              <p className="text-sm">
                Prizes won: {report.prizes.map((p) => `${p.label} ${p.count}`).join(' · ')}
              </p>
            ) : null}
            {Object.keys(report.statuses).length ? (
              <p className="text-sm text-fg-muted">
                Sign-ups:{' '}
                {Object.entries(report.statuses)
                  .map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`)
                  .join(' · ')}
              </p>
            ) : null}
          </section>
        ) : null}
      </main>
    </>
  );
}
