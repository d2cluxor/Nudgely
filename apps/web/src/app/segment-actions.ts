'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  RfmError,
  SegmentError,
  archiveSegment,
  createSegment,
  previewSegment,
  recalculateRfm,
  refreshSegment,
  updateSegment,
  type SegmentCounts,
  type SegmentSampleRow,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof SegmentError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot change segments.';
  return null;
}

export async function previewSegmentAction(
  slug: string,
  definition: unknown,
): Promise<{ error?: string; counts?: SegmentCounts; sample?: SegmentSampleRow[] }> {
  const actor = await actorFor(slug);
  try {
    return await previewSegment(appPool(), actor, definition);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export interface SegmentInput {
  name: string;
  description: string;
  kind: 'dynamic' | 'static';
  definition: unknown;
}

export async function saveSegmentAction(
  slug: string,
  id: string | null,
  input: SegmentInput,
): Promise<{ error?: string }> {
  const actor = await actorFor(slug);
  let target: string;
  try {
    if (id) {
      await updateSegment(appPool(), actor, id, {
        name: String(input?.name ?? ''),
        description: String(input?.description ?? ''),
        definition: input?.definition,
      });
      target = `/w/${slug}/audience/segments/${id}`;
    } else {
      const r = await createSegment(appPool(), actor, {
        name: String(input?.name ?? ''),
        description: String(input?.description ?? ''),
        kind: input?.kind === 'static' ? 'static' : 'dynamic',
        definition: input?.definition,
      });
      target = `/w/${slug}/audience/segments/${r.id}`;
    }
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/segments`);
  redirect(target);
}

export async function refreshSegmentAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await refreshSegment(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/segments/${id}`);
  revalidatePath(`/w/${slug}/audience/segments`);
  return { ok: true };
}

export async function archiveSegmentAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await archiveSegment(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/segments`);
  redirect(`/w/${slug}/audience/segments`);
}

export async function recalculateRfmAction(slug: string, _prev: FormState): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await recalculateRfm(appPool(), actor);
  } catch (err) {
    if (err instanceof RfmError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/rfm`);
  revalidatePath(`/w/${slug}/audience/segments`);
  return { ok: true };
}
