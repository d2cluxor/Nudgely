import { describe, expect, it } from 'vitest';
import { ROUTE_HANDLER_PATH } from './security-headers';
import {
  VIEW_AS_DIGEST,
  VIEW_AS_LIVE_PUBLISH_NOTE,
  VIEW_AS_NO_SEND_MESSAGE,
  ViewAsBlockedError,
  ViewAsSendBlockedError,
  inboxAccess,
  inboxHiddenText,
  viewAsBlocksLiveJourneyChange,
  isActionRequest,
  maskChatRows,
  minutesLeft,
  viewAsBannerText,
  viewAsErrorKind,
  viewAsRole,
} from './view-as';
import { can } from '@nudgely/core';

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

describe('view as brand helpers', () => {
  it('read only maps to analyst (masked, cannot send); make changes to admin', () => {
    expect(viewAsRole('read')).toBe('analyst');
    expect(viewAsRole('write')).toBe('admin');
  });

  it('spots server actions with and without JavaScript', () => {
    expect(isActionRequest(headers({ 'next-action': 'abc123' }))).toBe(true);
    expect(isActionRequest(headers({ 'content-type': 'multipart/form-data; boundary=x' }))).toBe(
      true,
    );
    expect(isActionRequest(headers({ 'content-type': 'application/x-www-form-urlencoded' }))).toBe(
      true,
    );
    expect(isActionRequest(headers({ accept: 'text/html' }))).toBe(false);
  });

  it('counts minutes down and words the banner', () => {
    const now = Date.parse('2026-12-30T10:00:00Z');
    expect(minutesLeft('2026-12-30T10:23:10Z', now)).toBe(24);
    expect(minutesLeft('2026-12-30T09:59:00Z', now)).toBe(0);
    expect(viewAsBannerText('Ghee Co', 'read', '2026-12-30T10:24:00Z', now)).toBe(
      'Viewing as Ghee Co — read only — ends in 24 min',
    );
    expect(viewAsBannerText('Ghee Co', 'write', '2026-12-30T09:00:00Z', now)).toBe(
      'Viewing as Ghee Co — can make changes — ending now',
    );
  });

  it('downloads and exports are route handlers, so they never get a page path (no view-as)', () => {
    for (const p of [
      '/w/ghee/audience/exports/1',
      '/w/ghee/audience/c1/export',
      '/w/ghee/settings/billing/return',
      '/w/ghee/templates/forms/f1/responses/csv',
    ])
      expect(ROUTE_HANDLER_PATH.test(p), p).toBe(true);
    expect(ROUTE_HANDLER_PATH.test('/w/ghee/campaigns')).toBe(false);
  });

  it('inbox: members use their role; support only with the brand switch, read only, masked by default', () => {
    expect(inboxAccess(undefined)).toEqual({ kind: 'member' });
    expect(inboxAccess({ inbox: false, inboxContacts: true, staffInbox: true })).toEqual({
      kind: 'hidden',
      reason: 'brand',
    });
    const masked = inboxAccess({ inbox: true, inboxContacts: false, staffInbox: true });
    expect(masked).toMatchObject({ kind: 'support', maskContacts: true, profileRole: 'analyst' });
    if (masked.kind !== 'support') throw new Error('expected support');
    // Reads chats (customers' messages show), can never reply, note, assign or send.
    expect(can(masked.readRole, 'timeline.read')).toBe(true);
    for (const p of [
      'inbox.reply',
      'campaigns.send',
      'members.manage',
      'workspace.settings.edit',
    ] as const)
      expect(can(masked.uiRole, p), p).toBe(false);
    expect(can(masked.profileRole, 'contacts.read_pii')).toBe(false);
    const shown = inboxAccess({ inbox: true, inboxContacts: true, staffInbox: true });
    expect(shown).toMatchObject({ kind: 'support', maskContacts: false });
    if (shown.kind === 'support') expect(can(shown.profileRole, 'contacts.read_pii')).toBe(true);
  });

  it('inbox (113): sales staff never open brand chats, even when the brand allows support', () => {
    expect(inboxAccess({ inbox: true, inboxContacts: true, staffInbox: false })).toEqual({
      kind: 'hidden',
      reason: 'staff_level',
    });
    // The brand switch is checked first: off reads as the brand's choice for everyone.
    expect(inboxAccess({ inbox: false, inboxContacts: false, staffInbox: false })).toEqual({
      kind: 'hidden',
      reason: 'brand',
    });
    expect(inboxHiddenText('staff_level')).toBe("Sales staff can't open brand chats.");
    expect(inboxHiddenText('brand')).toMatch(/has not let Nudgely support read its inbox/);
  });

  it('live journeys (113): view-as keeps changes as a draft; the brand publishes', () => {
    const viewAs = { mode: 'write' as const };
    expect(viewAsBlocksLiveJourneyChange(viewAs, 'active')).toBe(true);
    for (const status of ['paused', 'draft', 'archived', null, undefined])
      expect(viewAsBlocksLiveJourneyChange(viewAs, status), String(status)).toBe(false);
    expect(viewAsBlocksLiveJourneyChange(undefined, 'active')).toBe(false);
    expect(viewAsBlocksLiveJourneyChange(null, 'active')).toBe(false);
    expect(VIEW_AS_LIVE_PUBLISH_NOTE).toBe("Saved as a draft. The brand's team publishes it.");
    expect(new ViewAsSendBlockedError().message).toBe(VIEW_AS_NO_SEND_MESSAGE);
    expect(VIEW_AS_NO_SEND_MESSAGE).toMatch(/^Staff can't start sending for a brand/);
  });

  it('masks chat-list numbers and emails only when asked', () => {
    const rows = [
      { contactId: 'a', phone: '+919876543210', email: 'asha@example.test' },
      { contactId: 'b', phone: null },
    ];
    expect(maskChatRows(rows, false)).toBe(rows);
    expect(maskChatRows(rows, true)).toEqual([
      { contactId: 'a', phone: '•••• 3210', email: 'a•••@example.test' },
      { contactId: 'b', phone: null },
    ]);
  });

  it('view-as errors carry digests the brand error page can read in production', () => {
    expect(new ViewAsBlockedError().digest).toBe(VIEW_AS_DIGEST.blocked);
    const send = new ViewAsSendBlockedError();
    expect(send.digest).toBe(VIEW_AS_DIGEST.noSend);
    expect(send.name).toBe('ViewAsBlocked');
    expect(send.message).toMatch(/Staff can't start sending for a brand/);
  });

  it('picks the friendly card: read only, no sending, blocked, or the normal error page', () => {
    const prod = (digest: string) => ({ message: 'An error occurred', digest });
    expect(viewAsErrorKind(prod('123'), null)).toBeNull();
    expect(viewAsErrorKind(prod(VIEW_AS_DIGEST.noSend), null)).toBeNull();
    // Read only: any error is most likely a refused change.
    expect(viewAsErrorKind(prod('123'), 'read')).toBe('read_only');
    expect(viewAsErrorKind(prod(VIEW_AS_DIGEST.noSend), 'write')).toBe('no_send');
    expect(viewAsErrorKind({ code: 'NV003' }, 'write')).toBe('no_send');
    expect(viewAsErrorKind(prod(VIEW_AS_DIGEST.blocked), 'write')).toBe('blocked');
    expect(viewAsErrorKind({ message: 'view_as_blocked' }, 'write')).toBe('blocked');
    // A real bug in make-changes mode still shows the normal error page.
    expect(viewAsErrorKind(prod('123'), 'write')).toBeNull();
    expect(viewAsErrorKind(new ViewAsSendBlockedError(), 'write')).toBe('no_send');
  });
});
