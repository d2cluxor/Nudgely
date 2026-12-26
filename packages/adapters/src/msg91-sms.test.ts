import { describe, expect, it } from 'vitest';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import { Msg91SmsProvider, SandboxSmsProvider } from './msg91-sms';

const ctx: AdapterContext = {
  workspaceId: 'w',
  channelAccountId: 'a',
  requestId: 'r',
  credentials: { use: (fn) => fn(Buffer.from('key-123')) },
};
const req = {
  to: '+919876543210',
  text: 'Hi Aanya, order #1 shipped',
  dltEntityId: '1201159876543210987',
  dltTemplateId: '1107161234567890123',
  header: 'ROSECO',
  category: 'service_implicit' as const,
  clientReference: 'm1',
};

describe('MSG91', () => {
  it('sends with DLT fields and the right route', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const p = new Msg91SmsProvider({
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ type: 'success', message: '3264736a6b4e383435' }), {
          status: 200,
        });
      }) as typeof fetch,
    });
    const r = await p.send(ctx, req);
    expect(r.providerMessageId).toBe('3264736a6b4e383435');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(calls[0]!.url).toBe('https://api.msg91.com/api/v2/sendsms');
    expect((calls[0]!.init.headers as Record<string, string>).authkey).toBe('key-123');
    expect(body).toMatchObject({
      sender: 'ROSECO',
      route: '4',
      DLT_TE_ID: '1107161234567890123',
      sms: [{ to: ['9876543210'] }],
    });
    await p.send(ctx, { ...req, category: 'promotional', header: '123456' });
    expect(JSON.parse(String(calls[1]!.init.body)).route).toBe('1');
  });
  it('maps errors', async () => {
    const p = new Msg91SmsProvider({
      fetch: (async () =>
        new Response(JSON.stringify({ type: 'error', message: 'DLT template id mismatch' }), {
          status: 400,
        })) as unknown as typeof fetch,
    });
    await expect(p.send(ctx, req)).rejects.toMatchObject({ kind: 'template_not_approved' });
    const q = new Msg91SmsProvider({
      fetch: (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(q.send(ctx, req)).rejects.toBeInstanceOf(ProviderError);
    await expect(p.send(ctx, { ...req, to: '+14155550100' })).rejects.toMatchObject({
      providerCode: 'not_indian_number',
    });
  });
  it('parses delivery reports', () => {
    const p = new Msg91SmsProvider();
    const data = JSON.stringify([
      {
        requestId: '3264736a6b4e383435',
        report: [
          { number: '919876543210', status: '1', desc: 'DELIVERED', date: '2026-12-26 11:30:00' },
        ],
      },
      {
        requestId: '3264736a6b4e383436',
        report: [{ number: '919876543211', status: '9', desc: 'NDNC' }],
      },
      { requestId: 'x', report: [] },
    ]);
    const r = p.parseDeliveryReports({ data });
    expect(r.map((x) => x.state)).toEqual(['delivered', 'dnd']);
    expect(r[0]!.occurredAt.toISOString()).toBe('2026-12-26T06:00:00.000Z');
    expect(p.parseDeliveryReports('nonsense')).toEqual([]);
  });
});

describe('sandbox SMS', () => {
  it('fails numbers ending 0000', async () => {
    const s = new SandboxSmsProvider();
    expect((await s.send(ctx, req)).providerMessageId).toMatch(/^sbx/);
    await expect(s.send(ctx, { ...req, to: '+919876540000' })).rejects.toMatchObject({
      kind: 'invalid_recipient',
    });
  });
});
