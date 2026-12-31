'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ReleaseNoteError, parsePublishAt } from '@nudgely/core';
import {
  deleteReleaseNote,
  dismissReleaseNote,
  markReleaseNotesRead,
  publishReleaseNote,
  saveReleaseNote,
  setReleaseEmails,
  unpublishReleaseNote,
  unsubscribeReleaseEmails,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { membershipUnlessViewAs, requireMembership } from '@/lib/session';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

// Release notes (E9). Console actions: the user always comes from the session (requireStaff),
// and Postgres checks the staff level again. Brand actions: the member comes from the session
// and the brand from the URL slug; Postgres checks membership again.

const BASE = '/admin/release-notes';
const WRITERS = ['owner', 'developer'] as const;
const str = (form: FormData, k: string) => String(form.get(k) ?? '');

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof ReleaseNoteError) return { error: err.message, values };
  throw err;
}

const FIELDS = ['title', 'noteDate', 'category', 'summary', 'body', 'docsUrl', 'audience'] as const;

export async function saveReleaseNoteAction(
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...WRITERS]);
  const values: Record<string, string> = {};
  for (const k of FIELDS) values[k] = str(form, k);
  const plans = form.getAll('audiencePlans').map(String);
  values.audiencePlans = plans.join(',');
  values.isPublic = form.get('isPublic') ? 'on' : '';
  let saved: string;
  try {
    saved = await saveReleaseNote(appPool(), user.id, id, {
      ...values,
      audiencePlans: plans,
      isPublic: Boolean(form.get('isPublic')),
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(BASE);
  if (!id) redirect(`${BASE}/${saved}`);
  revalidatePath(`${BASE}/${id}`);
  return { ok: true };
}

export async function publishReleaseNoteAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...WRITERS]);
  const values = {
    when: str(form, 'when'),
    publishAt: str(form, 'publishAt'),
    email: form.get('email') ? 'on' : '',
    push: form.get('push') ? 'on' : '',
  };
  try {
    const publishAt = values.when === 'later' ? parsePublishAt(values.publishAt) : null;
    if (values.when === 'later' && !publishAt)
      throw new ReleaseNoteError('invalid', 'Choose a time in the future, or publish now.');
    await publishReleaseNote(appPool(), user.id, id, {
      publishAt,
      email: Boolean(values.email),
      push: Boolean(values.push),
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(BASE);
  revalidatePath(`${BASE}/${id}`);
  return { ok: true };
}

export async function unpublishReleaseNoteAction(id: string): Promise<FormState> {
  const { user } = await requireStaff([...WRITERS]);
  try {
    await unpublishReleaseNote(appPool(), user.id, id);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(BASE);
  revalidatePath(`${BASE}/${id}`);
  return { ok: true };
}

export async function deleteReleaseNoteAction(id: string): Promise<FormState> {
  const { user } = await requireStaff([...WRITERS]);
  let deleted: boolean;
  try {
    deleted = await deleteReleaseNote(appPool(), user.id, id);
  } catch (err) {
    return failure(err);
  }
  if (!deleted) return { error: 'Only drafts that were never published can be deleted.' };
  revalidatePath(BASE);
  redirect(BASE);
}

// ---------------------------------------------------------------------------------------------
// Brand side
// ---------------------------------------------------------------------------------------------

async function memberFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id };
}

/** The What's new page was opened: mark these notes read for this member. */
export async function markWhatsNewReadAction(slug: string, ids: string[]): Promise<void> {
  if (!Array.isArray(ids) || !ids.length) return;
  // Nudgely support viewing the brand (109): skip quietly, nothing is marked read.
  const m = await membershipUnlessViewAs(slug);
  if (!m) return;
  await markReleaseNotesRead(
    appPool(),
    { workspaceId: m.membership.workspaceId, userId: m.user.id },
    ids.map(String),
  );
  revalidatePath(`/w/${slug}`, 'layout');
}

/** Hide an action-needed banner for this member. */
export async function dismissReleaseNoteAction(slug: string, id: string): Promise<void> {
  const m = await membershipUnlessViewAs(slug); // view-as (109): skip quietly
  if (!m) return;
  await dismissReleaseNote(
    appPool(),
    { workspaceId: m.membership.workspaceId, userId: m.user.id },
    String(id),
  );
  revalidatePath(`/w/${slug}`, 'layout');
}

/** Product-update emails on or off for this person. */
export async function setReleaseEmailsAction(slug: string, on: boolean): Promise<void> {
  await setReleaseEmails(appPool(), await memberFor(slug), Boolean(on));
  revalidatePath(`/w/${slug}/whats-new`);
}

/** The unsubscribe page's button (a POST, so link scanners in mail apps cannot trigger it). */
export async function unsubscribeReleaseEmailsAction(token: string): Promise<FormState> {
  const ok = await unsubscribeReleaseEmails(appPool(), String(token));
  return ok ? { ok: true } : { error: 'This link is not valid any more.' };
}
