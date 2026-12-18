'use server';

import { revalidatePath } from 'next/cache';
import {
  ComplianceError,
  publishNotice,
  saveNoticeDraft,
  setDeriveTransactional,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown, values: Record<string, string>): FormState {
  if (err instanceof ComplianceError) return { error: err.message, values };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Only owners and admins can change compliance settings.', values };
  throw err;
}

export async function saveNoticeDraftAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    channel: String(form.get('channel') ?? ''),
    purpose: String(form.get('purpose') ?? ''),
    text: String(form.get('text') ?? ''),
    url: String(form.get('url') ?? ''),
  };
  try {
    const d = await saveNoticeDraft(appPool(), await actorFor(slug), values);
    revalidatePath(`/w/${slug}/settings/compliance`);
    return { ok: true, values: { ...values, result: `Draft of version ${d.version} saved.` } };
  } catch (err) {
    return failure(err, values);
  }
}

export async function publishNoticeAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const id = String(form.get('id') ?? '');
  try {
    const p = await publishNotice(appPool(), await actorFor(slug), id);
    revalidatePath(`/w/${slug}/settings/compliance`);
    return { ok: true, values: { result: `Version ${p.version} is now live.` } };
  } catch (err) {
    return failure(err, {});
  }
}

export async function setDeriveTransactionalAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const on = form.get('derive') === 'on';
  try {
    await setDeriveTransactional(appPool(), await actorFor(slug), on);
    revalidatePath(`/w/${slug}/settings/compliance`);
    return { ok: true, values: { result: on ? 'Turned on.' : 'Turned off.' } };
  } catch (err) {
    return failure(err, {});
  }
}
