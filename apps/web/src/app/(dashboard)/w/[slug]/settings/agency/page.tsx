import type { Metadata } from 'next';
import { can, PARTNER_ACCESS, PARTNER_ACCESS_INFO } from '@nudgely/core';
import { brandAgency } from '@nudgely/db';
import { linkAgencyAction, setAgencyAccessAction, unlinkAgencyAction } from '@/app/partner-actions';
import { ActionButton } from '@/components/forms';
import { PartnerForm } from '@/components/partner-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Agency' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const ACCESS_OPTIONS = PARTNER_ACCESS.map((a) => ({
  value: a,
  label: PARTNER_ACCESS_INFO[a].label,
  description: PARTNER_ACCESS_INFO[a].description,
}));

export default async function AgencySettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const allowed = can(membership.role, 'members.manage');
  let agency = null;
  let refused = false;
  if (allowed) {
    try {
      agency = await brandAgency(appPool(), user.id, membership.workspaceId);
    } catch {
      refused = true; // an agency seat with admin rights cannot manage its own access
    }
  }

  return (
    <>
      <TopBar title="Agency" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Working with a marketing agency? Link it here. Its people join your account as agency
          seats, which never count against your plan&apos;s seats, and you choose what they can do.
          You can change that or remove the agency at any time.
        </p>
        {!allowed || refused ? (
          <p
            className="rounded-md border border-border bg-surface p-4 text-sm"
            data-testid="agency-no-access"
          >
            Only the account owner or an admin from your own team can manage the agency.
          </p>
        ) : agency ? (
          <>
            <section
              aria-labelledby="linked-title"
              className="rounded-lg border border-border bg-bg p-5"
              data-testid="agency-linked"
            >
              <h2 id="linked-title" className="text-h4 font-semibold">
                {agency.name}
              </h2>
              <p className="mt-1 text-sm text-fg-muted">
                Code <span className="font-mono">{agency.code}</span> · linked{' '}
                {dateFmt.format(new Date(agency.linkedAt))}
                {agency.contactEmail ? ` · ${agency.contactEmail}` : ''}
                {agency.website ? (
                  <>
                    {' · '}
                    <a
                      href={agency.website}
                      className="text-primary hover:underline"
                      rel="noreferrer noopener"
                      target="_blank"
                    >
                      website
                    </a>
                  </>
                ) : null}
              </p>
              <div className="mt-4">
                <PartnerForm
                  action={setAgencyAccessAction.bind(null, slug)}
                  testId="agency-access-form"
                  submit="Save access"
                  ok="Saved. Agency seats now have this access."
                  fields={[
                    {
                      kind: 'select',
                      name: 'access',
                      label: 'What the agency can do',
                      options: ACCESS_OPTIONS,
                      defaultValue: agency.access,
                      wide: true,
                    },
                  ]}
                />
              </div>
              <div className="mt-5 border-t border-border pt-4">
                <h3 className="text-sm font-semibold">Agency people in your account</h3>
                {agency.seats.length === 0 ? (
                  <p className="mt-1 text-sm text-fg-muted">
                    None yet. They appear here when they open your account from their agency
                    dashboard.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1 text-sm" data-testid="agency-seats">
                    {agency.seats.map((s) => (
                      <li key={s.email} className="flex justify-between">
                        <span>{s.email}</span>
                        <span className="capitalize text-fg-muted">{s.role}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
            <section className="rounded-lg border border-danger/40 bg-bg p-5">
              <h2 className="text-sm font-semibold">Remove the agency</h2>
              <p className="mt-1 text-sm text-fg-muted">
                Its people lose access straight away. Your data, campaigns and journeys stay.
              </p>
              <div className="mt-2">
                <ActionButton
                  action={unlinkAgencyAction.bind(null, slug)}
                  label="Remove agency"
                  tone="danger"
                  confirmText={`Remove ${agency.name}? Its people lose access now.`}
                />
              </div>
            </section>
          </>
        ) : (
          <section
            aria-labelledby="link-title"
            className="rounded-lg border border-border bg-bg p-5"
          >
            <h2 id="link-title" className="text-h4 font-semibold">
              Link an agency
            </h2>
            <p className="mb-3 mt-1 text-sm text-fg-muted">Ask your agency for its partner code.</p>
            <PartnerForm
              action={linkAgencyAction.bind(null, slug)}
              testId="agency-link-form"
              submit="Link agency"
              fields={[
                {
                  name: 'code',
                  label: 'Partner code',
                  required: true,
                  maxLength: 20,
                  placeholder: 'ROSETHORN',
                },
                {
                  kind: 'select',
                  name: 'access',
                  label: 'What the agency can do',
                  options: ACCESS_OPTIONS,
                  defaultValue: 'marketer',
                },
              ]}
            />
          </section>
        )}
      </main>
    </>
  );
}
