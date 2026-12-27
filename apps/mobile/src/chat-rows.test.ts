import type { MobileChat, MobileMessage } from '@nudgely/core/mobile';
import { describe, expect, it } from 'vitest';
import { chatRows, composerBlock, mergeMessages, prependOlder } from './chat-rows';

const at = (d: number, h: number) => new Date(2026, 11, d, h).toISOString();
const ev = (id: string, d: number, h: number): MobileMessage => ({
  kind: 'event',
  id,
  at: at(d, h),
  text: id,
});

describe('mergeMessages', () => {
  it('keeps older pages and replaces the newest page', () => {
    const current = [ev('a', 20, 1), ev('b', 21, 1), ev('c', 22, 1)];
    const latest = [ev('b', 21, 1), ev('c', 22, 1), ev('d', 23, 1)];
    expect(mergeMessages(current, latest).map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('ignores an empty poll', () => {
    expect(mergeMessages([ev('a', 20, 1)], [])).toHaveLength(1);
  });
  it('prepends older without duplicates', () => {
    expect(
      prependOlder([ev('b', 21, 1)], [ev('a', 20, 1), ev('b', 21, 1)]).map((m) => m.id),
    ).toEqual(['a', 'b']);
  });
});

describe('chatRows', () => {
  it('adds day labels and reverses for an inverted list', () => {
    const now = new Date(2026, 11, 27, 12);
    const rows = chatRows([ev('a', 26, 9), ev('b', 26, 10), ev('c', 27, 9)], now);
    expect(rows.map((r) => (r.type === 'day' ? r.label : r.m.id))).toEqual([
      'c',
      'Today',
      'b',
      'a',
      'Yesterday',
    ]);
  });
});

describe('composerBlock', () => {
  const chat: MobileChat = {
    contact: { id: 'x', name: null, phone: null, optedOut: false },
    window: { open: true, endsAt: null },
    assignee: null,
    closed: false,
    messages: [],
    olderCursor: null,
    canReply: true,
  };
  it('allows replies in an open window', () => {
    expect(composerBlock(chat)).toBeNull();
  });
  it('explains why replies are off', () => {
    expect(composerBlock({ ...chat, window: { open: false, endsAt: null } })).toMatch(/24-hour/);
    expect(composerBlock({ ...chat, canReply: false })).toMatch(/role/);
    expect(composerBlock({ ...chat, contact: { ...chat.contact, optedOut: true } })).toMatch(
      /opted out/,
    );
  });
});
