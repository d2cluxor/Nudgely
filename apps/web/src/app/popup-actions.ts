'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  createPopup,
  createQuiz,
  PopupError,
  QuizError,
  savePopup,
  savePopupSite,
  saveQuiz,
  setPopupStatus,
  setQuizStatus,
  type QuizStatus,
} from '@nudgely/db';
import type { PopupStatus } from '@nudgely/core';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

/** Pop-ups (G7) and quizzes (G9). Every action reads the session itself. */

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export type BuilderState = { error?: string; ok?: boolean; problems?: string[] };

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

function friendly(err: unknown): BuilderState | null {
  if (err instanceof PopupError || err instanceof QuizError)
    return { error: err.message, problems: err.details };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot change this.' };
  return null;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function createPopupAction(slug: string, form: FormData): Promise<void> {
  const id = await createPopup(appPool(), await actorFor(slug), {
    kind: str(form, 'kind'),
    name: str(form, 'name') || null,
  });
  redirect(`/w/${slug}/settings/grow/popups/${id}`);
}

export async function savePopupSiteAction(
  slug: string,
  _prev: BuilderState,
  form: FormData,
): Promise<BuilderState> {
  try {
    await savePopupSite(appPool(), await actorFor(slug), {
      enabled: form.get('enabled') === 'on',
      channelAccountId: str(form, 'channelAccountId') || null,
      doiTemplateId: str(form, 'doiTemplateId') || null,
    });
    revalidatePath(`/w/${slug}/settings/grow/popups`);
    return { ok: true };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}

export async function savePopupAction(
  slug: string,
  id: string,
  _prev: BuilderState,
  form: FormData,
): Promise<BuilderState> {
  try {
    const r = await savePopup(appPool(), await actorFor(slug), id, {
      name: str(form, 'name'),
      definition: parseJson(str(form, 'definition')),
      priority: Number(str(form, 'priority') || 100),
      quizId: str(form, 'quizId') || null,
    });
    revalidatePath(`/w/${slug}/settings/grow/popups/${id}`);
    return { ok: true, problems: r.problems };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}

export async function setPopupStatusAction(
  slug: string,
  id: string,
  _prev: BuilderState,
  form: FormData,
): Promise<BuilderState> {
  try {
    await setPopupStatus(appPool(), await actorFor(slug), id, str(form, 'status') as PopupStatus);
    revalidatePath(`/w/${slug}/settings/grow/popups/${id}`);
    revalidatePath(`/w/${slug}/settings/grow/popups`);
    return { ok: true };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}

export async function createQuizAction(slug: string, form: FormData): Promise<void> {
  const id = await createQuiz(appPool(), await actorFor(slug), {
    starterKey: str(form, 'starterKey') || null,
    name: str(form, 'name') || null,
  });
  redirect(`/w/${slug}/templates/quizzes/${id}`);
}

export async function saveQuizAction(
  slug: string,
  id: string,
  _prev: BuilderState,
  form: FormData,
): Promise<BuilderState> {
  try {
    const r = await saveQuiz(appPool(), await actorFor(slug), id, {
      name: str(form, 'name'),
      definition: parseJson(str(form, 'definition')),
      startKeyword: str(form, 'startKeyword') || null,
      messageBody: str(form, 'messageBody'),
    });
    revalidatePath(`/w/${slug}/templates/quizzes/${id}`);
    return { ok: true, problems: r.problems };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}

export async function setQuizStatusAction(
  slug: string,
  id: string,
  _prev: BuilderState,
  form: FormData,
): Promise<BuilderState> {
  try {
    await setQuizStatus(appPool(), await actorFor(slug), id, str(form, 'status') as QuizStatus);
    revalidatePath(`/w/${slug}/templates/quizzes/${id}`);
    return { ok: true };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}
