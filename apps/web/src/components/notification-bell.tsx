'use client';

import { Bell } from 'lucide-react';
import Link from 'next/link';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState, useTransition } from 'react';
import {
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from '@/app/notification-actions';
import type { FeedItem } from '@/lib/notification-feed';
import { TONE_DOT, timeAgo } from '@/lib/notification-style';

const POLL_MS = 60_000;
/**
 * Top-bar bell (doc 09 §4.1, doc 03 F-16). Reads the workspace from the URL, so the many pages
 * that render the top bar need no extra props. Polls once a minute while the tab is visible.
 */
export function NotificationBell() {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params.slug === 'string' ? params.slug : null;
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [feed, setFeed] = useState<{ unread: number; items: FeedItem[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [, startTransition] = useTransition();
  const panelId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    if (!slug) return;
    try {
      const r = await fetch(`/w/${slug}/notifications/feed`, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      setFeed(await r.json());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [slug]);

  useEffect(() => {
    // Load on arrival and on each page change, then once a minute while the tab is visible.
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load, pathname]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!slug) return null;
  const unread = feed?.unread ?? 0;
  const label = unread
    ? `Notifications, ${unread >= 100 ? 'over 99' : unread} unread`
    : 'Notifications';

  const openItem = (item: FeedItem) => {
    setOpen(false);
    if (!item.read) {
      setFeed((f) =>
        f
          ? {
              unread: Math.max(0, f.unread - 1),
              items: f.items.map((x) => (x.id === item.id ? { ...x, read: true } : x)),
            }
          : f,
      );
      startTransition(() => markNotificationReadAction(slug, item.id));
    }
    if (item.href) router.push(item.href);
  };

  const markAll = () => {
    setFeed((f) => (f ? { unread: 0, items: f.items.map((x) => ({ ...x, read: true })) } : f));
    startTransition(async () => {
      await markAllNotificationsReadAction(slug);
      await load();
    });
  };

  return (
    <div ref={wrap} className="relative">
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((o) => !o);
          if (!open) void load();
        }}
        className="relative grid size-10 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
      >
        <Bell aria-hidden className="size-5" />
        {unread ? (
          <span
            aria-hidden
            className="absolute top-1 right-1 grid min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] leading-4 font-semibold text-white"
          >
            {unread >= 100 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          id={panelId}
          role="region"
          aria-label="Notifications"
          className="absolute right-0 z-20 mt-2 w-[min(24rem,calc(100vw-2rem))] rounded-lg border border-border bg-bg shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
            <h2 className="font-semibold">Notifications</h2>
            {unread ? (
              <button
                type="button"
                onClick={markAll}
                className="min-h-9 rounded-md px-2 text-sm font-medium text-primary hover:bg-surface-2"
              >
                Mark all as read
              </button>
            ) : null}
          </div>
          {failed && !feed ? (
            <p role="alert" className="p-4 text-sm text-danger">
              Couldn’t load notifications. Try again in a moment.
            </p>
          ) : !feed ? (
            <p className="p-4 text-sm text-fg-muted">Loading…</p>
          ) : feed.items.length === 0 ? (
            <p className="p-4 text-sm text-fg-muted">
              Nothing yet. You’ll see erasure requests, store and webhook problems here.
            </p>
          ) : (
            <ul className="max-h-[60vh] divide-y divide-border overflow-y-auto">
              {feed.items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => openItem(item)}
                    className={`flex w-full gap-3 px-4 py-3 text-left hover:bg-surface-2 ${item.read ? '' : 'bg-surface'}`}
                  >
                    <span
                      aria-hidden
                      className={`mt-1.5 size-2 shrink-0 rounded-full ${item.read ? 'bg-transparent' : TONE_DOT[item.tone]}`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className={`block text-sm ${item.read ? '' : 'font-semibold'}`}>
                        {item.title}
                        {item.read ? null : <span className="sr-only"> (unread)</span>}
                      </span>
                      {item.body ? (
                        <span className="mt-0.5 block text-sm break-words text-fg-muted">
                          {item.body}
                        </span>
                      ) : null}
                      <span className="mt-0.5 block text-xs text-fg-subtle">
                        {timeAgo(item.createdAt)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="border-t border-border px-4 py-2">
            <Link
              href={`/w/${slug}/notifications`}
              onClick={() => setOpen(false)}
              className="text-sm font-medium text-primary hover:underline"
            >
              See all notifications
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
