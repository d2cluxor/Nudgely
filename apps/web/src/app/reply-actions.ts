'use server';

import { revalidatePath } from 'next/cache';
import { AUTO_REPLY_ACTIONS, type KeywordAction, type KeywordMatch } from '@nudgely/core';
import {
  InboxError,
  MediaError,
  ReplyError,
  sendAgentMedia,
  sendAgentReply,
  addKeywordRule,
  countSavedReplyUse,
  deleteKeywordRule,
  saveAutoReplies,
  simulateSandboxReply,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { identityHasher } from '@/lib/keys';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership, requireNoSendDuringViewAs, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof ReplyError || err instanceof InboxError || err instanceof MediaError)
    return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

const ACTION_LABEL: Record<KeywordAction, string> = {
  optout_marketing: 'opted out of promotions',
  optout_all: 'opted out of all WhatsApp messages',
  optin_marketing: 'subscribed again',
};

export async function simulateReplyAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  if (!sandboxChannelEnabled()) return { error: 'Test numbers are turned off on this server.' };
  const actor = await actorFor(slug);
  const values = {
    phone: String(form.get('phone') ?? ''),
    text: String(form.get('text') ?? ''),
    button: form.get('button') === 'on' ? 'on' : '',
  };
  const upload = form.get('file');
  const file =
    upload instanceof File && upload.size
      ? { bytes: new Uint8Array(await upload.arrayBuffer()), name: upload.name }
      : null;
  try {
    const r = await simulateSandboxReply(
      appPool(),
      actor,
      {
        phone: values.phone,
        text: values.text,
        button: values.button === 'on',
        file,
      },
      { hasher: identityHasher() },
    );
    revalidatePath(`/w/${slug}/inbox`);
    const who = r.contactId ? 'The contact' : 'Unknown number:';
    return {
      ok: true,
      values: {
        ...values,
        result: r.action
          ? r.consentChanged
            ? [
                `${who} ${ACTION_LABEL[r.action]}.`,
                r.journeysEnded
                  ? `${r.journeysEnded === 1 ? 'A running journey' : `${r.journeysEnded} running journeys`} ended.`
                  : '',
                r.confirmationQueued ? 'A confirmation reply goes out within a minute.' : '',
              ]
                .filter(Boolean)
                .join(' ')
            : `Keyword recognised; consent was already in that state.`
          : r.entryPoint
            ? [
                `Came from the link ${r.entryPoint.code}.`,
                r.entryPoint.created ? 'New contact added.' : '',
                r.entryPoint.optedIn
                  ? 'Subscribed to WhatsApp offers; a confirmation goes out within a minute.'
                  : '',
              ]
                .filter(Boolean)
                .join(' ')
            : file
              ? 'The customer’s file is in the chat.'
              : r.menu
                ? r.menu.kind === 'menu_sent'
                  ? 'The chat menu goes out within a minute.'
                  : 'Menu choice answered. The reply goes out within a minute.'
                : r.journey
                  ? `Answered a journey (${r.journey.choice.replace('_', ' ')}). It continues within a minute.`
                  : `Stored as ${r.intent.replace('_', ' ')}.`,
      },
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
}

export async function addKeywordAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    pattern: String(form.get('pattern') ?? ''),
    matchType: String(form.get('matchType') ?? 'exact'),
    action: String(form.get('action') ?? 'optout_marketing'),
  };
  try {
    await addKeywordRule(appPool(), actor, {
      pattern: values.pattern,
      matchType: values.matchType as KeywordMatch,
      action: values.action as KeywordAction,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}

export async function deleteKeywordAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await deleteKeywordRule(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}

export async function saveAutoRepliesAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values: Record<string, string> = { enabled: form.get('enabled') === 'on' ? 'on' : '' };
  for (const a of AUTO_REPLY_ACTIONS) values[a] = String(form.get(a) ?? '');
  try {
    await saveAutoReplies(appPool(), actor, {
      enabled: values.enabled === 'on',
      texts: Object.fromEntries(AUTO_REPLY_ACTIONS.map((a) => [a, values[a] ?? ''])),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true, values: { ...values, result: 'Saved.' } };
}

/** Shared inbox: a team member's reply inside the 24-hour window. */
export async function sendReplyAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  try {
    const actor = await actorFor(slug);
    await sendAgentReply(appPool(), actor, contactId, String(form.get('text') ?? ''));
    const saved = String(form.get('savedReplyId') ?? '');
    if (saved) await countSavedReplyUse(appPool(), actor, saved);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { text: String(form.get('text') ?? '') } };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}

/** Shared inbox: a photo, video, sticker or PDF (with an optional caption) inside the 24-hour window. */
export async function sendMediaAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const file = form.get('file');
  if (!(file instanceof File) || !file.size)
    return { error: 'Choose a photo, video, sticker or PDF to send.' };
  try {
    await sendAgentMedia(appPool(), await actorFor(slug), contactId, {
      bytes: new Uint8Array(await file.arrayBuffer()),
      name: file.name,
      caption: String(form.get('text') ?? ''),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}
