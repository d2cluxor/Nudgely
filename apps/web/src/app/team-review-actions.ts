'use server';

import { revalidatePath } from 'next/cache';
import {
  SecurityProgramError,
  WorkspaceError,
  completeTeamReview,
  decideTeamAccess,
  startTeamReview,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

// Brand team access reviews (C11). Owner or admin (members.manage); checked again in the data layer.

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof SecurityProgramError || err instanceof WorkspaceError)
    return { error: err.message, values };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Only owners and admins can review the team.', values };
  throw err;
}

function refresh(slug: string) {
  revalidatePath(`/w/${slug}/settings/team/access-review`);
  revalidatePath(`/w/${slug}/settings/team`);
}

export async function startTeamReviewAction(slug: string): Promise<FormState> {
  try {
    await startTeamReview(appPool(), await actorFor(slug));
  } catch (err) {
    return failure(err);
  }
  refresh(slug);
  return { ok: true };
}

export async function decideTeamAccessAction(
  slug: string,
  reviewId: string,
  targetUserId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    note: String(form.get('note') ?? ''),
    newRole: String(form.get('newRole') ?? ''),
  };
  try {
    await decideTeamAccess(appPool(), await actorFor(slug), {
      reviewId,
      userId: targetUserId,
      decision: String(form.get('decision') ?? ''),
      ...values,
    });
  } catch (err) {
    return failure(err, values);
  }
  refresh(slug);
  return { ok: true };
}

export async function completeTeamReviewAction(
  slug: string,
  reviewId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const notes = String(form.get('notes') ?? '');
  try {
    await completeTeamReview(appPool(), await actorFor(slug), reviewId, notes);
  } catch (err) {
    return failure(err, { notes });
  }
  refresh(slug);
  return { ok: true };
}
