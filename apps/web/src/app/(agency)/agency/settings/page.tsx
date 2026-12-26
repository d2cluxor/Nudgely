import type { Metadata } from 'next';
import { myAgency } from '@nudgely/db';
import {
  addAgencyMemberAction,
  removeAgencyMemberAction,
  updateAgencyAction,
} from '@/app/partner-actions';
import { ActionButton } from '@/components/forms';
import { PartnerForm } from '@/components/partner-forms';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Team & settings' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export default async function AgencySettingsPage() {
  const user = await requireUser('/agency/settings');
  const agency = await myAgency(appPool(), user.id);
  if (!agency) return null;
  const owner = agency.role === 'owner';
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section aria-labelledby="team-title" className="rounded-lg border border-border bg-bg p-5">
        <h1 id="team-title" className="text-h3 font-semibold">
          Agency team <span className="text-fg-muted">({agency.members.length})</span>
        </h1>
        <p className="mt-1 text-sm text-fg-muted">
          Everyone here can open your client brands with the access each brand gives you. Removing
          someone also takes them out of every client brand.
        </p>
        <ul className="mt-4 divide-y divide-border" data-testid="agency-members">
          {agency.members.map((m) => (
            <li key={m.userId} className="flex items-center justify-between gap-3 py-2.5">
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{m.name ?? m.email}</span>
                <span className="block truncate text-xs text-fg-subtle">
                  {m.email} · {m.role === 'owner' ? 'Owner' : 'Member'} since{' '}
                  {dateFmt.format(new Date(m.since))}
                </span>
              </span>
              {owner && m.userId !== user.id ? (
                <ActionButton
                  action={removeAgencyMemberAction.bind(null, m.userId)}
                  label="Remove"
                  tone="danger"
                  confirmText={`Remove ${m.email} from the agency and all client brands?`}
                />
              ) : null}
            </li>
          ))}
        </ul>
        {owner ? (
          <div className="mt-4 border-t border-border pt-4">
            <h2 className="mb-2 text-sm font-semibold">Add a teammate</h2>
            <PartnerForm
              action={addAgencyMemberAction}
              testId="agency-member-form"
              submit="Add to agency"
              ok="Added. They see your client brands under Agency on their workspaces page."
              fields={[
                {
                  kind: 'email',
                  name: 'email',
                  label: 'Their email',
                  required: true,
                  hint: 'They need a Nudgely login first.',
                  wide: true,
                },
              ]}
            />
          </div>
        ) : null}
      </section>

      <section aria-labelledby="brand-title" className="rounded-lg border border-border bg-bg p-5">
        <h2 id="brand-title" className="text-h3 font-semibold">
          Agency details and white label
        </h2>
        {owner ? (
          <div className="mt-3">
            <PartnerForm
              action={updateAgencyAction}
              testId="agency-settings-form"
              submit="Save"
              ok="Saved."
              fields={[
                {
                  name: 'name',
                  label: 'Agency name',
                  required: true,
                  defaultValue: agency.name,
                  wide: true,
                },
                {
                  name: 'website',
                  label: 'Website',
                  defaultValue: agency.website ?? '',
                  wide: true,
                },
                {
                  kind: 'email',
                  name: 'contactEmail',
                  label: 'Payout and billing email',
                  defaultValue: agency.contactEmail ?? '',
                  wide: true,
                },
                {
                  kind: 'checkbox',
                  name: 'whiteLabel',
                  label: 'Show my agency to client brands',
                  hint: 'Client brands see your name and colour at the top of their sidebar, with "Powered by Nudgely" below.',
                  defaultChecked: agency.whiteLabel,
                },
                {
                  kind: 'color',
                  name: 'brandColor',
                  label: 'Agency colour',
                  defaultValue: agency.brandColor ?? '#4f46e5',
                },
              ]}
            />
          </div>
        ) : (
          <p className="mt-2 text-sm text-fg-muted">Only the agency owner can change these.</p>
        )}
      </section>
    </div>
  );
}
