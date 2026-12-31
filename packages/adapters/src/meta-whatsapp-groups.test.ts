import { describe, expect, it } from 'vitest';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import { MetaWhatsAppGroupsProvider, SandboxWhatsAppGroupsProvider } from './meta-whatsapp-groups';

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  form: FormData | null;
};

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      form: init.body instanceof FormData ? init.body : null,
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const ctx: AdapterContext = {
  workspaceId: 'ws',
  channelAccountId: 'acc',
  requestId: 'req',
  account: { wabaId: '102290129340398', phoneNumberId: '106540352242922' },
  credentials: { use: (f) => f(Buffer.from('EAAG-test-token')) },
};
const base = 'https://graph.facebook.com/v27.0';

describe('Meta Groups adapter', () => {
  it('creates a group on the number', async () => {
    const f = fakeFetch([{ body: { messaging_product: 'whatsapp', request_id: 'REQ1' } }]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    const r = await p.createGroup(ctx, {
      subject: 'VIP Club',
      description: 'Hi',
      joinApprovalMode: 'approval_required',
    });
    expect(r).toEqual({ requestId: 'REQ1', groupId: null, inviteLink: null });
    expect(f.calls[0]).toMatchObject({
      url: `${base}/106540352242922/groups`,
      method: 'POST',
      headers: { authorization: 'Bearer EAAG-test-token' },
      body: {
        messaging_product: 'whatsapp',
        subject: 'VIP Club',
        description: 'Hi',
        join_approval_mode: 'approval_required',
      },
    });
  });

  it('gets and resets the invite link and refuses odd links', async () => {
    const f = fakeFetch([
      { body: { invite_link: 'https://chat.whatsapp.com/AbCdEf123' } },
      { body: { invite_link: 'https://chat.whatsapp.com/New12345' } },
      { body: { invite_link: 'https://evil.example/x' } },
    ]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    expect(await p.getInviteLink(ctx, 'G123abc')).toBe('https://chat.whatsapp.com/AbCdEf123');
    expect(await p.resetInviteLink(ctx, 'G123abc')).toBe('https://chat.whatsapp.com/New12345');
    await expect(p.getInviteLink(ctx, 'G123abc')).rejects.toBeInstanceOf(ProviderError);
    expect(f.calls.map((c) => `${c.method} ${c.url.replace(base, '')}`)).toEqual([
      'GET /G123abc/invite_link',
      'POST /G123abc/invite_link',
      'GET /G123abc/invite_link',
    ]);
  });

  it('removes participants by user id or phone digits', async () => {
    const f = fakeFetch([{ body: { request_id: 'R2' } }]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    await p.removeParticipants(ctx, 'G123abc', [
      { userId: 'IN.123456', phone: '+919812345678' },
      { phone: '+919800000000' },
    ]);
    expect(f.calls[0]).toMatchObject({
      method: 'DELETE',
      url: `${base}/G123abc/participants`,
      body: {
        messaging_product: 'whatsapp',
        participants: [{ user_id: 'IN.123456' }, { user: '919800000000' }],
      },
    });
    await expect(
      p.removeParticipants(ctx, 'G123abc', new Array(9).fill({ phone: '+919800000000' })),
    ).rejects.toMatchObject({ providerCode: 'too_many_participants' });
  });

  it('approves and rejects join requests', async () => {
    const f = fakeFetch([
      {
        body: { approved_join_requests: ['J1'], failed_join_requests: [{ join_request_id: 'J2' }] },
      },
      { body: { rejected_join_requests: ['J3'] } },
    ]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    expect(await p.decideJoinRequests(ctx, 'G123abc', 'approve', ['J1', 'J2'])).toEqual({
      done: ['J1'],
      failed: ['J2'],
    });
    expect(await p.decideJoinRequests(ctx, 'G123abc', 'reject', ['J3'])).toEqual({
      done: ['J3'],
      failed: [],
    });
    expect(f.calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });

  it('sends text, media and templates to the group id', async () => {
    const f = fakeFetch([
      { body: { messages: [{ id: 'wamid.A' }] } },
      { body: { messages: [{ id: 'wamid.B' }] } },
      { body: { messages: [{ id: 'wamid.C' }] } },
    ]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    await p.sendGroupMessage(ctx, {
      groupId: 'G123abc',
      body: { type: 'text', text: 'Sale live!' },
      clientReference: 'm1',
    });
    await p.sendGroupMessage(ctx, {
      groupId: 'G123abc',
      body: { type: 'image', mediaId: 'MID', caption: 'Look' },
      clientReference: 'm2',
    });
    const r = await p.sendGroupMessage(ctx, {
      groupId: 'G123abc',
      body: { type: 'template', templateName: 'drop', language: 'en', components: [] },
      clientReference: 'm3',
    });
    expect(r.providerMessageId).toBe('wamid.C');
    expect(f.calls[0]!.body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'group',
      to: 'G123abc',
      type: 'text',
      text: { preview_url: true, body: 'Sale live!' },
      biz_opaque_callback_data: 'm1',
    });
    expect(f.calls[1]!.body).toMatchObject({
      type: 'image',
      image: { id: 'MID', caption: 'Look' },
    });
    expect(f.calls[2]!.body).toMatchObject({
      type: 'template',
      template: { name: 'drop', language: { code: 'en' }, components: [] },
    });
  });

  it('uploads a picture as multipart and maps errors', async () => {
    const f = fakeFetch([
      { body: {} },
      { status: 400, body: { error: { code: 100, message: 'bad' } } },
    ]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    await p.updateGroup(ctx, 'G123abc', {
      subject: 'New',
      picture: { bytes: new Uint8Array([0xff, 0xd8]), mime: 'image/jpeg' },
    });
    expect(f.calls[0]!.form?.get('subject')).toBe('New');
    expect(f.calls[0]!.form?.get('profile_picture_file')).toBeInstanceOf(Blob);
    await expect(p.deleteGroup(ctx, 'G123abc')).rejects.toBeInstanceOf(ProviderError);
    await expect(p.deleteGroup(ctx, '../me')).rejects.toMatchObject({ providerCode: 'group_id' });
  });

  it('reads group info', async () => {
    const f = fakeFetch([
      {
        body: {
          id: 'G123abc',
          subject: 'VIP',
          suspended: false,
          total_participant_count: '2',
          join_approval_mode: 'auto_approve',
          participants: [{ wa_id: '919812345678', user_id: 'IN.123456' }],
        },
      },
    ]);
    const p = new MetaWhatsAppGroupsProvider({ fetch: f.fn });
    expect(await p.getGroup(ctx, 'G123abc')).toMatchObject({
      subject: 'VIP',
      totalParticipants: 2,
      participants: [{ phone: '+919812345678', userId: 'IN.123456' }],
    });
  });
});

describe('Sandbox groups', () => {
  it('answers at once and fails on purpose', async () => {
    const s = new SandboxWhatsAppGroupsProvider();
    const r = await s.createGroup(ctx, {
      subject: 'VIP',
      description: '',
      joinApprovalMode: 'auto_approve',
    });
    expect(r.groupId).toMatch(/^sbxgrp/);
    expect(r.inviteLink).toMatch(/^https:\/\/chat\.whatsapp\.com\//);
    expect(await s.getInviteLink(ctx, r.groupId!)).toBe(r.inviteLink);
    const next = await s.resetInviteLink(ctx, r.groupId!);
    expect(next).not.toBe(r.inviteLink);
    await expect(
      s.createGroup(ctx, {
        subject: 'please fail',
        description: '',
        joinApprovalMode: 'auto_approve',
      }),
    ).rejects.toMatchObject({ providerCode: 'not_eligible' });
    expect(
      (
        await s.sendGroupMessage(ctx, {
          groupId: r.groupId!,
          body: { type: 'text', text: 'hi' },
          clientReference: 'x',
        })
      ).providerMessageId,
    ).toMatch(/^wamid\./);
    expect(s.calls.map((c) => c.op)).toContain('sendGroupMessage');
  });
});
