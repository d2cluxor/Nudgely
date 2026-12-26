import type { Metadata } from 'next';
import { PARTNER_TIER_INFO } from '@nudgely/core';
import { listPartners, refreshPartnerCommissions } from '@nudgely/db';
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
