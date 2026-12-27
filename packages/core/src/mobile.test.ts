import { describe, expect, it } from 'vitest';
import {
  expoPushMessage,
  formatPairCode,
  isExpoPushToken,
  normalizePairCode,
  normalizeServerUrl,
  pairCodeFromBytes,
  pairLink,
  parseMobileToken,
  parsePairLink,
} from './mobile';

describe('phone app helpers', () => {
  it('makes, formats and reads pairing codes', () => {
    const code = pairCodeFromBytes(new Uint8Array([0, 1, 31, 32, 255, 100, 7, 8]));
    expect(code).toBe('01Z0Z478');
    expect(formatPairCode(code)).toBe('01Z0-Z478');
    expect(normalizePairCode('01z0-z478')).toBe(code);
    expect(normalizePairCode('oiz0 z478')).toBe('01Z0Z478');
    expect(normalizePairCode('ABCD-EFG')).toBeNull();
    expect(normalizePairCode('ABCD-EFGU')).toBeNull();
  });

  it('builds and parses the QR link, refusing unsafe servers', () => {
    const link = pairLink('https://app.nudgely.in/', 'AB12CD34');
    expect(link).toBe('nudgely://pair?server=https%3A%2F%2Fapp.nudgely.in&code=AB12CD34');
    expect(parsePairLink(link)).toEqual({ server: 'https://app.nudgely.in', code: 'AB12CD34' });
    expect(parsePairLink('https://evil.test/?code=AB12CD34')).toBeNull();
    expect(parsePairLink('nudgely://pair?server=http%3A%2F%2Fevil.test&code=AB12CD34')).toBeNull();
    expect(normalizeServerUrl('app.nudgely.in')).toBe('https://app.nudgely.in');
    expect(normalizeServerUrl('http://192.168.1.20:3000/')).toBe('http://192.168.1.20:3000');
    expect(normalizeServerUrl('https://user:pw@x.test')).toBeNull();
  });

  it('reads tokens and Expo push tokens', () => {
    const t = `nmt_${'a'.repeat(43)}`;
    expect(parseMobileToken(`Bearer ${t}`)).toBe(t);
    expect(parseMobileToken(`Bearer pk_live_x`)).toBeNull();
    expect(isExpoPushToken('ExponentPushToken[abcdefghijklmnopqrstuv]')).toBe(true);
    expect(isExpoPushToken('https://fcm.googleapis.com/x')).toBe(false);
  });

  it('turns a web push payload into an Expo message that opens the chat', () => {
    const cid = '0193a4b2-1111-7222-8333-444455556666';
    const m = expoPushMessage('ExponentPushToken[abcdefghijklmn]', {
      title: 'Asha',
      body: 'Hi',
      url: `/w/chai-co/inbox?c=${cid}`,
      tag: `chat-${cid}`,
    });
    expect(m.data).toEqual({
      slug: 'chai-co',
      contactId: cid,
      url: `/w/chai-co/inbox?c=${cid}`,
      kind: 'message',
    });
    expect(m.channelId).toBe('messages');
    expect(
      expoPushMessage('x', {
        title: 'Call',
        body: '',
        url: `/w/chai-co/inbox?c=${cid}`,
        tag: `call-${cid}`,
      }).channelId,
    ).toBe('calls');
  });
});
