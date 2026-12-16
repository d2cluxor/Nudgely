import type { Metadata } from 'next';
import { can } from '@nudgely/core';
import { listMembers } from '@nudgely/db';
import { inviteMemberAction } from '@/app/actions';
import { InviteForm } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Team' };

const ROLE_OPTIONS = [
  { value: 'admin', label: 'Admin — everything except ownership and deletion' },
  { value: 'marketer', label: 'Marketer — campaigns, journeys, templates' },
  { value: 'support', label: 'Support — contacts, COD, opt-outs' },
  { value: 'analyst', label: 'Analyst — read-only reports' },
  { value: 'developer', label: 'Developer — API keys and webhooks' },
];

export default async function TeamPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const members = await listMembers(appPool(), {
    userId: user.id,
    workspaceId: membership.workspaceId,
  });
  const canManage = can(membership.role, 'members.manage');

  return (
    <>
      <TopBar title="Team" />
      <main className="max-w-3xl space-y-8 p-4 lg:p-6">
        <section aria-labelledby="members-title">
          <h2 id="members-title" className="text-h3 font-semibold">
            Members <span className="text-fg-muted">({members.length})</span>
          </h2>
          <table className="mt-3 w-full text-left text-sm">
            <thead className="text-fg-muted">
              <tr>
                <th scope="col" className="py-2 font-medium">
                  Name
                </th>
                <th scope="col" className="py-2 font-medium">
                  Email
                </th>
                <th scope="col" className="py-2 font-medium">
                  Role
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {members.map((m) => (
                <tr key={m.userId}>
                  <td className="py-2">
                    {m.name ?? '—'}
                    {m.userId === user.id ? (
                      <span className="ml-2 text-xs text-fg-subtle">(you)</span>
                    ) : null}
                  </td>
                  <td className="py-2">{m.email}</td>
                  <td className="py-2 capitalize">{m.role}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        {canManage ? (
          <section
            aria-labelledby="invite-title"
            className="rounded-lg border border-border bg-surface p-6"
          >
            <h2 id="invite-title" className="text-h3 font-semibold">
              Invite someone
            </h2>
            <p className="mb-4 mt-1 text-fg-muted">
              They sign in with the invited email to join. All roles are on every plan.
            </p>
            <InviteForm action={inviteMemberAction.bind(null, slug)} roles={ROLE_OPTIONS} />
          </section>
        ) : (
          <p className="text-sm text-fg-muted">Only owners and admins can invite members.</p>
        )}
      </main>
    </>
  );
}
