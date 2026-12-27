import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@nudgely/core';
import { listMembers, listPendingInvitations } from '@nudgely/db';
import {
  changeRoleAction,
  inviteMemberAction,
  removeMemberAction,
  revokeInvitationAction,
} from '@/app/actions';
import { ActionButton, InviteForm, RoleSelect } from '@/components/forms';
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

const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });

export default async function TeamPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { userId: user.id, workspaceId: membership.workspaceId, role: membership.role };
  const canManage = can(membership.role, 'members.manage');
  const [members, pending] = await Promise.all([
    listMembers(appPool(), actor),
    canManage ? listPendingInvitations(appPool(), actor) : Promise.resolve([]),
  ]);

  return (
    <>
      <TopBar title="Team" />
      <main className="max-w-4xl space-y-8 p-4 lg:p-6">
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
                <th scope="col" className="py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {members.map((m) => {
                const isMe = m.userId === user.id;
                const editable = canManage && m.role !== 'owner' && !isMe && !m.partnerSeat;
                return (
                  <tr key={m.userId}>
                    <td className="py-2">
                      {m.name ?? '—'}
                      {isMe ? <span className="ml-2 text-xs text-fg-subtle">(you)</span> : null}
                      {m.platformStaff ? (
                        <span className="ml-2 rounded-full bg-slate-900 px-2 py-0.5 text-xs text-amber-300">
                          Nudgely team
                        </span>
                      ) : null}
                      {m.partnerSeat ? (
                        <span
                          className="ml-2 rounded-full bg-info-bg px-2 py-0.5 text-xs text-info"
                          title="Agency seat: not counted against your plan"
                        >
                          Agency
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2">{m.email}</td>
                    <td className="py-2 capitalize">
                      {editable ? (
                        <RoleSelect
                          action={changeRoleAction.bind(null, slug, m.userId)}
                          current={m.role}
                          roles={ROLE_OPTIONS}
                          label={`Role for ${m.email}`}
                        />
                      ) : (
                        m.role
                      )}
                    </td>
                    <td className="py-2 text-right">
                      {editable ? (
                        <ActionButton
                          action={removeMemberAction.bind(null, slug, m.userId)}
                          label="Remove"
                          tone="danger"
                          confirmText={`Remove ${m.email} from ${membership.name}? They lose access immediately.`}
                        />
                      ) : isMe && m.role !== 'owner' ? (
                        <ActionButton
                          action={removeMemberAction.bind(null, slug, m.userId)}
                          label="Leave workspace"
                          tone="danger"
                          confirmText={`Leave ${membership.name}? You'll need a new invitation to come back.`}
                        />
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>

        {canManage ? (
          <Link
            href={`/w/${slug}/settings/team/access-review`}
            data-testid="team-review-link"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface p-4 hover:bg-surface-2"
          >
            <span>
              <span className="block font-medium">Access review</span>
              <span className="block text-sm text-fg-muted">
                Every 3 months, check who can use this brand and remove anyone who left.
              </span>
            </span>
            <span className="text-sm text-primary">Open →</span>
          </Link>
        ) : null}

        {canManage && pending.length > 0 ? (
          <section aria-labelledby="pending-title">
            <h2 id="pending-title" className="text-h3 font-semibold">
              Pending invitations <span className="text-fg-muted">({pending.length})</span>
            </h2>
            <ul className="mt-3 divide-y divide-border text-sm">
              {pending.map((i) => (
                <li key={i.invitationId} className="flex min-h-11 items-center gap-3">
                  <span className="flex-1">{i.email}</span>
                  <span className="capitalize text-fg-muted">{i.role}</span>
                  <span className="text-fg-subtle">expires {dateFmt.format(i.expiresAt)}</span>
                  <ActionButton
                    action={revokeInvitationAction.bind(null, slug, i.invitationId)}
                    label="Revoke"
                    tone="danger"
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}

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
          <p className="text-sm text-fg-muted">
            Only owners and admins can invite or change members.
          </p>
        )}
      </main>
    </>
  );
}
