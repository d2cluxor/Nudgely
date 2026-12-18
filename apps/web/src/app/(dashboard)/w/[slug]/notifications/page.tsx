import type { Metadata } from 'next';
import { listNotifications, NOTIFICATION_PAGE } from '@nudgely/db';
import { markAllNotificationsReadAction, openNotificationAction } from '@/app/notification-actions';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { toFeed } from '@/lib/notification-feed';
import { TONE_DOT } from '@/lib/notification-style';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Notifications' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

export default async function NotificationsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const { unread, items } = await listNotifications(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    { limit: NOTIFICATION_PAGE },
  );
  const feed = toFeed(slug, items);
  return (
    <>
      <TopBar title="Notifications" />
      <main className="max-w-3xl space-y-4 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex-1 text-sm text-fg-muted">
            {unread ? `${unread >= 100 ? 'Over 99' : unread} unread. ` : 'All caught up. '}
            Only you see these. Showing the latest {NOTIFICATION_PAGE}.
          </p>
          {unread ? (
            <form action={markAllNotificationsReadAction.bind(null, slug)}>
              <button
                type="submit"
                className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
              >
                Mark all as read
              </button>
            </form>
          ) : null}
        </div>
        {feed.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface p-6 text-sm text-fg-muted">
            Nothing yet. Erasure requests, store problems and webhook problems will show up here for
            the people who need to act on them.
          </p>
        ) : (
          <ul
            aria-label="Notifications"
            className="divide-y divide-border rounded-lg border border-border"
          >
            {feed.map((item) => (
              <li key={item.id} className={item.read ? '' : 'bg-surface'}>
                <form
                  action={openNotificationAction.bind(null, slug, item.id, item.href)}
                  className="flex gap-3 p-4"
                >
                  <span
                    aria-hidden
                    className={`mt-1.5 size-2 shrink-0 rounded-full ${item.read ? 'bg-transparent' : TONE_DOT[item.tone]}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className={item.read ? '' : 'font-semibold'}>
                      {item.title}
                      {item.read ? null : <span className="sr-only"> (unread)</span>}
                    </p>
                    {item.body ? (
                      <p className="mt-0.5 text-sm break-words text-fg-muted">{item.body}</p>
                    ) : null}
                    <p className="mt-0.5 text-xs text-fg-subtle">
                      {dateFmt.format(new Date(item.createdAt))}
                    </p>
                  </div>
                  {item.href || !item.read ? (
                    <button
                      type="submit"
                      className="min-h-9 shrink-0 self-center rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
                    >
                      {item.href ? 'Open' : 'Mark as read'}
                    </button>
                  ) : null}
                </form>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
