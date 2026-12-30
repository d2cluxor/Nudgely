'use server';

import { revalidatePath } from 'next/cache';
import { LoyaltyError, connectNector, disconnectLoyalty } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

export type ConnectState = FormState & { secret?: string; webhookKey?: string };

function friendly(err: unknown): FormState {
  if (err instanceof LoyaltyError) return { error: err.message };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Only the owner or an admin can connect a loyalty program.' };
  throw err;
}

export async function connectNectorAction(
  slug: string,
  _prev: ConnectState,
): Promise<ConnectState> {
  const { user, membership } = await requireMembership(slug);
  try {
    const r = await connectNector(appPool(), {
      workspaceId: membership.workspaceId,
      userId: user.id,
      role: membership.role,
    });
    revalidatePath(`/w/${slug}/settings/loyalty`);
    return { ok: true, secret: r.secret, webhookKey: r.connection.webhookKey };
  } catch (err) {
    return friendly(err);
  }
}

export async function disconnectLoyaltyAction(slug: string, _prev: FormState): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await disconnectLoyalty(appPool(), {
      workspaceId: membership.workspaceId,
      userId: user.id,
      role: membership.role,
    });
    revalidatePath(`/w/${slug}/settings/loyalty`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}
