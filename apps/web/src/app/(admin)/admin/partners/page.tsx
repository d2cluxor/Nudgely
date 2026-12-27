import type { Metadata } from 'next';
import { PARTNER_TIER_INFO } from '@nudgely/core';
import { listPartnerMarkups, listPartners, refreshPartnerCommissions } from '@nudgely/db';
import { markMarkupPaidAction } from '@/app/agency-markup-actions';
import { markPartnerPaidAction, setPartnerAction } from '@/app/partner-actions';
import { Card, PageHead, fmtDate } from '@/components/admin-ui';
import { PartnerForm } from '@/components/partner-forms';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Agencies' };

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

export default async function PartnersPage() {
  const { user, staff } = await requireStaff();
  // Brings commission up to date before showing it (the worker also runs this nightly).
  await refreshPartnerCommissions(appPool());
  const partners = await listPartners(appPool(), user.id);
  const markups = new Map(
    (await listPartnerMarkups(appPool(), user.id)).map((m) => [m.partnerId, m]),
  );
  const owner = can.manageStaff(staff.level);
  const pending = partners.reduce((s, p) => s + p.pending, 0);
  return (
    <>
      <PageHead
        title="Agencies"
        subtitle="Partner agencies, their client brands and the commission Nudgely owes them."
      >
        <p className="text-sm text-fg-muted" data-testid="partners-pending-total">
          To pay: <span className="font-semibold text-fg">{inr.format(pending)}</span>
        </p>
      </PageHead>
      <div className="space-y-4 p-4 lg:p-8">
        {partners.length === 0 ? (
          <Card>
            <p className="text-sm text-fg-muted">
              No agencies yet. Agencies sign up at /new-agency from their workspaces page.
            </p>
          </Card>
        ) : null}
        {partners.map((p) => (
          <Card key={p.id} className="space-y-4">
            <div
              className="flex flex-wrap items-start justify-between gap-3"
              data-testid="partner-row"
            >
              <div>
                <h2 className="text-h4 font-semibold">
                  {p.name}
                  {p.status !== 'active' ? (
                    <span className="ml-2 rounded-full bg-danger-bg px-2 py-0.5 text-xs text-danger">
                      {p.status}
                    </span>
                  ) : null}
                </h2>
                <p className="text-sm text-fg-muted">
                  <span className="font-mono">{p.code}</span> · {PARTNER_TIER_INFO[p.tier].label} ·{' '}
                  {p.ratePercent}% share{p.rateOverride !== null ? ' (custom)' : ''} · since{' '}
                  {fmtDate(p.createdAt)}
                  {p.contactEmail ? ` · ${p.contactEmail}` : ''}
                </p>
              </div>
              <dl className="grid grid-cols-4 gap-4 text-sm">
                {[
                  ['People', String(p.members)],
                  ['Brands', String(p.clients)],
                  ['Paying', String(p.paying)],
                  ['To pay', inr.format(p.pending)],
                ].map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-fg-muted">{k}</dt>
                    <dd className="font-semibold tabular-nums">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <MarkupBlock m={markups.get(p.id)} owner={owner} code={p.code} />
            {owner ? (
              <div className="grid gap-4 border-t border-border pt-4 lg:grid-cols-2">
                <div>
                  <h3 className="mb-2 text-sm font-semibold">Record a payout</h3>
                  <p className="mb-2 text-xs text-fg-subtle">
                    After paying {inr.format(p.pending)} by bank transfer, mark it paid with the
                    reference. Paid so far: {inr.format(p.paid)}.
                  </p>
                  <PartnerForm
                    action={markPartnerPaidAction.bind(null, p.id)}
                    testId={`payout-${p.code}`}
                    submit="Mark all waiting as paid"
                    ok="Marked as paid."
                    fields={[
                      {
                        name: 'reference',
                        label: 'Payment reference (UTR)',
                        required: true,
                        maxLength: 120,
                        wide: true,
                      },
                    ]}
                  />
                </div>
                <details>
                  <summary className="mb-2 cursor-pointer text-sm font-semibold text-primary">
                    Change share or status
                  </summary>
                  <PartnerForm
                    action={setPartnerAction.bind(null, p.id)}
                    testId={`partner-set-${p.code}`}
                    submit="Save"
                    ok="Saved."
                    fields={[
                      {
                        kind: 'number',
                        name: 'rate',
                        label: 'Custom share % (empty = tier share)',
                        defaultValue: p.rateOverride === null ? '' : String(p.rateOverride),
                        step: '0.5',
                      },
                      {
                        kind: 'select',
                        name: 'status',
                        label: 'Status',
                        defaultValue: p.status === 'suspended' ? 'suspended' : 'active',
                        options: [
                          { value: 'active', label: 'Active' },
                          { value: 'suspended', label: 'Paused (no new commission, no access)' },
                        ],
                      },
                      {
                        name: 'reason',
                        label: 'Reason (logged)',
                        required: true,
                        maxLength: 300,
                        wide: true,
                      },
                    ]}
                  />
                </details>
              </div>
            ) : null}
          </Card>
        ))}
      </div>
    </>
  );
}

const pct = (t: { planPercent: number; messagePercent: number; monthlyFeeInr: number }) =>
  `${t.planPercent}% plans · ${t.messagePercent}% messages · ${inr.format(t.monthlyFeeInr)}/month`;

/** E6: the agency's markup on Nudgely's prices, and the markup Nudgely collected and owes it. */
function MarkupBlock({
  m,
  owner,
  code,
}: {
  m: Awaited<ReturnType<typeof listPartnerMarkups>>[number] | undefined;
  owner: boolean;
  code: string;
}) {
  if (!m) return null;
  return (
    <div className="space-y-3 border-t border-border pt-4" data-testid={`markup-${code}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Markup on Nudgely prices</h3>
        <p className="text-sm text-fg-muted">
          Markup to pay: <span className="font-semibold text-fg">{inr.format(m.pending)}</span> ·
          paid {inr.format(m.paid)}
        </p>
      </div>
      <p className="text-sm text-fg-muted">
        Default: {pct(m.defaults)}
        {m.overrides.length
          ? ` · own prices for ${m.overrides.map((o) => `${o.brand} (${pct(o)})`).join(', ')}`
          : ''}
      </p>
      {m.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="border-b border-border text-fg-muted">
              <tr>
                {[
                  'Brand',
                  'Invoice / period',
                  'Nudgely price',
                  'Markup',
                  'Brand paid',
                  'Status',
                ].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {m.rows.map((r, i) => (
                <tr key={`${r.invoice ?? r.periodStart}-${i}`}>
                  <td className="px-3 py-2">{r.brand}</td>
                  <td className="px-3 py-2">
                    {r.invoice ?? `Shopify, from ${fmtDate(r.periodStart)}`}
                    <span className="block text-xs text-fg-subtle">{fmtDate(r.earnedAt)}</span>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{inr.format(r.base)}</td>
                  <td className="px-3 py-2 tabular-nums">{inr.format(r.amount)}</td>
                  <td className="px-3 py-2 tabular-nums">{inr.format(r.total)}</td>
                  <td className="px-3 py-2">
                    {r.status === 'paid'
                      ? `Paid${r.reference ? ` · ${r.reference}` : ''}`
                      : 'Waiting'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {owner && m.pending > 0 ? (
        <PartnerForm
          action={markMarkupPaidAction.bind(null, m.partnerId)}
          testId={`markup-payout-${code}`}
          submit="Mark markup as paid"
          ok="Marked as paid."
          fields={[
            {
              name: 'reference',
              label: 'Payment reference (UTR)',
              required: true,
              maxLength: 120,
              wide: true,
            },
          ]}
        />
      ) : null}
    </div>
  );
}
