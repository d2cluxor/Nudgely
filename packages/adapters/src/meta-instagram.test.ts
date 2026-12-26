import { describe, expect, it } from 'vitest';
import type { AdapterContext } from '@nudgely/core/ports';
import { MetaInstagramProvider } from './meta-instagram';

const ctx: AdapterContext = {
  workspaceId: 'w',
  channelAccountId: 'a',
  requestId: 'r',
  credentials: { use: (fn) => fn(Buffer.from('IGTOKEN')) },
};

function fake(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, f };
}

describe('MetaInstagramProvider', () => {
  it('sends a DM, a private reply with a button, and a human-agent reply', async () => {
    const { calls, f } = fake([
      { body: { message_id: 'mid1' } },
      { body: { message_id: 'mid2' } },
      { body: { message_id: 'mid3' } },
    ]);
    const p = new MetaInstagramProvider({
      fetch: f,
      baseUrl: 'https://ig.test',
      graphVersion: 'v23.0',
    });
    expect(await p.sendMessage(ctx, { to: '900001', text: 'Hi' })).toEqual({
      providerMessageId: 'mid1',
    });
    await p.sendMessage(ctx, {
      to: 'comment:c1',
      text: 'Here',
      button: { title: 'Shop', url: 'https://s.in' },
    });
    await p.sendMessage(ctx, { to: '900001', text: 'Late', humanAgent: true });
    expect(calls[0]!.url).toBe('https://ig.test/v23.0/me/messages');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer IGTOKEN');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      recipient: { id: '900001' },
      message: { text: 'Hi' },
    });
    const b = JSON.parse(String(calls[1]!.init.body));
    expect(b.recipient).toEqual({ comment_id: 'c1' });
    expect(b.message.attachment.payload.buttons[0]).toEqual({
      type: 'web_url',
      url: 'https://s.in',
      title: 'Shop',
    });
    expect(JSON.parse(String(calls[2]!.init.body))).toMatchObject({
      messaging_type: 'MESSAGE_TAG',
      tag: 'HUMAN_AGENT',
    });
  });

  it('maps errors', async () => {
    const { f } = fake([
      { status: 400, body: { error: { code: 10, error_subcode: 2534022 } } },
      { status: 401, body: { error: { code: 190 } } },
    ]);
    const p = new MetaInstagramProvider({ fetch: f });
    await expect(p.sendMessage(ctx, { to: '1', text: 'x' })).rejects.toMatchObject({
      kind: 'outside_service_window',
      retryable: false,
    });
    await expect(p.sendMessage(ctx, { to: '1', text: 'x' })).rejects.toMatchObject({
      kind: 'auth_expired',
    });
  });

  it('reads the account behind a token', async () => {
    const { calls, f } = fake([
      { body: { user_id: '17841400000000001', username: 'brand', name: 'Brand' } },
      { body: { id: 'x' } },
    ]);
    const p = new MetaInstagramProvider({ fetch: f, baseUrl: 'https://ig.test' });
    expect(await p.describeAccount('T')).toEqual({
      igUserId: '17841400000000001',
      username: 'brand',
      name: 'Brand',
    });
    expect(calls[0]!.url).toContain('/me?fields=user_id,username,name');
    await expect(p.describeAccount('T')).rejects.toMatchObject({ kind: 'bad_request' });
  });
});
