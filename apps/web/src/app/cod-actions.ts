'use server';

import { revalidatePath } from 'next/cache';
import { CodError, actOnCodOrder } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

export async function codAction(
  slug: string,
  orderId: string,
  action: 'confirm' | 'cancel',
  _prev: FormState,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await actOnCodOrder(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      orderId,
      action,
    );
  } catch (err) {
    if (err instanceof CodError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot do this.' };
    throw err;
  }
  revalidatePath(`/w/${slug}/cod`);
  return { ok: true };
}
