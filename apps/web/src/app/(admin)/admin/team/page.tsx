import type { Metadata } from 'next';
import Link from 'next/link';
import { STAFF_LEVELS, STAFF_LEVEL_INFO, listStaff } from '@nudgely/db';
import { removeStaffAction } from '@/app/staff-actions';
import { Card, PageHead, fmtDate } from '@/components/admin-ui';
import { ActionButton } from '@/components/forms';
import { AddStaffForm } from '@/components/staff-forms';
import { setStaffAction } from '@/app/staff-actions';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Nudgely team' };

export default async function TeamPage() {
  const { user } = await requireStaff(['owner']);
  const staff = await listStaff(appPool(), user.id);
  return (
    <>
      <PageHead
        title="Nudgely team"
        subtitle="Your own people: developers, sales and support. Brands never see this list."
      />
      <div className="grid gap-6 p-4 lg:grid-cols-[3fr_2fr] lg:p-8">
        <Card title={`${staff.length} ${staff.length === 1 ? 'person' : 'people'}`}>
          <ul className="divide-y divide-border" data-testid="staff-list">
            {staff.map((s) => (
              <li key={s.id} className="flex flex-wrap items-start gap-3 py-3">
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    {s.name ?? s.email}
                    {s.me ? <span className="ml-1 text-xs text-fg-subtle">(you)</span> : null}
                  </span>
                  <span className="block text-xs text-fg-subtle">
                    {s.email} · since {fmtDate(s.since)}
                  </span>
                  {s.level === 'sales' ? (
                    <span className="mt-1 block text-sm text-fg-muted">
                      {s.brands.length
                        ? s.brands.map((b, i) => (
                            <span key={b.id}>
                              {i ? ', ' : ''}
                              <Link
                                href={`/admin/brands/${b.id}`}
                                className="text-primary hover:underline"
                              >
                                {b.name}
                              </Link>
                            </span>
                          ))
                        : 'No brands yet: assign them from a brand’s page.'}
                    </span>
                  ) : null}
                </span>
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium">
                  {STAFF_LEVEL_INFO[s.level].label}
                </span>
                {!s.me ? (
                  <ActionButton
                    action={removeStaffAction.bind(null, s.id)}
                    label="Remove"
                    tone="danger"
                    confirmText={`Remove ${s.email} from the Nudgely team? They also leave every brand they opened.`}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Add someone">
          <p className="mb-4 text-sm text-fg-muted">
            They sign up on the normal sign-up page first, then you add their email here. To change
            someone’s role, add them again with the new role.
          </p>
          <AddStaffForm
            action={setStaffAction}
            levels={STAFF_LEVELS.map((l) => ({ value: l, ...STAFF_LEVEL_INFO[l] }))}
          />
        </Card>
      </div>
    </>
  );
}
