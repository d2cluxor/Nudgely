'use server';

import { revalidatePath } from 'next/cache';
import { ErasureError, decideErasure, requestErasure } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown, values: Record<string, string>): FormState {
  if (err instanceof ErasureError) return { error: err.message, values };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot do that.', values };
  throw err;
}

export async function requestErasureAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    verification: String(form.get('verification') ?? ''),
    who: String(form.get('who') ?? ''),
  };
  try {
    await requestErasure(appPool(), await actorFor(slug), contactId, {
      verification: values.verification,
      customerAsked: values.who !== 'team',
    });
    revalidatePath(`/w/${slug}/audience/${contactId}`);
    revalidatePath(`/w/${slug}/settings/compliance`);
    return {
      ok: true,
      values: {
        result: 'Request recorded. An owner or admin approves it in Settings → Compliance.',
      },
    };
  } catch (err) {
    return failure(err, values);
  }
}

export async function decideErasureAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const approve = form.get('decision') === 'approve';
  const values = { reason: String(form.get('reason') ?? '') };
  try {
    const status = await decideErasure(appPool(), await actorFor(slug), id, {
      approve,
      reason: values.reason,
    });
    revalidatePath(`/w/${slug}/settings/compliance`);
    return {
      ok: true,
      values: { result: status === 'completed' ? 'Erased.' : 'Rejected.' },
    };
  } catch (err) {
    return failure(err, values);
  }
}
