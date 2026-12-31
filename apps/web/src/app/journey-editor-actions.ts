'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import type { DefinitionProblem } from '@nudgely/core';
import {
  JourneyError,
  isViewAsSendBlocked,
  createBlankJourney,
  discardJourneyDraft,
  publishJourneyDraft,
  renameJourney,
  restoreJourneyVersion,
  saveJourneyDraft,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireNoLiveJourneyChangeDuringViewAs } from '@/lib/session';
import { VIEW_AS_NO_SEND_MESSAGE, ViewAsSendBlockedError } from '@/lib/view-as';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof JourneyError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  if (isViewAsSendBlocked(err) || err instanceof ViewAsSendBlockedError)
    return VIEW_AS_NO_SEND_MESSAGE;
  return null;
}

export type SaveDraftResult =
  | { ok: true; hasDraft: boolean; problems: DefinitionProblem[]; savedAt: string }
  | { ok: false; error: string; conflict?: boolean };

/** Autosave from the canvas. */
export async function saveJourneyDraftAction(
  slug: string,
  id: string,
  input: { definition: unknown; layout: unknown; baseVersion: number },
): Promise<SaveDraftResult> {
  const actor = await actorFor(slug);
  try {
    const r = await saveJourneyDraft(appPool(), actor, id, {
      definition: input.definition,
      layout: input.layout,
      baseVersion: Number(input.baseVersion),
    });
    return {
      ok: true,
      hasDraft: r.hasDraft,
      problems: r.problems,
      savedAt: r.savedAt.toISOString(),
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg)
      return {
        ok: false,
        error: msg,
        conflict: err instanceof JourneyError && err.code === 'conflict',
      };
    throw err;
  }
}

export async function publishJourneyAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let result;
  try {
    // Publishing onto a live journey changes what customers receive: the brand's team does it (113).
    await requireNoLiveJourneyChangeDuringViewAs(slug, id);
    result = await publishJourneyDraft(appPool(), actor, id, {
      note: String(form.get('note') ?? ''),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { note: String(form.get('note') ?? '') } };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/${id}`);
  redirect(
    `/w/${slug}/journeys/${id}/edit?published=${result.version}${result.live ? '&live=1' : ''}`,
  );
}

export async function discardJourneyDraftAction(slug: string, id: string): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await discardJourneyDraft(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/${id}/edit`);
  return { ok: true };
}

export async function restoreJourneyVersionAction(
  slug: string,
  id: string,
  version: number,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await restoreJourneyVersion(appPool(), actor, id, version);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  redirect(`/w/${slug}/journeys/${id}/edit`);
}

export async function renameJourneyAction(
  slug: string,
  id: string,
  name: string,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await renameJourney(appPool(), actor, id, name);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys`);
  return { ok: true };
}

export async function createBlankJourneyAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const name = String(form.get('name') ?? '');
  const triggerType = String(form.get('trigger') ?? '');
  let id: string;
  try {
    id = await createBlankJourney(appPool(), actor, { name, triggerType });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { name, trigger: triggerType } };
    throw err;
  }
  redirect(`/w/${slug}/journeys/${id}/edit`);
}
