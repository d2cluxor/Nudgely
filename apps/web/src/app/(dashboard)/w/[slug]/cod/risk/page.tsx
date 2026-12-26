import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { COD_RISK_BAND_INFO, COD_RISK_POINTS, can } from '@nudgely/core';
import { codRiskReport, type RiskOutcomeRow } from '@nudgely/db';
import { ADDRESS_LABEL, RISK_BANDS, RISK_DOT, type AddressQuality } from '@/components/cod-risk';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'COD risk' };

const PERIODS = [30, 90, 180] as const;
const QUALITIES: readonly AddressQuality[] = ['good', 'check', 'poor'];
const QUALITY_HINT: Record<AddressQuality, string> = {
  good: 'No problems found.',
  check: 'Small problems, like no house number. The courier can usually still deliver.',
  poor: 'Big problems, like no pincode or dummy text. The courier may not find the place.',
};

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const num = (n: number) => n.toLocaleString('en-IN');
const rate = (r: number | null) => (r == null ? '—' : `${Math.round(r * 100)}%`);
const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');

type PointKey = keyof typeof COD_RISK_POINTS;
const P = COD_RISK_POINTS;
/** One row per signal; every key of COD_RISK_POINTS must be listed (null = shown in another row). */
const POINT_ROWS: Record<PointKey, { label: string; points: string } | null> = {
  base: { label: 'Every COD order starts at', points: String(P.base) },
  addressPoor: {
    label: 'Address has a big problem (for example no pincode, or dummy text)',
    points: signed(P.addressPoor),
  },
  addressCheck: {
    label: 'Address needs a check (for example no house or flat number)',
    points: signed(P.addressCheck),
  },
  firstRto: {
    label: 'The customer returned an earlier COD order (2 or more returns)',
    points: `${signed(P.firstRto)} (${signed(P.firstRto + P.moreRto)})`,
  },
  moreRto: null,
  cancelledEach: {
    label: 'Each earlier COD order the customer cancelled',
    points: `${signed(P.cancelledEach)} each, up to ${signed(P.cancelledMax)}`,
  },
  cancelledMax: null,
  delivered: { label: 'The customer received an earlier order', points: signed(P.delivered) },
  prepaid: { label: 'The customer paid online for an earlier order', points: signed(P.prepaid) },
  firstOrder: { label: 'First order in your store', points: signed(P.firstOrder) },
  samePhone: {
    label: 'More orders from the same phone in the last 24 hours',
    points: signed(P.samePhone),
  },
  highValue: {
    label: 'Order is much larger than your usual COD order: 2.5 times or more (4 times or more)',
    points: `${signed(P.highValue)} (${signed(P.veryHighValue)})`,
  },
  veryHighValue: null,
  riskyPincode: {
    label: 'Parcels to this pincode often come back (at least 8 known outcomes)',
    points: signed(P.riskyPincode),
  },
  safePincode: {
    label: 'Every earlier COD order to this pincode was delivered',
    points: signed(P.safePincode),
  },
  lateNight: { label: 'Placed late at night (12 AM to 5 AM)', points: signed(P.lateNight) },
  noPhone: { label: 'No phone number', points: signed(P.noPhone) },
  noEmail: { label: 'No email address', points: signed(P.noEmail) },
};

export default async function CodRiskPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ days?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'cod.read'))
    return (
      <>
        <TopBar title="COD risk" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see COD orders.</p>
        </main>
      </>
    );
  const asked = Number(sp.days);
  const days = (PERIODS as readonly number[]).includes(asked) ? asked : 90;
  const report = await codRiskReport(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    days,
  );
  const { settings } = report;
  const canJourneys = can(membership.role, 'playbooks.install');
  const canSettings = can(membership.role, 'workspace.settings.read');
  const bandKnown = RISK_BANDS.reduce((a, b) => a + report.byBand[b].known, 0);
  const addressKnown = QUALITIES.reduce((a, q) => a + report.byAddress[q].known, 0);
  const pointRows = Object.values(POINT_ROWS).filter((r) => r !== null);

  return (
    <>
      <TopBar title="COD risk" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/cod`}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-4" />
          COD orders
        </Link>

        <section aria-labelledby="intro-title" className="space-y-2">
          <h2 id="intro-title" className="text-h3 font-semibold">
            RTO risk and address check
          </h2>
          <p className="text-sm text-fg-muted">
            Every new COD order gets a <strong className="text-fg">risk score from 0 to 100</strong>{' '}
            built from your own store&apos;s orders: the customer&apos;s earlier returns,
            cancellations and deliveries, problems in the address, repeat orders from the same
            phone, unusually large orders, and pincodes where your parcels often come back. Every
            point has a reason you can read on the{' '}
            <Link href={`/w/${slug}/cod`} className="text-primary hover:underline">
              COD orders
            </Link>{' '}
            page.
          </p>
          <p className="text-sm text-fg-muted">
            It is a simple, rule-based guide, not a guarantee: a low-risk order can still come back.
            It gets better as outcomes come in. We learn an order&apos;s outcome from Shiprocket and
            Shopify delivery updates, and from your RTO tags on returned orders.
          </p>
          {!settings.enabled ? (
            <p role="status" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
              Scoring new COD orders is turned off. The address check still runs.
              {canSettings ? (
                <>
                  {' '}
                  <Link
                    href={`/w/${slug}/settings/store#cod-risk`}
                    className="font-medium underline"
                  >
                    Turn it on in settings
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
        </section>

        <nav aria-label="Period" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-fg-muted">COD orders from the last</span>
          {PERIODS.map((d) => (
            <Link
              key={d}
              href={`/w/${slug}/cod/risk?days=${d}`}
              aria-current={d === days ? 'page' : undefined}
              className={`inline-flex min-h-9 items-center rounded-full px-3 ${d === days ? 'bg-primary text-primary-fg' : 'border border-border hover:bg-surface-2'}`}
            >
              {d} days
            </Link>
          ))}
        </nav>

        <dl className="grid gap-3 sm:grid-cols-3">
          <Tile label="COD orders" value={num(report.overall.orders)} />
          <Tile
            label="Outcome known"
            value={num(report.overall.known)}
            hint="Delivered or returned"
          />
          <Tile
            label="Returned (RTO) rate"
            value={rate(report.overall.rtoRate)}
            hint={`${num(report.overall.rto)} returned · ${num(report.scored)} orders scored`}
          />
        </dl>

        <OutcomeTable
          testId="cod-risk-bands"
          title="Does the score match what happened?"
          hint="If the score works, high-risk orders should come back much more often than low-risk ones."
          firstColumn="Risk"
          empty={
            report.scored === 0
              ? 'No COD orders have been scored in this period yet. New COD orders get a score as they come in.'
              : 'No outcomes known yet for scored orders. Outcomes come in as parcels are delivered or returned, usually within 1 to 2 weeks.'
          }
          showEmpty={bandKnown === 0}
          rows={RISK_BANDS.map((b) => ({
            row: report.byBand[b],
            label: (
              <span className="flex items-center gap-2 font-medium">
                <span aria-hidden className={`size-2.5 rounded-full ${RISK_DOT[b]}`} />
                {COD_RISK_BAND_INFO[b].label}
              </span>
            ),
            hint: COD_RISK_BAND_INFO[b].action,
          }))}
        />

        <OutcomeTable
          testId="cod-risk-address"
          title="Address quality"
          hint="Every COD order gets an address check when it syncs, so this includes older orders."
          firstColumn="Address"
          empty="No outcomes known yet for COD orders in this period."
          showEmpty={addressKnown === 0}
          rows={QUALITIES.map((q) => ({
            row: report.byAddress[q],
            label: <span className="font-medium">{ADDRESS_LABEL[q]}</span>,
            hint: QUALITY_HINT[q],
          }))}
        />

        <OutcomeTable
          testId="cod-risk-pincodes"
          title="Pincodes where parcels come back most"
          hint="Pincodes with at least 5 COD orders whose outcome is known."
          firstColumn="Pincode"
          empty="No pincode has 5 known outcomes yet in this period."
          showEmpty={report.pincodes.length === 0}
          rows={report.pincodes.map((p) => ({
            row: p,
            label: <span className="font-medium tabular-nums">{p.key}</span>,
          }))}
        />

        <section aria-labelledby="issues-title" data-testid="cod-risk-issues" className="space-y-2">
          <div>
            <h2 id="issues-title" className="text-h3 font-semibold">
              Most common address problems
            </h2>
            <p className="text-sm text-fg-muted">
              Asking the customer for a complete address before you ship fixes most of these.
            </p>
          </div>
          {report.issues.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
              No address problems found in this period.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-fg-muted">
                  <tr className="border-b border-border">
                    <th scope="col" className="px-3 py-2 font-medium">
                      Problem
                    </th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      COD orders
                    </th>
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      Share of COD orders
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {report.issues.map((i) => (
                    <tr key={i.issue}>
                      <td className="px-3 py-2">{i.label}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{num(i.orders)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {report.overall.orders > 0
                          ? `${Math.round((i.orders / report.overall.orders) * 100)}%`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section
          aria-labelledby="how-title"
          data-testid="cod-risk-how"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="how-title" className="font-semibold">
            How the score works
          </h2>
          <p className="text-xs text-fg-muted">
            We add up the points below. The total is kept between 0 and 100. History means this
            customer&apos;s and this pincode&apos;s orders in your store over the last 12 months.
          </p>
          <table className="mt-3 w-full text-sm">
            <thead className="text-left text-xs text-fg-muted">
              <tr className="border-b border-border">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Signal
                </th>
                <th scope="col" className="py-2 text-right font-medium">
                  Points
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {pointRows.map((r) => (
                <tr key={r.label}>
                  <td className="py-2 pr-3">{r.label}</td>
                  <td className="py-2 text-right whitespace-nowrap tabular-nums">{r.points}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3 className="mt-4 text-sm font-semibold">Risk levels</h3>
          <ul className="mt-1 space-y-1 text-sm">
            <li>
              <strong>{COD_RISK_BAND_INFO.low.label}</strong>: below {settings.mediumAt}.{' '}
              {COD_RISK_BAND_INFO.low.action}
            </li>
            <li>
              <strong>{COD_RISK_BAND_INFO.medium.label}</strong>: {settings.mediumAt} to{' '}
              {settings.highAt - 1}. {COD_RISK_BAND_INFO.medium.action}
            </li>
            <li>
              <strong>{COD_RISK_BAND_INFO.high.label}</strong>: {settings.highAt} or more.{' '}
              {COD_RISK_BAND_INFO.high.action}
            </li>
          </ul>
          {canSettings ? (
            <p className="mt-3 text-xs text-fg-muted">
              Change the levels and your RTO tags in{' '}
              <Link
                href={`/w/${slug}/settings/store#cod-risk`}
                className="text-primary hover:underline"
              >
                Settings → Store → COD risk
              </Link>
              .
            </p>
          ) : null}
        </section>

        <section
          aria-labelledby="journeys-title"
          data-testid="cod-risk-journeys"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="journeys-title" className="font-semibold">
            Ready-made journeys
          </h2>
          <p className="text-xs text-fg-muted">
            Act on the score and the address check automatically on WhatsApp.
          </p>
          <ul className="mt-3 grid gap-3 sm:grid-cols-2">
            <JourneyLink
              slug={slug}
              playbook="cod_address_check"
              title="Ask for a complete address"
              body="When the address check finds a problem, asks the customer for the missing details before you ship."
              enabled={canJourneys}
            />
            <JourneyLink
              slug={slug}
              playbook="cod_high_risk_prepaid"
              title="Offer high-risk COD orders a way to pay online"
              body="Sends high-risk COD orders a payment link, so the parcel ships already paid."
              enabled={canJourneys}
            />
          </ul>
        </section>
      </main>
    </>
  );
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex flex-col rounded-lg border border-border bg-surface p-4">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-2 text-h3 font-semibold tabular-nums">{value}</dd>
      {hint ? <dd className="text-xs text-fg-muted">{hint}</dd> : null}
    </div>
  );
}

function OutcomeTable({
  testId,
  title,
  hint,
  firstColumn,
  empty,
  showEmpty,
  rows,
}: {
  testId: string;
  title: string;
  hint: string;
  firstColumn: string;
  empty: string;
  showEmpty: boolean;
  rows: Array<{ row: RiskOutcomeRow; label: ReactNode; hint?: string }>;
}) {
  const id = `${testId}-title`;
  return (
    <section aria-labelledby={id} data-testid={testId} className="space-y-2">
      <div>
        <h2 id={id} className="text-h3 font-semibold">
          {title}
        </h2>
        <p className="text-sm text-fg-muted">{hint}</p>
      </div>
      {showEmpty ? (
        <p className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
          {empty}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-fg-muted">
              <tr className="border-b border-border">
                <th scope="col" className="px-3 py-2 font-medium">
                  {firstColumn}
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  COD orders
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Outcome known
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Returned (RTO)
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  RTO rate
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  COD value
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map(({ row, label, hint: rowHint }) => (
                <tr key={row.key} className="align-top">
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    {label}
                    {rowHint ? (
                      <span className="block text-xs text-fg-muted">{rowHint}</span>
                    ) : null}
                  </th>
                  <td className="px-3 py-2 text-right tabular-nums">{num(row.orders)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{num(row.known)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{num(row.rto)}</td>
                  <td className="px-3 py-2 text-right font-medium tabular-nums">
                    {rate(row.rtoRate)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{inr.format(row.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function JourneyLink({
  slug,
  playbook,
  title,
  body,
  enabled,
}: {
  slug: string;
  playbook: string;
  title: string;
  body: string;
  enabled: boolean;
}) {
  return (
    <li className="rounded-md border border-border p-3">
      {enabled ? (
        <Link
          href={`/w/${slug}/journeys/new?playbook=${playbook}`}
          className="font-medium text-primary hover:underline"
        >
          {title}
        </Link>
      ) : (
        <span className="font-medium">{title}</span>
      )}
      <p className="text-xs text-fg-muted">{body}</p>
    </li>
  );
}
