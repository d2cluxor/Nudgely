import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { LIFT_VERDICT_LABELS, LIFT_WINDOWS, can } from '@nudgely/core';
import { getHoldoutSettings, getLiftReport, type LiftReportResult } from '@nudgely/db';
import { saveHoldoutAction, setJourneyBlockRiskAction } from '@/app/engagement-actions';
import { HoldoutForm } from '@/components/engagement-panels';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Lift report' };
export const dynamic = 'force-dynamic';

const inr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2,
  }).format(n);
const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const pct = (p: number, dp = 1) => `${(p * 100).toFixed(dp)}%`;
const signedPct = (p: number | null) =>
  p == null ? '—' : `${p >= 0 ? '+' : ''}${(p * 100).toFixed(1)}%`;

/**
 * G1: what messages really add. Compares people who could get marketing with a held-out group,
 * counting all their Shopify orders in the window (not only attributed ones).
 */
export default async function LiftPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ journey?: string; window?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'analytics.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const W = `/w/${slug}`;
  const windowDays = (LIFT_WINDOWS as readonly number[]).includes(Number(sp.window))
    ? Number(sp.window)
    : 14;
  const settings = await getHoldoutSettings(appPool(), actor);
  const journeyId =
    sp.journey && settings.journeys.some((j) => j.journeyId === sp.journey) ? sp.journey : null;
  const report = await getLiftReport(
    appPool(),
    actor,
    journeyId ? { scope: 'journey', journeyId, windowDays } : { scope: 'account', windowDays },
  );
  const href = (o: { journey?: string | null; window?: number }) => {
    const q = new URLSearchParams({ window: String(o.window ?? windowDays) });
    const j = o.journey === undefined ? journeyId : o.journey;
    if (j) q.set('journey', j);
    return `${W}/analytics/lift?${q.toString()}`;
  };
  const tab = (on: boolean) =>
    `inline-flex min-h-9 items-center rounded-md px-3 text-sm ${on ? 'bg-surface-2 font-medium' : 'text-fg-muted hover:text-fg'}`;
  const canAccount = can(membership.role, 'workspace.settings.edit');
  const canJourney = can(membership.role, 'journeys.publish');

  return (
    <>
      <TopBar title="Lift report" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/analytics`} className="text-sm text-primary hover:underline">
          ← Analytics
        </Link>
        <p className="max-w-3xl text-sm text-fg-muted">
          A holdout keeps a small share of people out of marketing on purpose. Comparing what they
          buy with everyone else shows the sales your messages really add, not just the sales that
          happened to follow a click. Order updates always go to everyone.
        </p>

        <div className="flex flex-wrap items-center gap-4">
          <nav aria-label="Which holdout" className="flex flex-wrap gap-1">
            <Link
              href={href({ journey: null })}
              aria-current={!journeyId ? 'page' : undefined}
              className={tab(!journeyId)}
            >
              Whole account
            </Link>
            {settings.journeys
              .filter((j) => j.holdout)
              .map((j) => (
                <Link
                  key={j.journeyId}
                  href={href({ journey: j.journeyId })}
                  aria-current={journeyId === j.journeyId ? 'page' : undefined}
                  className={tab(journeyId === j.journeyId)}
                >
                  {j.name}
                </Link>
              ))}
          </nav>
          <nav aria-label="Window" className="flex gap-1">
            {LIFT_WINDOWS.map((d) => (
              <Link
                key={d}
                href={href({ window: d })}
                aria-current={d === windowDays ? 'page' : undefined}
                className={tab(d === windowDays)}
              >
                {d} days
              </Link>
            ))}
          </nav>
        </div>

        <Report r={report} />

        <section
          aria-labelledby="holdout-settings"
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="holdout-settings" className="font-semibold">
            Holdout settings
          </h2>
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Whole account (all marketing)</h3>
            <HoldoutForm
              label="Account holdout"
              action={saveHoldoutAction.bind(null, slug, 'account', null)}
              enabled={settings.account?.enabled ?? false}
              percent={settings.account?.percent ?? 0}
              locked={!!settings.account?.startedAt}
              canEdit={canAccount}
            />
          </div>
          <div className="space-y-3">
            <h3 className="text-sm font-medium">Per journey</h3>
            {settings.journeys.length ? (
              <ul className="divide-y divide-border">
                {settings.journeys.map((j) => (
                  <li key={j.journeyId} className="space-y-2 py-3">
                    <p className="text-sm">
                      <Link
                        href={`${W}/journeys/${j.journeyId}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {j.name}
                      </Link>{' '}
                      <span className="text-fg-muted">
                        {j.holdout?.assigned
                          ? `· ${num(j.holdout.assigned)} people assigned, ${num(j.holdout.heldOut)} held out`
                          : ''}
                      </span>
                    </p>
                    <HoldoutForm
                      label={`Holdout for ${j.name}`}
                      action={saveHoldoutAction.bind(null, slug, 'journey', j.journeyId)}
                      enabled={j.holdout?.enabled ?? false}
                      percent={j.holdout?.percent ?? 0}
                      locked={!!j.holdout?.startedAt}
                      canEdit={canJourney}
                    />
                    <form
                      action={setJourneyBlockRiskAction.bind(null, slug, j.journeyId)}
                      className="flex items-center gap-2 text-sm"
                    >
                      <input
                        type="hidden"
                        name="skipBlockRisk"
                        value={j.skipBlockRisk ? '0' : '1'}
                      />
                      <span className="text-fg-muted">
                        {j.skipBlockRisk
                          ? 'Leaves out people likely to block.'
                          : 'Sends to people likely to block.'}
                      </span>
                      {canJourney ? (
                        <button type="submit" className="text-primary hover:underline">
                          {j.skipBlockRisk ? 'Include them' : 'Leave them out'}
                        </button>
                      ) : null}
                    </form>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">No journeys yet.</p>
            )}
          </div>
          <p className="text-xs text-fg-muted">
            Each person&rsquo;s group is fixed the first time they could get marketing. Changing the
            percentage only affects people not yet assigned; turning a holdout off sends to everyone
            again and ends the comparison.
          </p>
        </section>
      </main>
    </>
  );
}

function Report({ r }: { r: LiftReportResult }) {
  const t = r.treatment;
  const h = r.holdout;
  return (
    <section
      aria-labelledby="lift-title"
      className="space-y-4 rounded-lg border border-border bg-surface p-5"
      data-testid="lift-report"
    >
      <h2 id="lift-title" className="font-semibold">
        {r.scope === 'journey' ? `Lift: ${r.journeyName}` : 'Lift: whole account'} · {r.windowDays}
        -day window
      </h2>
      {r.state !== 'ready' ? (
        <div role="status" className="rounded-md bg-surface-2 p-3 text-sm">
          <p className="font-medium">
            {r.state === 'no_holdout' ? 'No holdout yet' : 'Not enough data yet'}
          </p>
          <ul className="mt-1 list-disc pl-5 text-fg-muted">
            {r.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-h3 font-semibold">{LIFT_VERDICT_LABELS[r.verdict!]}</p>
      )}
      {r.state === 'ready' && r.notes.length ? (
        <p role="alert" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
          {r.notes.join(' ')}
        </p>
      ) : null}
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="text-fg-muted">
            <th scope="col" className="font-medium" />
            <th scope="col" className="text-right font-medium">
              Could get messages
            </th>
            <th scope="col" className="text-right font-medium">
              Held out
            </th>
            <th scope="col" className="text-right font-medium">
              Difference
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          <tr>
            <th scope="row" className="font-normal">
              People
            </th>
            <td className="text-right">{num(t.contacts)}</td>
            <td className="text-right">{num(h.contacts)}</td>
            <td />
          </tr>
          <tr>
            <th scope="row" className="font-normal">
              Bought at least once
            </th>
            <td className="text-right">{pct(t.conversionRate)}</td>
            <td className="text-right">{pct(h.conversionRate)}</td>
            <td className="text-right">
              {(r.conversion.diff * 100).toFixed(2)} pts ({signedPct(r.conversion.relative)})
            </td>
          </tr>
          <tr>
            <th scope="row" className="font-normal">
              Revenue per person
            </th>
            <td className="text-right">{inr(t.revenuePerContact)}</td>
            <td className="text-right">{inr(h.revenuePerContact)}</td>
            <td className="text-right">
              {inr(r.revenuePerContact.diff)} ({signedPct(r.revenuePerContact.relative)})
            </td>
          </tr>
        </tbody>
      </table>
      {r.state === 'ready' ? (
        <dl className="grid gap-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-fg-muted">Extra revenue from messages</dt>
            <dd className="mt-1 text-h3 font-semibold tabular-nums">{inr(r.incrementalRevenue)}</dd>
            <dd className="text-xs text-fg-muted">
              95% range {inr(r.incrementalRevenueCi[0])} to {inr(r.incrementalRevenueCi[1])}
            </dd>
          </div>
          <div>
            <dt className="text-fg-muted">Extra buyers</dt>
            <dd className="mt-1 text-h3 font-semibold tabular-nums">
              {num(Math.round(r.incrementalConversions))}
            </dd>
            <dd className="text-xs text-fg-muted">
              Chance this is luck:{' '}
              {r.conversion.pValue < 0.001 ? 'under 0.1%' : pct(r.conversion.pValue)} (buyers),{' '}
              {r.revenuePerContact.pValue < 0.001 ? 'under 0.1%' : pct(r.revenuePerContact.pValue)}{' '}
              (revenue)
            </dd>
          </div>
          <div>
            <dt className="text-fg-muted">Group sizes</dt>
            <dd className="mt-1">
              {pct(r.srm.observedHoldoutShare)} held out (expected {pct(r.srm.expectedHoldoutShare)}
              )
            </dd>
            <dd className="text-xs text-fg-muted">
              {r.srm.mismatch ? 'Not the expected split.' : 'As expected.'}
            </dd>
          </div>
        </dl>
      ) : null}
      <p className="text-xs text-fg-muted">
        Everyone assigned counts, whether or not a message reached them. Revenue is every Shopify
        order in the {r.windowDays} days after a person was assigned (cancelled and test orders left
        out
        {r.revenueCap != null
          ? `; one person counts at most ${inr(r.revenueCap)}, so a single bulk order can’t decide the result`
          : ''}
        ).
        {r.maturing
          ? ` ${num(r.maturing)} more people are still inside their window and will be counted when it ends.`
          : ''}
      </p>
    </section>
  );
}
