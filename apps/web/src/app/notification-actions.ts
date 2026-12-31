'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { markNotificationsRead } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { membershipUnlessViewAs } from '@/lib/session';

/**
 * The member, or null while Nudgely support views the brand (109): marking read is skipped
 * quietly then (no error, even read only), so the brand's own read state never changes.
 */
async function actorFor(slug: string) {
  const m = await membershipUnlessViewAs(slug);
  return m
    ? { workspaceId: m.membership.workspaceId, userId: m.user.id, role: m.membership.role }
    : null;
}

/** Marks one notification (when opened) or all of them as read. Only the member's own rows. */
export async function markNotificationReadAction(slug: string, id: string): Promise<void> {
  const actor = await actorFor(slug);
  if (actor) await markNotificationsRead(appPool(), actor, [id]);
}

export async function markAllNotificationsReadAction(slug: string): Promise<void> {
  const actor = await actorFor(slug);
  if (actor) await markNotificationsRead(appPool(), actor, 'all');
  revalidatePath(`/w/${slug}/notifications`);
}

/** For the notifications page (works without JavaScript): mark read, then go where it points. */
export async function openNotificationAction(
  slug: string,
  id: string,
  href: string | null,
): Promise<void> {
  const actor = await actorFor(slug);
  if (actor) await markNotificationsRead(appPool(), actor, [id]);
  revalidatePath(`/w/${slug}/notifications`);
  // Only ever a path inside this workspace.
  const prefix = `/w/${slug}/`;
  if (href && href.startsWith(prefix) && !href.startsWith(`${prefix}/`) && !href.includes('\\'))
    redirect(href);
}
