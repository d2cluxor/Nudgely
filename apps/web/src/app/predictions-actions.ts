'use server';

import { revalidatePath } from 'next/cache';
import { PredictionError, recalculatePredictions } from '@nudgely/db';
import { requireMembership } from '@/lib/session';
import { appPool } from '@/lib/db';
import type { FormState } from './actions';

/** "Work out again" on Audience → Predictions (BUILD-PLAN C6). */
export async function recalculatePredictionsAction(
  slug: string,
  _prev: FormState,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  try {
    await recalculatePredictions(appPool(), actor);
  } catch (err) {
    if (err instanceof PredictionError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot work out predictions.' };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/predictions`);
  revalidatePath(`/w/${slug}/audience/segments`);
  return { ok: true };
}
