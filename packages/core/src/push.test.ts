import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PUSH_PREFS,
  deviceLabel,
  isAllowedPushEndpoint,
  messagePushPayload,
  messagePushRecipients,
  pushOutcome,
  pushPrefsFrom,
} from './push';

const c = (userId: string, prefs: Partial<typeof DEFAULT_PUSH_PREFS> = {}, available = true) => ({
  userId,
  prefs: { ...DEFAULT_PUSH_PREFS, ...prefs },
  available,
});

describe('push rules', () => {
  it('picks recipients by ownership, prefs and availability', () => {
    const team = [
      c('a'),
      c('b', {}, false),
      c('c', { all: true }),
      c('d', { unassigned: false }),
      c('e', { all: true, onlyWhenAvailable: false }, false),
    ];
    // Unassigned: available members who want unassigned chats, plus "all" (awake).
    expect(messagePushRecipients(team, null)).toEqual(['a', 'c', 'e']);
    // Assigned to b (away): b still hears about their own chat; c and e want all.
    expect(messagePushRecipients(team, 'b')).toEqual(['b', 'c', 'e']);
    expect(messagePushRecipients([c('a', { mine: false })], 'a')).toEqual([]);
  });

  it('only allows real push services', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QGx')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-pn1p.notify.windows.com/w/?token=x')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(
      true,
    );
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.test/x')).toBe(false);
    expect(isAllowedPushEndpoint('https://169.254.169.254/latest')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false);
    expect(isAllowedPushEndpoint('http://localhost:3998/push/1')).toBe(false);
    expect(isAllowedPushEndpoint('http://localhost:3998/push/1', ['http://localhost:3998'])).toBe(
      true,
    );
  });

  it('writes short notifications, hiding text unless asked', () => {
    const base = {
      slug: 'chai',
      brand: 'Chai Co',
      contactId: 'c1',
      contactName: 'Meera',
      count: 1,
      preview: 'Is the masala chai back in stock?',
      showPreview: false,
      unassigned: false,
    };
    expect(messagePushPayload(base)).toEqual({
      title: 'Meera · Chai Co',
      body: 'New message',
      url: '/w/chai/inbox?c=c1',
      tag: 'chat-c1',
    });
    expect(
      messagePushPayload({ ...base, showPreview: true, count: 3, unassigned: true }).body,
    ).toBe('(3) Is the masala chai back in stock? · nobody has this chat yet');
    expect(
      messagePushPayload({ ...base, contactName: null, kind: 'order', preview: null }).title,
    ).toBe('A customer · Chai Co');
    expect(messagePushPayload({ ...base, kind: 'order', preview: null }).body).toBe('Sent a cart');
  });

  it('reads outcomes, device names and stored prefs', () => {
    expect([201, 410, 404, 429, 503, 403, 413].map(pushOutcome)).toEqual([
      'ok',
      'gone',
      'gone',
      'retry',
      'retry',
      'drop',
      'drop',
    ]);
    expect(
      deviceLabel(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      ),
    ).toBe('Chrome on Android');
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(
      deviceLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('Edge on Windows');
    expect(pushPrefsFrom({ all: true, showPreview: 'yes' })).toEqual({
      ...DEFAULT_PUSH_PREFS,
      all: true,
    });
  });
});
