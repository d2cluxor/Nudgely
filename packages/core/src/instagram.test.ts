import { describe, expect, it } from 'vitest';
import {
  canPrivateReply,
  cleanCommentRule,
  describeCommentRule,
  fillCommentReply,
  instagramReplyWindow,
  instagramTextBytes,
  matchCommentRule,
  parseInstagramSlice,
  routeInstagramWebhook,
  type CommentRule,
} from './instagram';

const ACC = '17841400000000001';
const webhook = {
  object: 'instagram',
  entry: [
    {
      id: ACC,
      time: 1767225600,
      messaging: [
        {
          sender: { id: '900001' },
          recipient: { id: ACC },
          timestamp: 1767225600000,
          message: { mid: 'm1', text: 'Hi, is this in stock?' },
        },
        {
          sender: { id: ACC },
          recipient: { id: '900001' },
          timestamp: 1767225601000,
          message: { mid: 'm2', text: 'Yes!', is_echo: true },
        },
        {
          sender: { id: '900001' },
          recipient: { id: ACC },
          timestamp: 1767225602000,
          read: { mid: 'm2' },
        },
        {
          sender: { id: '900002' },
          recipient: { id: ACC },
          timestamp: 1767225603000,
          message: {
            mid: 'm3',
            attachments: [{ type: 'image', payload: { url: 'https://x/y.jpg' } }],
          },
        },
      ],
      changes: [
        {
          field: 'comments',
          value: {
            id: 'c1',
            text: 'PRICE please 🙏',
            from: { id: '900003', username: 'aanya' },
            media: { id: '18000000001', media_product_type: 'REELS' },
          },
        },
        {
          field: 'comments',
          value: {
            id: 'c2',
            text: 'Thanks!',
            from: { id: ACC, username: 'brand' },
            media: { id: '18000000001' },
          },
        },
      ],
    },
  ],
};

describe('instagram webhooks', () => {
  it('splits a batch into one slice per event', () => {
    const s = routeInstagramWebhook(webhook);
    expect(s.map((x) => x.dedupeKey)).toEqual([
      'ig:msg:m1',
      'ig:msg:m2',
      'ig:read:m2',
      'ig:msg:m3',
      'ig:comment:c1',
      'ig:comment:c2',
    ]);
    expect(new Set(s.map((x) => x.externalAccountId))).toEqual(new Set([ACC]));
    expect(routeInstagramWebhook({ object: 'whatsapp_business_account', entry: [] })).toEqual([]);
  });

  it('parses messages, echoes, attachments and comments', () => {
    const s = routeInstagramWebhook(webhook).map((x) => parseInstagramSlice(x.slice, ACC));
    expect(s[0]).toMatchObject({
      kind: 'message',
      from: '900001',
      mid: 'm1',
      text: 'Hi, is this in stock?',
    });
    expect(s[1]).toMatchObject({ kind: 'echo', to: '900001', text: 'Yes!' });
    expect(s[2]).toMatchObject({ kind: 'read', from: '900001' });
    expect(s[3]).toMatchObject({
      kind: 'message',
      text: null,
      attachments: [{ type: 'image', url: 'https://x/y.jpg' }],
    });
    expect(s[4]).toMatchObject({
      kind: 'comment',
      commentId: 'c1',
      from: '900003',
      username: 'aanya',
      mediaId: '18000000001',
      mediaType: 'REELS',
    });
    expect(s[5]).toEqual({ kind: 'ignore', reason: 'own_comment' });
    expect((s[4] as { at: Date }).at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('instagram windows', () => {
  const now = new Date('2026-01-10T12:00:00Z');
  it('24 hours for anyone, 7 days for a person on the team', () => {
    expect(instagramReplyWindow(new Date('2026-01-10T00:00:00Z'), now)).toMatchObject({
      open: true,
      humanAgent: false,
    });
    expect(instagramReplyWindow(new Date('2026-01-07T00:00:00Z'), now)).toMatchObject({
      open: true,
      humanAgent: true,
    });
    expect(instagramReplyWindow(new Date('2026-01-01T00:00:00Z'), now)).toMatchObject({
      open: false,
    });
    expect(instagramReplyWindow(null, now).open).toBe(false);
  });
  it('one private reply within 7 days of the comment', () => {
    expect(canPrivateReply(new Date('2026-01-05T00:00:00Z'), false, now)).toBe(true);
    expect(canPrivateReply(new Date('2026-01-02T00:00:00Z'), false, now)).toBe(false);
    expect(canPrivateReply(new Date('2026-01-10T10:00:00Z'), true, now)).toBe(false);
  });
});

describe('comment rules', () => {
  const base = (r: Partial<CommentRule>): CommentRule => ({
    id: 'r',
    name: 'r',
    active: true,
    match: 'keyword',
    keywords: [],
    mediaIds: [],
    dmText: 'hi',
    buttonTitle: null,
    buttonUrl: null,
    publicReplies: [],
    ...r,
  });
  const rules = [
    base({ id: 'off', keywords: ['price'], active: false }),
    base({ id: 'reel', keywords: ['link'], mediaIds: ['18000000002'] }),
    base({ id: 'price', keywords: ['price', 'kitna', '💰'] }),
    base({ id: 'all', match: 'any', mediaIds: ['18000000009'] }),
  ];
  it('matches whole words, any case, emoji, and post filters', () => {
    expect(matchCommentRule(rules, { text: 'PRICE?', mediaId: '1' })?.id).toBe('price');
    expect(matchCommentRule(rules, { text: 'Kitna hai bhai', mediaId: '1' })?.id).toBe('price');
    expect(matchCommentRule(rules, { text: 'how much 💰💰', mediaId: '1' })?.id).toBe('price');
    expect(matchCommentRule(rules, { text: 'priceless', mediaId: '1' })).toBeNull();
    expect(matchCommentRule(rules, { text: 'link pls', mediaId: '1' })).toBeNull();
    expect(matchCommentRule(rules, { text: 'link pls', mediaId: '18000000002' })?.id).toBe('reel');
    expect(matchCommentRule(rules, { text: 'wow', mediaId: '18000000009' })?.id).toBe('all');
    expect(matchCommentRule(rules, { text: 'price', mediaId: '1', parentId: 'c0' })).toBeNull();
  });
  it('counts the DM limit in UTF-8 bytes, as Instagram does', () => {
    expect(instagramTextBytes('abc')).toBe(3);
    expect(instagramTextBytes('नमस्ते')).toBe(18);
    const rule = { name: 'P', keywords: ['a'] };
    expect(cleanCommentRule({ ...rule, dmText: 'a'.repeat(1000) })).toMatchObject({ ok: true });
    expect(cleanCommentRule({ ...rule, dmText: 'a'.repeat(1001) })).toMatchObject({ ok: false });
    // 400 Hindi letters are 1200 bytes: fewer than 1000 characters but over Instagram's limit.
    expect(cleanCommentRule({ ...rule, dmText: 'क'.repeat(400) })).toMatchObject({ ok: false });
  });
  it('cleans rules from a form', () => {
    expect(cleanCommentRule({ name: '', dmText: 'x' })).toMatchObject({ ok: false });
    expect(cleanCommentRule({ name: 'Price', keywords: [], dmText: 'x' })).toMatchObject({
      ok: false,
    });
    expect(
      cleanCommentRule({ name: 'Price', keywords: ['a'], dmText: 'x', buttonTitle: 'Shop' }),
    ).toMatchObject({ ok: false });
    expect(
      cleanCommentRule({ name: 'P', keywords: ['a'], dmText: 'x', mediaIds: ['abc'] }),
    ).toMatchObject({ ok: false });
    const ok = cleanCommentRule({
      name: ' Price ',
      keywords: [' price ', 'price', 'Link'],
      dmText: 'Here it is',
      buttonTitle: 'Shop',
      buttonUrl: 'https://shop.in/p',
      publicReplies: ['Sent you a DM {{username}}!', ''],
    });
    expect(ok).toMatchObject({
      ok: true,
      rule: {
        name: 'Price',
        keywords: ['price', 'Link'],
        publicReplies: ['Sent you a DM {{username}}!'],
      },
    });
    expect(
      describeCommentRule({ match: 'keyword', keywords: ['price', 'link'], mediaIds: ['1', '2'] }),
    ).toBe('Comments with “price” or “link” on 2 posts');
    expect(fillCommentReply('Check your DMs {{ username }}', { username: 'aanya' })).toBe(
      'Check your DMs @aanya',
    );
  });
});
