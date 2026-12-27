/** Pure helpers for the chat screen. Unit tested. */
import type { MobileChat, MobileMessage } from '@nudgely/core/mobile';
import { formatDayLabel, sameDay } from './format';

export type ChatRow =
  { type: 'day'; key: string; label: string } | { type: 'msg'; key: string; m: MobileMessage };

/**
 * Keeps older pages already loaded and replaces the latest page with fresh data (the poll
 * returns only the newest page).
 */
export function mergeMessages(current: MobileMessage[], latest: MobileMessage[]): MobileMessage[] {
  if (latest.length === 0) return current;
  const ids = new Set(latest.map((m) => m.id));
  const first = latest[0]!.at;
  const keep = current.filter((m) => !ids.has(m.id) && m.at < first);
  return [...keep, ...latest];
}

/** Adds older messages (from ?before=) in front, without duplicates. */
export function prependOlder(current: MobileMessage[], older: MobileMessage[]): MobileMessage[] {
  const ids = new Set(current.map((m) => m.id));
  return [...older.filter((m) => !ids.has(m.id)), ...current];
}

/** Rows for an inverted list: newest first, with a day label above each day's first message. */
export function chatRows(messages: MobileMessage[], now: Date = new Date()): ChatRow[] {
  const rows: ChatRow[] = [];
  let prev: string | null = null;
  for (const m of messages) {
    if (!prev || !sameDay(prev, m.at)) {
      rows.push({ type: 'day', key: `day-${m.at}`, label: formatDayLabel(m.at, now) });
    }
    rows.push({ type: 'msg', key: m.id, m });
    prev = m.at;
  }
  return rows.reverse();
}

/** Why the reply box is off, in plain words; null when the user can reply. */
export function composerBlock(chat: MobileChat): string | null {
  if (chat.contact.optedOut) return 'This customer has opted out of messages, so you cannot reply.';
  if (!chat.canReply) return 'Your role can read chats but not reply. You can still add notes.';
  if (!chat.window.open) {
    return 'The 24-hour reply window has closed. You can reply once the customer messages again, or send a template from the web app.';
  }
  return null;
}
