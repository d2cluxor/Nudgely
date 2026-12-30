'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { WORKSPACE_ROLES, type WorkspaceRole } from '@nudgely/core';
import {
  WorkspaceError,
  acceptInvitation,
  createInvitation,
  changeMemberRole,
  createWorkspace,
  removeMember,
  revokeInvitation,
  slugify,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { inviteEmail } from '@/lib/emails';
import { getAuth } from '@/lib/auth';
import { mailer } from '@/lib/mailer';
import { applyReferral } from '@/lib/referral';
import { requireRealMembership as requireMembership, requireUser } from '@/lib/session';

export type FormState = {
  error?: string;
  inviteUrl?: string;
  emailed?: boolean;
  ok?: boolean;
  /** Submitted text, echoed back on error: React resets forms after an action. */
  values?: Record<string, string>;
};

export async function createWorkspaceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  const name = String(form.get('name') ?? '').trim();
  const slug = String(form.get('slug') ?? '').trim() || slugify(name);
  let target: string;
  try {
    const ws = await createWorkspace(appPool(), user.id, { name, slug });
    // Came from an agency's invite link: credit that agency (the brand grants access later).
    await applyReferral(user.id, ws.workspaceId);
    // A brand-new workspace starts in the guided setup.
    target = `/w/${ws.slug}/setup`;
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
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();
    const { token } = await createInvitation(
      appPool(),
      { userId: user.id, workspaceId: membership.workspaceId, role: membership.role },
      { email, role: role as Exclude<WorkspaceRole, 'owner'> },
    );
    const h = await headers();
    const origin =
      process.env.BETTER_AUTH_URL ?? `${h.get('x-forwarded-proto') ?? 'http'}://${h.get('host')}`;
    const inviteUrl = `${origin}/invite/${token}`;
    // The link is also shown once, so the inviter can share it if the email is slow or missing.
    let emailed = false;
    try {
      await mailer().send(
        inviteEmail({
          to: email,
          workspaceName: membership.name,
          inviterEmail: user.email,
          role,
          url: inviteUrl,
        }),
      );
      emailed = mailer().configured;
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'invite.email_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    revalidatePath(`/w/${slug}/settings/team`);
    return { ok: true, inviteUrl, emailed };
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

async function teamAction(
  slug: string,
  fn: (actor: { userId: string; workspaceId: string; role: WorkspaceRole }) => Promise<void>,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await fn({ userId: user.id, workspaceId: membership.workspaceId, role: membership.role });
  } catch (err) {
    if (err instanceof WorkspaceError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot do that.' };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/team`);
  return { ok: true };
}

export async function revokeInvitationAction(
  slug: string,
  invitationId: string,
  _prev: FormState,
): Promise<FormState> {
  return teamAction(slug, (actor) => revokeInvitation(appPool(), actor, invitationId));
}

export async function changeRoleAction(
  slug: string,
  targetUserId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const role = String(form.get('role') ?? '');
  if (!INVITABLE.includes(role as (typeof INVITABLE)[number])) return { error: 'Choose a role.' };
  return teamAction(slug, (actor) =>
    changeMemberRole(appPool(), actor, targetUserId, role as Exclude<WorkspaceRole, 'owner'>),
  );
}

export async function removeMemberAction(
  slug: string,
  targetUserId: string,
  _prev: FormState,
): Promise<FormState> {
  const { user } = await requireMembership(slug);
  const result = await teamAction(slug, (actor) => removeMember(appPool(), actor, targetUserId));
  if (result.ok && targetUserId === user.id) redirect('/workspaces'); // left the workspace
  return result;
}

const lastVerifySend = new Map<string, number>();

/** Sends a new verification link to the signed-in user (once a minute at most). */
export async function resendVerificationAction(): Promise<FormState> {
  const user = await requireUser();
  if (user.emailVerified) return { ok: true };
  const last = lastVerifySend.get(user.id) ?? 0;
  if (Date.now() - last < 60_000)
    return {
      error: 'We just sent one. Check your inbox and spam folder, or try again in a minute.',
    };
  lastVerifySend.set(user.id, Date.now());
  try {
    await getAuth().api.sendVerificationEmail({
      body: { email: user.email, callbackURL: '/workspaces' },
      headers: await headers(),
    });
  } catch {
    return { error: 'The email could not be sent just now. Try again in a minute.' };
  }
  return { ok: true };
}
