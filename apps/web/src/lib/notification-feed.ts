import { describeNotification, type NotificationView } from '@nudgely/core';
import type { NotificationRow } from '@nudgely/db';

export interface FeedItem extends Omit<NotificationView, 'href'> {
  id: string;
  href: string | null;
  createdAt: string;
  read: boolean;
}

/** Notification rows as the bell and the notifications page show them. */
export function toFeed(slug: string, rows: NotificationRow[]): FeedItem[] {
  return rows.map((r) => {
    const v = describeNotification(r.type, r.payload ?? {});
    return {
      ...v,
      id: r.id,
      href: v.href ? `/w/${slug}${v.href}` : null,
      createdAt: r.createdAt.toISOString(),
      read: r.readAt !== null,
    };
  });
}
