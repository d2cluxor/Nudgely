'use server';

import { revalidatePath } from 'next/cache';
import { MENU_ACTIONS, type MenuAction } from '@nudgely/core';
import { ChatMenuError, InboxError, saveChatMenu, sendChatMenu } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireNoSendDuringViewAs, verificationBlock } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export type MenuFormState = { error?: string; ok?: boolean };

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

/** Settings → Chat menu. Items arrive as item_<n>_title / _description / _action / _reply. */
export async function saveChatMenuAction(
  slug: string,
  _prev: MenuFormState,
  form: FormData,
): Promise<MenuFormState> {
  const items: Array<Record<string, string>> = [];
  for (let i = 0; i < 10; i++) {
    const title = str(form, `item_${i}_title`);
    if (!title) continue;
    const action = str(form, `item_${i}_action`) as MenuAction;
    items.push({
      id: str(form, `item_${i}_id`) || `item${i + 1}`,
      title,
      description: str(form, `item_${i}_description`),
      action: MENU_ACTIONS.includes(action) ? action : 'reply',
      reply: str(form, `item_${i}_reply`),
    });
  }
  const input = {
    enabled: form.get('enabled') === 'on',
    greeting: str(form, 'greeting'),
    buttonLabel: str(form, 'buttonLabel'),
    triggers: str(form, 'triggers').split(','),
    items,
    returnsText: str(form, 'returnsText'),
    humanText: str(form, 'humanText'),
    noOrderText: str(form, 'noOrderText'),
  };
  try {
    await saveChatMenu(appPool(), await actorFor(slug), input);
  } catch (err) {
    if (err instanceof ChatMenuError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Your role cannot change this.' };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/chat-menu`);
  return { ok: true };
}

/** Inbox: send the menu to the open chat. */
export async function sendChatMenuAction(slug: string, contactId: string): Promise<void> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  if (await verificationBlock(slug)) return;
  try {
    await sendChatMenu(appPool(), await actorFor(slug), contactId);
  } catch (err) {
    if (!(err instanceof InboxError)) throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
}
