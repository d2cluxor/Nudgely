'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { markNotificationsRead } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

/** Marks one notification (when opened) or all of them as read. Only the member's own rows. */
export async function markNotificationReadAction(slug: string, id: string): Promise<void> {
  await markNotificationsRead(appPool(), await actorFor(slug), [id]);
}

export async function markAllNotificationsReadAction(slug: string): Promise<void> {
  await markNotificationsRead(appPool(), await actorFor(slug), 'all');
  revalidatePath(`/w/${slug}/notifications`);
}

/** For the notifications page (works without JavaScript): mark read, then go where it points. */
export async function openNotificationAction(
  slug: string,
  id: string,
  href: string | null,
): Promise<void> {
  await markNotificationsRead(appPool(), await actorFor(slug), [id]);
  revalidatePath(`/w/${slug}/notifications`);
  // Only ever a path inside this workspace.
  const prefix = `/w/${slug}/`;
  if (href && href.startsWith(prefix) && !href.startsWith(`${prefix}/`) && !href.includes('\\'))
    redirect(href);
}
