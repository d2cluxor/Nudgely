import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { nextTier, PARTNER_ACCESS_INFO, PARTNER_TIER_INFO } from '@nudgely/core';
import { agencyClients, agencyEarnings, myAgency } from '@nudgely/db';
import {
  createClientBrandAction,
  leaveClientBrandAction,
  openClientBrandAction,
} from '@/app/partner-actions';
import { BrandButton, CopyValue, PartnerForm } from '@/components/partner-forms';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Client brands' };

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const STATUS: Record<string, { label: string; cls: string }> = {
  active: { label: 'Paying', cls: 'bg-success-bg text-success' },
  trialing: { label: 'Trial', cls: 'bg-info-bg text-info' },
  past_due: { label: 'Plan ended', cls: 'bg-warning-bg text-warning' },
  suspended: { label: 'Suspended', cls: 'bg-danger-bg text-danger' },
};

export default async function AgencyClientsPage() {
  const user = await requireUser('/agency');
  const pool = appPool();
  const [agency, clients, earnings] = await Promise.all([
    myAgency(pool, user.id),
    agencyClients(pool, user.id),
    agencyEarnings(pool, user.id),
  ]);
  if (!agency) return null; // the layout redirects
  const h = await headers();
  const origin =
    process.env.BETTER_AUTH_URL ?? `${h.get('x-forwarded-proto') ?? 'http'}://${h.get('host')}`;
  const inviteUrl = `${origin}/join/${agency.code}`;
  const paying = clients.filter((c) => c.status === 'active').length;
  const next = nextTier(agency.payingClients);

  return (
    <div className="space-y-8">
      <section aria-label="Summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Client brands" value={String(clients.length)} testId="stat-clients" />
        <Stat label="Paying" value={String(paying)} />
        <Stat
          label="Your share"
          value={`${agency.ratePercent}%`}
          sub={
            agency.rateOverride !== null
              ? 'Custom share agreed with Nudgely'
              : next
                ? `${next.needed} more paying ${next.needed === 1 ? 'brand' : 'brands'} to reach ${PARTNER_TIER_INFO[next.tier].label} (${PARTNER_TIER_INFO[next.tier].ratePercent}%)`
                : 'Top tier'
          }
        />
        <Stat
          label="Waiting to be paid"
          value={inr.format(earnings.pending)}
          sub={`${inr.format(earnings.paid)} paid so far`}
          testId="stat-pending"
        />
      </section>

      <section aria-labelledby="clients-title">
        <h1 id="clients-title" className="text-h2 font-semibold">
          Client brands
        </h1>
        {clients.length === 0 ? (
          <p className="mt-3 rounded-lg border border-dashed border-border-input bg-bg p-6 text-center text-sm text-fg-muted">
            No brands yet. Set one up below, or send a brand your invite link.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-bg">
            <table className="w-full min-w-[720px] text-left text-sm" data-testid="client-table">
              <thead className="border-b border-border text-fg-muted">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Brand
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Plan
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Messages (30 days)
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Your access
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Earned
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {clients.map((c) => {
                  const st = STATUS[c.status] ?? { label: c.status, cls: 'bg-surface-2' };
                  const canOpen =
                    c.access !== 'none' || (c.myRole !== null && c.myRole !== undefined);
                  return (
                    <tr key={c.id} data-testid="client-row">
                      <td className="px-4 py-3">
                        <span className="block font-medium">{c.name}</span>
                        <span className="text-xs text-fg-subtle">
                          {c.members} brand {c.members === 1 ? 'member' : 'members'}
                          {c.linkedAt ? ` · since ${dateFmt.format(new Date(c.linkedAt))}` : ''}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.cls}`}>
                          {st.label}
                        </span>
                        {c.plan ? <span className="ml-2 text-fg-muted">{c.plan}</span> : null}
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        {c.messages30d.toLocaleString('en-IN')}
                      </td>
                      <td className="px-4 py-3">
                        {PARTNER_ACCESS_INFO[c.access].label}
                        {c.myRole ? (
                          <span className="block text-xs text-fg-subtle">
                            You are in as {c.myRole}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 tabular-nums">{inr.format(c.earned)}</td>
                      <td className="px-4 py-3 text-right">
                        <span className="inline-flex items-start gap-1">
                          {canOpen ? (
                            <BrandButton
                              action={openClientBrandAction.bind(null, c.id)}
                              label="Open"
                              testId={`open-${c.slug}`}
                            />
                          ) : (
                            <span className="text-xs text-fg-subtle">Waiting for access</span>
                          )}
                          {c.myRole && c.myRole !== 'owner' ? (
                            <BrandButton
                              action={leaveClientBrandAction.bind(null, c.id)}
                              label="Leave"
                              tone="quiet"
                            />
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section
          aria-labelledby="invite-title"
          className="rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="invite-title" className="text-h4 font-semibold">
            Invite a brand
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Brands that sign up from this link are linked to you. They choose what you can do in
            their account. A brand already on Nudgely can enter your code{' '}
            <span className="font-mono font-medium">{agency.code}</span> in Settings → Agency.
          </p>
          <div className="mt-3">
            <CopyValue value={inviteUrl} label="Invite link" testId="invite-link" />
          </div>
        </section>
        <section
          aria-labelledby="create-title"
          className="rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="create-title" className="text-h4 font-semibold">
            Set up a brand for a client
          </h2>
          <p className="mb-3 mt-1 text-sm text-fg-muted">
            You own it and get full access. Invite the client from its Team page when ready. Your
            agency seats are never counted against the brand&apos;s plan.
          </p>
          <PartnerForm
            action={createClientBrandAction}
            testId="client-brand-form"
            submit="Create brand"
            fields={[
              { name: 'name', label: 'Brand name', required: true, maxLength: 120 },
              {
                name: 'slug',
                label: 'Address (optional)',
                placeholder: 'brand-name',
                maxLength: 63,
                hint: 'Used in links: /w/brand-name',
              },
            ]}
          />
        </section>
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  sub,
  testId,
}: {
  label: string;
  value: string;
  sub?: string;
  testId?: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-bg p-4">
      <p className="text-sm text-fg-muted">{label}</p>
      <p className="mt-1 text-h3 font-semibold tabular-nums" data-testid={testId}>
        {value}
      </p>
      {sub ? <p className="mt-1 text-xs text-fg-subtle">{sub}</p> : null}
    </div>
  );
}
