'use server';

import { revalidatePath } from 'next/cache';
import { IntegrationError, connectIntegration, disconnectIntegration } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

export type IntegrationConnectState = FormState & { webhookKey?: string; token?: string | null };

function friendly(err: unknown): FormState {
  if (err instanceof IntegrationError) return { error: err.message };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Only the owner or an admin can connect apps.' };
  throw err;
}

export async function connectIntegrationAction(
  slug: string,
  app: string,
  _prev: IntegrationConnectState,
): Promise<IntegrationConnectState> {
  const { user, membership } = await requireMembership(slug);
  try {
    const r = await connectIntegration(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      app,
    );
    revalidatePath(`/w/${slug}/settings/integrations`);
    return { ok: true, webhookKey: r.integration.webhookKey, token: r.token };
  } catch (err) {
    return friendly(err);
  }
}

export async function disconnectIntegrationAction(
  slug: string,
  app: string,
  _prev: FormState,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await disconnectIntegration(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      app,
    );
    revalidatePath(`/w/${slug}/settings/integrations`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}
