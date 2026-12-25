import { describe, expect, it } from 'vitest';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import { MetaCloudWhatsAppProvider } from './meta-whatsapp';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

function fakeFetch(
  responses: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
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

describe('Meta Cloud API adapter', () => {
  it('sends a template with the token, the number id and our reference', async () => {
    const f = fakeFetch([
      {
        body: {
          messaging_product: 'whatsapp',
          contacts: [{ input: '919876543210', wa_id: '919876543210' }],
          messages: [{ id: 'wamid.HBg' }],
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    const r = await meta.sendTemplate(ctx, {
      to: '+919876543210',
      templateName: 'cod_confirm',
      language: 'en',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }] }],
      clientReference: 'msg-1',
    });
    expect(r.providerMessageId).toBe('wamid.HBg');
    expect(f.calls[0]).toMatchObject({
      url: 'https://graph.facebook.com/v23.0/106540352242922/messages',
      method: 'POST',
      headers: { authorization: 'Bearer EAAG-test-token' },
      body: {
        messaging_product: 'whatsapp',
        to: '919876543210',
        type: 'template',
        template: { name: 'cod_confirm', language: { code: 'en' } },
        biz_opaque_callback_data: 'msg-1',
      },
    });
  });

  it('maps Meta errors to retryable or final failures', async () => {
    const f = fakeFetch([
      { status: 400, body: { error: { message: 'Re-engagement message', code: 131047 } } },
      {
        status: 429,
        body: { error: { message: 'Rate limit', code: 130429 } },
        headers: { 'retry-after': '3' },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    const send = () =>
      meta.sendSessionMessage(ctx, {
        to: '+919876543210',
        body: { type: 'text', payload: { body: 'hi' } },
        clientReference: 'm',
      });
    await expect(send()).rejects.toMatchObject({
      kind: 'outside_service_window',
      retryable: false,
      providerCode: '131047',
    });
    const e = await send().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({ kind: 'rate_limited', retryable: true, retryAfterMs: 3000 });
  });

  it('submits and pages through templates on the WABA', async () => {
    const f = fakeFetch([
      { body: { id: '594425479261596', status: 'PENDING', category: 'UTILITY' } },
      {
        body: {
          data: [{ id: '1', name: 'a', language: 'en', status: 'APPROVED', category: 'UTILITY' }],
          paging: { cursors: { after: 'CUR' }, next: 'https://next' },
        },
      },
      {
        body: {
          data: [
            {
              id: '2',
              name: 'b',
              language: 'hi',
              status: 'REJECTED',
              category: 'MARKETING',
              rejected_reason: 'PROMOTIONAL',
            },
          ],
          paging: { cursors: { after: 'END' } },
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(
      await meta.submitTemplate(ctx, {
        name: 'cod_confirm',
        language: 'en',
        category: 'utility',
        components: [],
      }),
    ).toEqual({ externalTemplateId: '594425479261596', status: 'PENDING' });
    expect(f.calls[0]!.body).toMatchObject({ category: 'UTILITY' });
    const p1 = await meta.listTemplates(ctx);
    expect(p1.next).toBe('CUR');
    const p2 = await meta.listTemplates(ctx, p1.next);
    expect(p2.next).toBeUndefined();
    expect(p2.items[0]).toMatchObject({
      name: 'b',
      status: 'REJECTED',
      category: 'marketing',
      reason: 'PROMOTIONAL',
    });
    expect(f.calls[2]!.url).toContain('after=CUR');
  });

  it('describes a number before it is saved', async () => {
    const f = fakeFetch([
      {
        body: {
          display_phone_number: '+91 98000 00001',
          verified_name: 'Meta Co',
          quality_rating: 'GREEN',
          messaging_limit_tier: 'TIER_1K',
          id: '106540352242922',
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(await meta.describeNumber('tok', '106540352242922')).toMatchObject({
      phoneE164: '+919800000001',
      verifiedName: 'Meta Co',
      messagingLimitTier: 'TIER_1K',
    });
    expect(f.calls[0]!.headers.authorization).toBe('Bearer tok');
  });

  it('needs the account ids', async () => {
    const meta = new MetaCloudWhatsAppProvider({ fetch: fakeFetch([]).fn });
    await expect(meta.markRead({ ...ctx, account: {} }, 'wamid')).rejects.toMatchObject({
      providerCode: 'missing_phone_number_id',
    });
  });

  it('downloads a customer’s file with the token, within the size limit', async () => {
    const calls: Array<{ url: string; auth: string | undefined; redirect?: string }> = [];
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
    const fn = (async (url: string | URL, init: RequestInit) => {
      calls.push({
        url: String(url),
        auth: (init.headers as Record<string, string>).authorization,
        redirect: init.redirect,
      });
      if (String(url).endsWith('/media-1'))
        return new Response(
          JSON.stringify({
            url: 'https://lookaside.fbsbx.com/whatsapp/m1',
            mime_type: 'image/jpeg',
            file_size: 6,
          }),
        );
      return new Response(bytes, { headers: { 'content-type': 'image/jpeg' } });
    }) as unknown as typeof fetch;
    const meta = new MetaCloudWhatsAppProvider({ fetch: fn, graphVersion: 'v23.0' });
    const r = await meta.downloadMedia(ctx, 'media-1', { maxBytes: 100 });
    expect(Array.from(r.bytes)).toEqual(Array.from(bytes));
    expect(r.mime).toBe('image/jpeg');
    expect(calls).toEqual([
      {
        url: 'https://graph.facebook.com/v23.0/media-1',
        auth: 'Bearer EAAG-test-token',
        redirect: undefined,
      },
      {
        url: 'https://lookaside.fbsbx.com/whatsapp/m1',
        auth: 'Bearer EAAG-test-token',
        redirect: 'error',
      },
    ]);
    // Too big by Meta's own size, or while reading: refused without keeping the bytes.
    await expect(meta.downloadMedia(ctx, 'media-1', { maxBytes: 5 })).rejects.toMatchObject({
      providerCode: 'too_large',
    });
    const liar = (async (url: string | URL) =>
      String(url).endsWith('/media-2')
        ? new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/m2', file_size: 1 }))
        : new Response(new Uint8Array(50))) as unknown as typeof fetch;
    await expect(
      new MetaCloudWhatsAppProvider({ fetch: liar }).downloadMedia(ctx, 'media-2', {
        maxBytes: 10,
      }),
    ).rejects.toMatchObject({ providerCode: 'too_large' });
  });

  it('never sends the token to a plain-http download link, or for a bad media id', async () => {
    const seen: string[] = [];
    const fn = (async (url: string | URL) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ url: 'http://evil.example/steal' }));
    }) as unknown as typeof fetch;
    const meta = new MetaCloudWhatsAppProvider({ fetch: fn });
    await expect(meta.downloadMedia(ctx, 'media-3', { maxBytes: 10 })).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(meta.downloadMedia(ctx, '../me', { maxBytes: 10 })).rejects.toMatchObject({
      providerCode: 'media_id',
    });
    expect(seen).toHaveLength(1);
  });
});

describe('Meta Embedded Signup calls', () => {
  it('swaps the code, subscribes, registers with the PIN, and lists the app number', async () => {
    const f = fakeFetch([
      { body: { access_token: 'EAAGbiz-token', token_type: 'bearer' } },
      { body: { success: true } },
      { body: { success: true } },
      {
        body: {
          data: [
            {
              id: '106540352242922',
              display_phone_number: '+91 98111 22233',
              verified_name: 'Chai Co',
              is_on_biz_app: true,
            },
            { id: 'bad', display_phone_number: '1' },
          ],
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({
      fetch: f.fn,
      graphVersion: 'v23.0',
      appId: '123',
      appSecret: 's3cret',
    });
    expect(await meta.exchangeCode('CODE1')).toBe('EAAGbiz-token');
    expect(f.calls[0]!.url).toContain(
      '/v23.0/oauth/access_token?client_id=123&client_secret=s3cret&code=CODE1',
    );
    await meta.subscribeWaba('EAAGbiz-token', '102290129340398');
    expect(f.calls[1]).toMatchObject({
      method: 'POST',
      url: expect.stringContaining('/102290129340398/subscribed_apps'),
    });
    expect(f.calls[1]!.headers.Authorization ?? f.calls[1]!.headers.authorization).toBe(
      'Bearer EAAGbiz-token',
    );
    await meta.registerNumber('EAAGbiz-token', '106540352242922', '123456');
    expect(f.calls[2]!.body).toEqual({ messaging_product: 'whatsapp', pin: '123456' });
    expect(await meta.wabaNumbers('EAAGbiz-token', '102290129340398')).toEqual([
      {
        id: '106540352242922',
        phoneE164: '+919811122233',
        verifiedName: 'Chai Co',
        onBizApp: true,
      },
    ]);
  });

  it('refuses the code swap without app keys, and treats "already requested" syncs as done', async () => {
    await expect(
      new MetaCloudWhatsAppProvider({ fetch: fakeFetch([]).fn }).exchangeCode('X'),
    ).rejects.toMatchObject({
      providerCode: 'meta_app_not_configured',
    });
    const f = fakeFetch([
      { body: { request_id: 'r1' } },
      { status: 400, body: { error: { code: 135000, message: 'Generic user error' } } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(await meta.requestAppSync('EAAGbiz', '106540352242922', 'smb_app_state_sync')).toBe(
      'requested',
    );
    expect(f.calls[0]!.body).toEqual({
      messaging_product: 'whatsapp',
      sync_type: 'smb_app_state_sync',
    });
    expect(await meta.requestAppSync('EAAGbiz', '106540352242922', 'history')).toBe(
      'already_requested',
    );
  });
});
