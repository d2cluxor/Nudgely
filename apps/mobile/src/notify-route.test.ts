import { describe, expect, it } from 'vitest';
import { expoPushMessage } from '@nudgely/core/mobile';
import { notificationTarget, routeForTarget } from './notify-route';

const id = '0b7c2a8e-1f7e-4c0f-9d0a-3c1b2a4d5e6f';

describe('notificationTarget', () => {
  it('reads slug and contact', () => {
    const t = notificationTarget({
      slug: 'acme',
      contactId: id,
      url: '/w/acme/inbox',
      kind: 'message',
    });
    expect(t).toEqual({ slug: 'acme', contactId: id });
    expect(routeForTarget(t!)).toBe(`/chat/${id}`);
  });
  it('goes to the inbox without a contact', () => {
    const t = notificationTarget({ slug: 'acme', contactId: null });
    expect(routeForTarget(t!)).toBe('/inbox');
  });
  it('works with what the server sends', () => {
    const m = expoPushMessage('ExponentPushToken[abcdefghijkl]', {
      title: 'New message',
      body: 'Hi',
      url: `/w/acme/inbox?c=${id}`,
    });
    expect(notificationTarget(m.data)).toEqual({ slug: 'acme', contactId: id });
  });
  it('falls back on the url', () => {
    expect(notificationTarget({ url: `/w/shop-1/inbox?c=${id}` })).toEqual({
      slug: 'shop-1',
      contactId: id,
    });
  });
  it('rejects junk', () => {
    expect(notificationTarget(null)).toBeNull();
    expect(notificationTarget({ slug: '../x' })).toBeNull();
    expect(notificationTarget({ slug: 'acme', contactId: 'not-an-id' })).toEqual({
      slug: 'acme',
      contactId: null,
    });
  });
});
