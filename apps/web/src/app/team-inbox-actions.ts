'use server';

import { revalidatePath } from 'next/cache';
import {
  TeamInboxError,
  addConversationNote,
  assignConversation,
  deleteConversationNote,
  deleteSavedReply,
  saveInboxSettings,
  saveSavedReply,
  setConversationClosed,
  setInboxAvailability,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireRealMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof TeamInboxError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

const inbox = (slug: string) => revalidatePath(`/w/${slug}/inbox`);

/** Give the chat to a teammate; an empty value unassigns it. */
export async function assignAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireRealMembership(slug); // support may read the inbox, never act in it (109)
  const userId = String(form.get('userId') ?? '') || null;
  try {
    await assignConversation(appPool(), await actorFor(slug), contactId, userId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  inbox(slug);
  return { ok: true };
}

export async function setClosedAction(slug: string, contactId: string, closed: boolean) {
  await requireRealMembership(slug); // support may read the inbox, never act in it (109)
  await setConversationClosed(appPool(), await actorFor(slug), contactId, closed);
  inbox(slug);
}

export async function addNoteAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireRealMembership(slug); // support may read the inbox, never act in it (109)
  const text = String(form.get('text') ?? '');
  try {
    await addConversationNote(appPool(), await actorFor(slug), contactId, text);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { text } };
    throw err;
  }
  inbox(slug);
  return { ok: true };
}

export async function deleteNoteAction(slug: string, noteId: string) {
  await requireRealMembership(slug); // support may read the inbox, never act in it (109)
  await deleteConversationNote(appPool(), await actorFor(slug), noteId);
  inbox(slug);
}

export async function saveSavedReplyAction(
  slug: string,
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    shortcut: String(form.get('shortcut') ?? ''),
    title: String(form.get('title') ?? ''),
    body: String(form.get('body') ?? ''),
  };
  try {
    await saveSavedReply(appPool(), await actorFor(slug), { id, ...values });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  inbox(slug);
  return { ok: true };
}

export async function deleteSavedReplyAction(slug: string, id: string) {
  await deleteSavedReply(appPool(), await actorFor(slug), id);
  inbox(slug);
}

export async function saveInboxSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    await saveInboxSettings(appPool(), await actorFor(slug), {
      autoAssign: form.get('autoAssign') === 'on',
      firstReplyMinutes: Number(form.get('firstReplyMinutes') ?? 15),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  inbox(slug);
  revalidatePath(`/w/${slug}/analytics`);
  return { ok: true };
}

/** Taking new chats or away (round-robin skips people who are away). */
export async function setAvailabilityAction(slug: string, available: boolean, userId?: string) {
  await requireRealMembership(slug); // support may read the inbox, never act in it (109)
  const actor = await actorFor(slug);
  await setInboxAvailability(appPool(), actor, available, userId ?? actor.userId);
  inbox(slug);
}
