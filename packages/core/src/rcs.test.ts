import { describe, expect, it } from 'vitest';
import {
  cleanRcsCard,
  fillRcsCard,
  isRcsOptOut,
  parseRbmPayload,
  rbmAgentMessage,
  sampleRcsCard,
} from './rcs';

const card = {
  title: 'Your order {{order_name}} is on its way',
  description: 'Hi {{first_name}}, it reaches you in 2–3 days.',
  imageUrl: 'https://cdn.example/parcel.jpg',
  imageHeight: 'TALL',
  buttons: [
    { kind: 'url', text: 'Track order', url: '{{tracking_url}}' },
    { kind: 'reply', text: 'Talk to us' },
  ],
};

describe('RCS cards', () => {
  it('validates title, buttons and links', () => {
    expect(cleanRcsCard(card).ok).toBe(true);
    expect(cleanRcsCard({ ...card, title: '' })).toMatchObject({ ok: false });
    expect(cleanRcsCard({ ...card, title: 'Hi {{nickname}}' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('nickname'),
    });
    expect(cleanRcsCard({ ...card, imageUrl: 'http://x/y.jpg' })).toMatchObject({ ok: false });
    expect(
      cleanRcsCard({ ...card, buttons: [{ kind: 'url', text: 'Go', url: '{{first_name}}' }] }),
    ).toMatchObject({ ok: false });
    expect(
      cleanRcsCard({ ...card, buttons: [{ kind: 'reply', text: 'x'.repeat(26) }] }),
    ).toMatchObject({ ok: false });
    expect(
      cleanRcsCard({ ...card, buttons: Array(5).fill({ kind: 'reply', text: 'a' }) }),
    ).toMatchObject({ ok: false });
  });

  it('fills fields and drops link buttons without a link', () => {
    const c = cleanRcsCard(card);
    if (!c.ok) throw new Error();
    const f = fillRcsCard(c.value, { order_name: '#12', first_name: 'Asha' });
    expect(f.card.title).toBe('Your order #12 is on its way');
    expect(f.card.buttons.map((b) => b.text)).toEqual(['Talk to us']);
    expect(sampleRcsCard(c.value).buttons).toHaveLength(2);
  });

  it('builds the RBM message', () => {
    const c = cleanRcsCard(card);
    if (!c.ok) throw new Error();
    const m = rbmAgentMessage(
      { card: sampleRcsCard(c.value) },
      { purpose: 'transactional', ttlSeconds: 300 },
    ) as unknown as {
      messageTrafficType: string;
      ttl: string;
      contentMessage: {
        richCard: {
          standaloneCard: {
            cardContent: {
              media: unknown;
              suggestions: Array<{ action: { openUrlAction: { url: string } }; reply: unknown }>;
            };
          };
        };
      };
    };
    expect(m.messageTrafficType).toBe('TRANSACTION');
    expect(m.ttl).toBe('300s');
    const cc = m.contentMessage.richCard.standaloneCard.cardContent;
    expect(cc.media).toEqual({
      height: 'TALL',
      contentInfo: { fileUrl: 'https://cdn.example/parcel.jpg', forceRefresh: false },
    });
    expect(cc.suggestions[0]!.action.openUrlAction.url).toBe('https://track.example/AB12');
    expect(cc.suggestions[1]!.reply).toEqual({
      text: 'Talk to us',
      postbackData: 'nudgely:1:talk_to_us',
    });
    expect(rbmAgentMessage({ text: 'hi' }, { purpose: 'marketing', ttlSeconds: 1 })).toEqual({
      messageTrafficType: 'PROMOTION',
      ttl: '6s',
      contentMessage: { text: 'hi' },
    });
  });

  it('reads webhook payloads', () => {
    expect(
      parseRbmPayload({
        agentId: 'a@rbm.goog',
        senderPhoneNumber: '+919800000001',
        eventType: 'DELIVERED',
        eventId: 'e1',
        messageId: 'm1',
        sendTime: '2026-12-26T10:00:00Z',
      }),
    ).toMatchObject({ kind: 'status', status: 'delivered', messageId: 'm1', eventId: 'e1' });
    expect(
      parseRbmPayload({
        agentId: 'a@rbm.goog',
        phoneNumber: '+919800000001',
        eventType: 'TTL_EXPIRATION_REVOKED',
        messageId: 'm1',
      }),
    ).toMatchObject({ kind: 'status', status: 'revoked', phone: '+919800000001' });
    expect(
      parseRbmPayload({ agentId: 'a@rbm.goog', eventType: 'IS_TYPING', messageId: 'm1' }),
    ).toMatchObject({ kind: 'ignored' });
    expect(
      parseRbmPayload({
        agentId: 'a@rbm.goog',
        senderPhoneNumber: '+91',
        messageId: 'u1',
        suggestionResponse: { postbackData: 'nudgely:1:talk', text: 'Talk' },
      }),
    ).toMatchObject({ kind: 'reply', postback: 'nudgely:1:talk' });
    expect(
      parseRbmPayload({
        agentId: 'a@rbm.goog',
        senderPhoneNumber: '+919876543210',
        eventType: 'UNSUBSCRIBE',
        eventId: 'e9',
        messageId: 'm1',
      }),
    ).toMatchObject({ kind: 'unsubscribe', phone: '+919876543210', eventId: 'e9' });
    expect(
      parseRbmPayload({ agentId: 'a@rbm.goog', eventType: 'SUBSCRIBE', messageId: 'm1' }),
    ).toMatchObject({ kind: 'ignored' });
    expect(parseRbmPayload({ agentId: 'a@rbm.goog', messageId: 'u2', text: 'STOP' })).toMatchObject(
      { kind: 'reply', text: 'STOP' },
    );
    expect(isRcsOptOut(' Stop ')).toBe(true);
    expect(isRcsOptOut('stop sending the wrong size')).toBe(false);
  });
});
