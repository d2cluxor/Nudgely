'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { WORKSPACE_ROLES, type WorkspaceRole } from '@nudgely/core';
import {
  WorkspaceError,
  acceptInvitation,
  createInvitation,
  createWorkspace,
  slugify,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireUser } from '@/lib/session';

export type FormState = { error?: string; inviteUrl?: string; ok?: boolean };

export async function createWorkspaceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  const name = String(form.get('name') ?? '').trim();
  const slug = String(form.get('slug') ?? '').trim() || slugify(name);
  let target: string;
  try {
    const ws = await createWorkspace(appPool(), user.id, { name, slug });
    target = `/w/${ws.slug}`;
  } catch (err) {
    if (err instanceof WorkspaceError) return { error: err.message };
    throw err;
  }
  redirect(target);
}

const INVITABLE = WORKSPACE_ROLES.filter((r) => r !== 'owner');

export async function inviteMemberAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const role = String(form.get('role') ?? '') as WorkspaceRole;
  if (!INVITABLE.includes(role as (typeof INVITABLE)[number])) return { error: 'Choose a role.' };
  try {
    const { token } = await createInvitation(
      appPool(),
      { userId: user.id, workspaceId: membership.workspaceId, role: membership.role },
      { email: String(form.get('email') ?? ''), role: role as Exclude<WorkspaceRole, 'owner'> },
    );
    // Until the email adapter exists, the inviter copies the link (shown once).
    const h = await headers();
    const origin =
      process.env.BETTER_AUTH_URL ?? `${h.get('x-forwarded-proto') ?? 'http'}://${h.get('host')}`;
    return { ok: true, inviteUrl: `${origin}/invite/${token}` };
  } catch (err) {
    if (err instanceof WorkspaceError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot invite members.' };
    throw err;
  }
}

export async function acceptInvitationAction(token: string, _prev: FormState): Promise<FormState> {
  const user = await requireUser(`/invite/${token}`);
  let target: string;
  try {
    const m = await acceptInvitation(appPool(), { id: user.id, email: user.email }, token);
    target = `/w/${m.slug}`;
  } catch (err) {
    if (err instanceof WorkspaceError) return { error: err.message };
    throw err;
  }
  redirect(target);
}
