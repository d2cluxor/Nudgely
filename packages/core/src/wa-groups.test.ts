import { describe, expect, it } from 'vitest';
import { parseMetaSlice, routeMetaWebhook } from './meta-whatsapp';
import {
  checkGroupPicture,
  checkGroupPost,
  extractUrls,
  groupWindowEndsAt,
  inviteOverrides,
  isGroupSlice,
  jpegSize,
  membersSeries,
  parseGroupSlice,
  participantKey,
  replaceUrls,
  shortLinkSlugOf,
  validateGroupInput,
  GROUP_SUBJECT_MAX,
} from './wa-groups';

/** A minimal JPEG header: SOI, APP0, SOF0 with the given size. */
function jpeg(w: number, h: number, pad = 0): Uint8Array {
  const app0 = [
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ];
  const sof = [
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    h >> 8,
    h & 255,
    w >> 8,
    w & 255,
    0x03,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9, ...new Array(pad).fill(0)]);
}

const wrap = (field: string, value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '1111111111',
      time: 1767139200,
      changes: [
        {
          field,
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: '2222222222' },
            ...value,
          },
        },
      ],
    },
  ],
});

describe('validateGroupInput', () => {
  it('trims, defaults and checks limits', () => {
    const ok = validateGroupInput({
      purpose: 'vip',
      subject: '  VIP   Club ',
      description: ' Hi \r\n there ',
    });
    expect(ok).toEqual({
      ok: true,
      value: {
        purpose: 'vip',
        subject: 'VIP Club',
        description: 'Hi \n there',
        joinApprovalMode: 'auto_approve',
      },
    });
    expect(
      validateGroupInput({ purpose: 'vip', subject: 'x', joinApprovalMode: 'approval_required' })
        .ok,
    ).toBe(true);
    expect(validateGroupInput({ purpose: 'nope', subject: 'x' }).ok).toBe(false);
    expect(validateGroupInput({ purpose: 'vip', subject: '   ' }).ok).toBe(false);
    expect(
      validateGroupInput({ purpose: 'vip', subject: 'a'.repeat(GROUP_SUBJECT_MAX + 1) }).ok,
    ).toBe(false);
    expect(
      validateGroupInput({ purpose: 'vip', subject: 'ok', description: 'a'.repeat(2049) }).ok,
    ).toBe(false);
    expect(validateGroupInput({ purpose: 'vip', subject: 'bad\u0007' }).ok).toBe(false);
  });
});

describe('group picture', () => {
  it('reads JPEG size and applies Meta rules', () => {
    expect(jpegSize(jpeg(640, 480))).toEqual({ width: 640, height: 480 });
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(checkGroupPicture(jpeg(512, 512))).toEqual({ ok: true, width: 512 });
    expect(checkGroupPicture(jpeg(640, 480))).toMatchObject({
      ok: false,
      error: expect.stringContaining('square'),
    });
    expect(checkGroupPicture(jpeg(100, 100))).toMatchObject({
      ok: false,
      error: expect.stringContaining('192'),
    });
    expect(checkGroupPicture(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))).toMatchObject({
      ok: false,
      error: expect.stringContaining('JPG'),
    });
    expect(checkGroupPicture(jpeg(512, 512, 5 * 1024 * 1024))).toMatchObject({
      ok: false,
      error: expect.stringContaining('5 MB'),
    });
  });
});

describe('checkGroupPost', () => {
  it('allows free messages only in the window, templates any time, never interactive', () => {
    expect(checkGroupPost({ type: 'text', text: 'Hi', windowOpen: true })).toEqual({ ok: true });
    expect(checkGroupPost({ type: 'text', text: 'Hi', windowOpen: false }).ok).toBe(false);
    expect(checkGroupPost({ type: 'image', text: '', windowOpen: true }).ok).toBe(true);
    expect(
      checkGroupPost({ type: 'template', windowOpen: false, templateCategory: 'marketing' }).ok,
    ).toBe(true);
    expect(
      checkGroupPost({ type: 'template', windowOpen: true, templateCategory: 'authentication' }).ok,
    ).toBe(false);
    expect(checkGroupPost({ type: 'interactive', windowOpen: true }).ok).toBe(false);
    expect(checkGroupPost({ type: 'text', text: '  ', windowOpen: true }).ok).toBe(false);
  });
  it('works out the window end', () => {
    const now = new Date('2026-12-31T10:00:00Z');
    expect(groupWindowEndsAt(null, now)).toBeNull();
    expect(groupWindowEndsAt(new Date('2026-12-31T09:00:00Z'), now)?.toISOString()).toBe(
      '2027-01-01T09:00:00.000Z',
    );
    expect(groupWindowEndsAt(new Date('2026-12-29T09:00:00Z'), now)).toBeNull();
  });
});

describe('links in posts', () => {
  it('finds, replaces and recognises our short links', () => {
    const text =
      'New drop: https://shop.in/p/kurta?x=1. Also https://go.nudgely.app/diwali, and https://shop.in/p/kurta?x=1 again';
    expect(extractUrls(text)).toEqual([
      'https://shop.in/p/kurta?x=1',
      'https://go.nudgely.app/diwali',
    ]);
    expect(
      replaceUrls(text, { 'https://shop.in/p/kurta?x=1': 'https://go.nudgely.app/ab12' }),
    ).toBe(
      'New drop: https://go.nudgely.app/ab12. Also https://go.nudgely.app/diwali, and https://go.nudgely.app/ab12 again',
    );
    expect(shortLinkSlugOf('https://go.nudgely.app/diwali', 'go.nudgely.app')).toBe('diwali');
    expect(shortLinkSlugOf('https://shop.in/diwali', 'go.nudgely.app')).toBeNull();
    expect(shortLinkSlugOf('https://go.nudgely.app/a/b', 'go.nudgely.app')).toBeNull();
  });
});

describe('routing and parsing group webhooks', () => {
  it('routes lifecycle updates and parses create success and failure', () => {
    const slices = routeMetaWebhook(
      wrap('group_lifecycle_update', {
        groups: [
          {
            timestamp: '1767139200',
            type: 'group_create',
            group_id: 'G123abc',
            request_id: 'R1',
            subject: 'VIP Club',
            invite_link: 'https://chat.whatsapp.com/AbCdEf123',
            join_approval_mode: 'auto_approve',
          },
          {
            timestamp: '1767139201',
            type: 'group_create',
            request_id: 'R2',
            subject: 'Nope',
            errors: [
              {
                code: 131215,
                message: 'Not eligible',
                error_data: { details: 'Business is not an OBA' },
              },
            ],
          },
        ],
      }),
    );
    expect(slices.map((s) => [s.externalAccountId, s.topic])).toEqual([
      ['2222222222', 'group_lifecycle_update'],
      ['2222222222', 'group_lifecycle_update'],
    ]);
    expect(new Set(slices.map((s) => s.dedupeKey)).size).toBe(2);
    expect(isGroupSlice(slices[0]!.slice)).toBe(true);
    expect(parseMetaSlice(slices[0]!.slice)).toEqual([]);
    expect(parseGroupSlice(slices[0]!.slice)).toEqual([
      {
        kind: 'group_created',
        groupId: 'G123abc',
        requestId: 'R1',
        subject: 'VIP Club',
        inviteLink: 'https://chat.whatsapp.com/AbCdEf123',
        joinApprovalMode: 'auto_approve',
        at: new Date(1767139200_000),
      },
    ]);
    expect(parseGroupSlice(slices[1]!.slice)).toMatchObject([
      {
        kind: 'group_create_failed',
        requestId: 'R2',
        error: { code: '131215', message: 'Business is not an OBA' },
      },
    ]);
  });

  it('falls back to the WABA id without metadata', () => {
    const p = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1111111111',
          changes: [
            {
              field: 'group_status_update',
              value: { groups: [{ type: 'group_suspend', group_id: 'G1abc', timestamp: 1 }] },
            },
          ],
        },
      ],
    };
    const s = routeMetaWebhook(p);
    expect(s[0]?.externalAccountId).toBe('1111111111');
    expect(parseGroupSlice(s[0]!.slice)).toMatchObject([
      { kind: 'group_suspended', groupId: 'G1abc' },
    ]);
  });

  it('parses joins, leaves, removals and join requests', () => {
    const s = routeMetaWebhook(
      wrap('group_participants_update', {
        groups: [
          {
            type: 'group_participants_add',
            group_id: 'G123abc',
            reason: 'invite_link',
            timestamp: 10,
            added_participants: [{ wa_id: '919812345678', user_id: 'IN.123456' }],
          },
          {
            type: 'group_participants_remove',
            group_id: 'G123abc',
            initiated_by: 'participant',
            timestamp: 11,
            removed_participants: [{ wa_id: '919812345678', user_id: 'IN.123456' }],
          },
          {
            type: 'group_participants_remove',
            group_id: 'G123abc',
            initiated_by: 'business',
            request_id: 'R9',
            timestamp: 12,
            removed_participants: [],
            failed_participants: [
              { input: '919800000000', errors: [{ code: 1, message: 'nope' }] },
            ],
          },
          {
            type: 'group_join_request_created',
            group_id: 'G123abc',
            join_request_id: 'JR1',
            wa_id: '919811111111',
            user_id: 'IN.999999',
            timestamp: 13,
          },
        ],
      }),
    );
    expect(s).toHaveLength(4);
    expect(new Set(s.map((x) => x.dedupeKey)).size).toBe(4);
    const [add, leave, removeFail, req] = s.map((x) => parseGroupSlice(x.slice)[0]!);
    expect(add).toMatchObject({
      kind: 'participants_added',
      reason: 'invite_link',
      participants: [{ phone: '+919812345678', userId: 'IN.123456' }],
    });
    expect(leave).toMatchObject({ kind: 'participants_removed', initiatedBy: 'participant' });
    expect(removeFail).toMatchObject({
      kind: 'participants_removed',
      initiatedBy: 'business',
      requestId: 'R9',
      failed: [{ input: '919800000000' }],
      error: { message: 'nope' },
    });
    expect(req).toMatchObject({
      kind: 'join_request',
      state: 'created',
      joinRequestId: 'JR1',
      participant: { phone: '+919811111111' },
    });
  });

  it('parses settings updates', () => {
    const s = routeMetaWebhook(
      wrap('group_settings_update', {
        groups: [
          {
            type: 'group_settings_update',
            group_id: 'G123abc',
            request_id: 'R5',
            group_subject: { text: 'New', update_successful: true },
            profile_picture: { update_successful: false, errors: [{ code: 2 }] },
          },
        ],
      }),
    );
    expect(parseGroupSlice(s[0]!.slice)).toMatchObject([
      {
        kind: 'settings_updated',
        subject: { text: 'New', ok: true },
        picture: { ok: false },
        description: null,
      },
    ]);
  });

  it('keeps group messages out of 1:1 chats', () => {
    const s = routeMetaWebhook(
      wrap('messages', {
        contacts: [{ profile: { name: 'Asha' }, wa_id: '919812345678', user_id: 'IN.123456' }],
        messages: [
          {
            from: '919812345678',
            from_user_id: 'IN.123456',
            group_id: 'G123abc',
            id: 'wamid.G1',
            timestamp: '20',
            type: 'text',
            text: { body: 'Kab aayega?' },
          },
          {
            from: '919812345678',
            id: 'wamid.1to1',
            timestamp: '21',
            type: 'text',
            text: { body: 'hello' },
          },
        ],
      }),
    );
    expect(s.map((x) => x.topic)).toEqual(['group_messages', 'messages']);
    expect(parseMetaSlice(s[0]!.slice)).toEqual([]);
    expect(parseGroupSlice(s[0]!.slice)).toEqual([
      {
        kind: 'group_message',
        groupId: 'G123abc',
        providerMessageId: 'wamid.G1',
        from: { phone: '+919812345678', userId: 'IN.123456', username: null, input: null },
        profileName: 'Asha',
        type: 'text',
        text: 'Kab aayega?',
        media: null,
        contextProviderMessageId: null,
        at: new Date(20_000),
      },
    ]);
  });

  it('aggregates group statuses per message and status', () => {
    const st = (id: string, status: string) => ({
      id,
      status,
      recipient_type: 'group',
      recipient_id: 'G123abc',
      timestamp: '30',
    });
    const s = routeMetaWebhook(
      wrap('messages', {
        statuses: [
          st('wamid.P1', 'delivered'),
          st('wamid.P1', 'delivered'),
          st('wamid.P1', 'delivered'),
          st('wamid.P1', 'sent'),
          { id: 'wamid.x', status: 'sent', recipient_id: '9198' },
        ],
      }),
    );
    expect(s.map((x) => x.topic).sort()).toEqual(['group_statuses', 'group_statuses', 'statuses']);
    const delivered = s.find((x) => x.dedupeKey === 'gstatus:wamid.P1:delivered')!;
    expect(parseGroupSlice(delivered.slice)).toMatchObject([
      {
        kind: 'group_message_status',
        providerMessageId: 'wamid.P1',
        status: 'delivered',
        count: 3,
        groupId: 'G123abc',
      },
    ]);
  });
});

describe('helpers', () => {
  it('keys participants by BSUID first', () => {
    expect(participantKey({ phone: '+919812345678', userId: 'IN.1234' })).toBe('u:IN.1234');
    expect(participantKey({ phone: '+919812345678', userId: null })).toBe('p:+919812345678');
    expect(participantKey({ phone: null, userId: null })).toBeNull();
  });

  it('builds a members series in IST days', () => {
    const now = new Date('2026-12-31T12:00:00Z');
    const s = membersSeries(
      [
        { at: new Date('2026-12-01T00:00:00Z'), delta: 1 },
        { at: new Date('2026-12-30T05:00:00Z'), delta: 1 },
        { at: new Date('2026-12-30T19:00:00Z'), delta: 1 }, // 31 Dec in IST
        { at: new Date('2026-12-31T06:00:00Z'), delta: -1 },
      ],
      3,
      now,
    );
    expect(s).toEqual([
      { day: '2026-12-29', members: 1, joins: 0, leaves: 0 },
      { day: '2026-12-30', members: 2, joins: 1, leaves: 0 },
      { day: '2026-12-31', members: 2, joins: 1, leaves: 1 },
    ]);
  });

  it('fills the invite link into templates', () => {
    const o = inviteOverrides(
      {
        buttons: [{ type: 'quick_reply' }, { type: 'url', url: 'https://chat.whatsapp.com/{{1}}' }],
        variables: { 'body.1': { fallback: 'Asha' }, 'body.2': { fallback: 'invite link' } },
      },
      'https://chat.whatsapp.com/AbCdEf123',
    );
    expect(o).toEqual({
      'button.1.1': 'AbCdEf123',
      'body.2': 'https://chat.whatsapp.com/AbCdEf123',
    });
    expect(inviteOverrides({ buttons: [], variables: {} }, 'https://evil.example/x')).toEqual({});
  });
});
