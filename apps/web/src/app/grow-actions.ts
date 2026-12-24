'use server';

import { revalidatePath } from 'next/cache';
import { createEntryPoint, EntryPointError, saveWidget, updateEntryPoint } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export type GrowFormState = { error?: string; ok?: boolean; createdId?: string };

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

function friendly(err: unknown): string | null {
  if (err instanceof EntryPointError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

/** Settings → Grow: a new link / QR code. */
export async function createEntryPointAction(
  slug: string,
  _prev: GrowFormState,
  form: FormData,
): Promise<GrowFormState> {
  try {
    const e = await createEntryPoint(appPool(), await actorFor(slug), {
      name: str(form, 'name'),
      code: str(form, 'code'),
      kind: str(form, 'kind'),
      message: str(form, 'message'),
      subscribes: form.get('subscribes') === 'on',
      tag: str(form, 'tag') || null,
      channelAccountId: str(form, 'channelAccountId'),
    });
    revalidatePath(`/w/${slug}/settings/grow`);
    return { ok: true, createdId: e.id };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function updateEntryPointAction(
  slug: string,
  id: string,
  _prev: GrowFormState,
  form: FormData,
): Promise<GrowFormState> {
  try {
    await updateEntryPoint(appPool(), await actorFor(slug), id, {
      name: str(form, 'name'),
      kind: str(form, 'kind'),
      message: str(form, 'message'),
      subscribes: form.get('subscribes') === 'on',
      tag: str(form, 'tag') || null,
      archived: form.get('archived') === 'on',
    });
    revalidatePath(`/w/${slug}/settings/grow`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Settings → Grow → Website chat button. */
export async function saveWidgetAction(
  slug: string,
  _prev: GrowFormState,
  form: FormData,
): Promise<GrowFormState> {
  try {
    await saveWidget(appPool(), await actorFor(slug), {
      enabled: form.get('enabled') === 'on',
      entryPointId: str(form, 'entryPointId') || null,
      greeting: str(form, 'greeting'),
      buttonLabel: str(form, 'buttonLabel'),
      color: str(form, 'color'),
      position: str(form, 'position'),
      popupEnabled: form.get('popupEnabled') === 'on',
      popupDelaySeconds: str(form, 'popupDelaySeconds'),
      popupTitle: str(form, 'popupTitle'),
      popupText: str(form, 'popupText'),
    });
    revalidatePath(`/w/${slug}/settings/grow`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
