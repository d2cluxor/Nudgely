import { describe, expect, it } from 'vitest';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import { MetaCloudWhatsAppProvider, parseCallPermissions } from './meta-whatsapp';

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

describe('Marketing Messages API', () => {
  const tpl = {
    to: '+919876543210',
    templateName: 'diwali_sale',
    language: 'en',
    components: [],
    clientReference: 'm1',
  };
  const ok = { body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.MM1' }] } };

  it('sends marketing templates to /marketing_messages and everything else to /messages', async () => {
    const f = fakeFetch([ok, ok, ok]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    expect(await meta.sendTemplate(ctx, { ...tpl, category: 'marketing' })).toMatchObject({
      route: 'mm_api',
      providerMessageId: 'wamid.MM1',
    });
    expect(f.calls[0]!.url).toMatch(/\/v23\.0\/106540352242922\/marketing_messages$/);
    expect(f.calls[0]!.body).toMatchObject({
      type: 'template',
      template: { name: 'diwali_sale' },
      biz_opaque_callback_data: 'm1',
    });
    expect(await meta.sendTemplate(ctx, { ...tpl, category: 'utility' })).toMatchObject({
      route: 'cloud_api',
    });
    expect(f.calls[1]!.url).toMatch(/\/messages$/);
    // A number switched to the plain Cloud API keeps marketing there.
    await meta.sendTemplate(
      { ...ctx, account: { ...ctx.account, marketingRoute: 'cloud_api' } },
      { ...tpl, category: 'marketing' },
    );
    expect(f.calls[2]!.url).toMatch(/\/messages$/);
  });

  it('sends marketing on the MM API only (product_policy STRICT), never falling back for ad-sync errors', async () => {
    const f = fakeFetch([
      { status: 400, body: { error: { code: 134101, message: 'Your template is still syncing' } } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    await expect(meta.sendTemplate(ctx, { ...tpl, category: 'marketing' })).rejects.toMatchObject({
      providerCode: '134101',
      retryable: true,
    });
    expect(f.calls.map((c) => c.url.split('/').pop())).toEqual(['marketing_messages']);
    expect(f.calls[0]!.body).toMatchObject({ product_policy: 'STRICT' });
    const g = fakeFetch([
      { status: 400, body: { error: { code: 131026, message: 'Message undeliverable' } } },
    ]);
    await expect(
      new MetaCloudWhatsAppProvider({ fetch: g.fn }).sendTemplate(ctx, {
        ...tpl,
        category: 'marketing',
      }),
    ).rejects.toMatchObject({
      providerCode: '131026',
    });
    expect(g.calls).toHaveLength(1);
  });

  it('sends on /messages when Meta says the template is not marketing after all', async () => {
    const f = fakeFetch([
      { status: 400, body: { error: { code: 131055, message: 'Only marketing templates' } } },
      ok,
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(await meta.sendTemplate(ctx, { ...tpl, category: 'marketing' })).toMatchObject({
      route: 'cloud_api',
    });
    expect(f.calls.map((c) => c.url.split('/').pop())).toEqual(['marketing_messages', 'messages']);
    expect(f.calls[1]!.body).not.toHaveProperty('product_policy');
  });

  it('with the Cloud API fallback setting, moves to the MM API when marketing is off there (131063)', async () => {
    const f = fakeFetch([
      {
        status: 400,
        body: { error: { code: 131063, message: 'Marketing disabled on Cloud API' } },
      },
      ok,
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    const cloud = { ...ctx, account: { ...ctx.account, marketingRoute: 'cloud_api' as const } };
    expect(await meta.sendTemplate(cloud, { ...tpl, category: 'marketing' })).toMatchObject({
      route: 'mm_api',
    });
    expect(f.calls.map((c) => c.url.split('/').pop())).toEqual(['messages', 'marketing_messages']);
    // A utility template refused with 131063 is not rerouted.
    const g = fakeFetch([{ status: 400, body: { error: { code: 131063 } } }]);
    await expect(
      new MetaCloudWhatsAppProvider({ fetch: g.fn }).sendTemplate(cloud, {
        ...tpl,
        category: 'utility',
      }),
    ).rejects.toMatchObject({ providerCode: '131063', retryable: false });
    expect(g.calls).toHaveLength(1);
  });

  it('reads the portfolio messaging limit, falling back to the old field', async () => {
    const f = fakeFetch([
      {
        body: {
          quality_rating: 'GREEN',
          whatsapp_business_manager_messaging_limit: 'TIER_2K',
          messaging_limit_tier: 'TIER_1K',
          status: 'CONNECTED',
        },
      },
      { body: { currency: 'INR' } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(await meta.getPhoneHealth(ctx)).toMatchObject({ messagingLimitTier: 'TIER_2K' });
    expect(f.calls[0]!.url).toContain(
      'fields=quality_rating,whatsapp_business_manager_messaging_limit,messaging_limit_tier,status',
    );
    // Old field only.
    const g = fakeFetch([{ body: { messaging_limit_tier: 'TIER_10K' } }, { body: {} }]);
    expect(await new MetaCloudWhatsAppProvider({ fetch: g.fn }).getPhoneHealth(ctx)).toMatchObject({
      messagingLimitTier: 'TIER_10K',
    });
    // A Graph version that does not know the new field (error 100): ask again without it.
    const h = fakeFetch([
      { status: 400, body: { error: { code: 100, message: 'nonexisting field' } } },
      { body: { messaging_limit_tier: 'TIER_250' } },
      { body: {} },
    ]);
    expect(await new MetaCloudWhatsAppProvider({ fetch: h.fn }).getPhoneHealth(ctx)).toMatchObject({
      messagingLimitTier: 'TIER_250',
    });
    expect(h.calls[1]!.url).toContain('fields=quality_rating,messaging_limit_tier,status');
  });

  it('uses Graph v27.0 unless told otherwise', async () => {
    const f = fakeFetch([ok]);
    await new MetaCloudWhatsAppProvider({ fetch: f.fn }).sendTemplate(ctx, {
      ...tpl,
      category: 'utility',
    });
    expect(f.calls[0]!.url).toBe('https://graph.facebook.com/v27.0/106540352242922/messages');
  });

  it('sends the delivery window with marketing template submissions only', async () => {
    const f = fakeFetch([
      { body: { id: '1', status: 'PENDING' } },
      { body: { id: '2', status: 'PENDING' } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    await meta.submitTemplate(ctx, {
      name: 'flash',
      language: 'en',
      category: 'marketing',
      components: [],
      messageTtlSeconds: 43200,
    });
    await meta.submitTemplate(ctx, {
      name: 'order',
      language: 'en',
      category: 'utility',
      components: [],
      messageTtlSeconds: 43200,
    });
    expect(f.calls[0]!.body).toMatchObject({
      category: 'MARKETING',
      message_send_ttl_seconds: 43200,
    });
    expect(f.calls[1]!.body).not.toHaveProperty('message_send_ttl_seconds');
  });

  it('uploads media header samples with the Resumable Upload API before submitting', async () => {
    const f = fakeFetch([
      { body: { id: 'upload:MTphdHRhY2htZW50' } },
      { body: { h: '4::aW1hZ2U=:ARb' } },
      { body: { id: '9', status: 'PENDING' } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, appId: '1234567890' });
    const fileId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51';
    await meta.submitTemplate(ctx, {
      name: 'diwali',
      language: 'en',
      category: 'marketing',
      components: [
        { type: 'HEADER', format: 'IMAGE', nudgely_media_file_id: fileId },
        { type: 'BODY', text: 'Sale!' },
      ],
      media: {
        [fileId]: {
          bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]),
          mime: 'image/jpeg',
          filename: 'diwali banner.jpg',
        },
      },
    });
    expect(f.calls[0]!.url).toMatch(
      /\/1234567890\/uploads\?file_name=diwali_banner\.jpg&file_length=4&file_type=image%2Fjpeg$/,
    );
    expect(f.calls[1]!.url).toMatch(/\/upload:MTphdHRhY2htZW50$/);
    expect(f.calls[1]!.headers).toMatchObject({
      authorization: 'OAuth EAAG-test-token',
      file_offset: '0',
    });
    expect(f.calls[2]!.body).toMatchObject({
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['4::aW1hZ2U=:ARb'] } },
        { type: 'BODY', text: 'Sale!' },
      ],
    });
    expect(JSON.stringify(f.calls[2]!.body)).not.toContain('nudgely');
    // Without the file, nothing goes to Meta.
    await expect(
      meta.submitTemplate(ctx, {
        name: 'x',
        language: 'en',
        category: 'marketing',
        components: [{ type: 'HEADER', format: 'IMAGE', nudgely_media_file_id: fileId }],
      }),
    ).rejects.toMatchObject({ providerCode: 'missing_template_media' });
    expect(f.calls).toHaveLength(3);
  });

  it('reads the sign-up state and sends the onboarding request (a repeat counts as sent)', async () => {
    const f = fakeFetch([
      { body: { marketing_messages_onboarding_status: 'ELIGIBLE', id: '102290129340398' } },
      { body: { request_id: 'req-1' } },
      { status: 400, body: { error: { code: 1752041, message: 'Duplicate Request' } } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    expect(await meta.marketingMessagesStatus(ctx)).toBe('eligible');
    expect(f.calls[0]!.url).toContain(
      '/102290129340398?fields=marketing_messages_onboarding_status',
    );
    expect(await meta.requestMarketingMessages(ctx, '2729063490586005')).toBe('req-1');
    expect(f.calls[1]).toMatchObject({
      method: 'POST',
      url: expect.stringContaining('/2729063490586005/onboard_partners_to_mm_lite'),
    });
    expect(await meta.requestMarketingMessages(ctx, '2729063490586005')).toBe('duplicate');
  });
});

describe('Click-to-WhatsApp ad events', () => {
  it('finds the WABA dataset and sends events with our partner name', async () => {
    const f = fakeFetch([
      { body: { id: '1234567890123' } },
      { body: { events_received: 2, fbtrace_id: 'x' } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    expect(await meta.adsDataset(ctx)).toBe('1234567890123');
    expect(f.calls[0]!.url).toMatch(/\/v23\.0\/\d+\/dataset$/);
    expect(f.calls[0]!.method).toBe('POST');
    const ev = [{ event_name: 'Purchase' }, { event_name: 'LeadSubmitted' }];
    expect(await meta.sendAdConversions(ctx, '1234567890123', ev)).toBe(2);
    expect(f.calls[1]!.url).toMatch(/\/1234567890123\/events$/);
    expect(f.calls[1]!.body).toEqual({ data: ev, partner_agent: 'nudgely' });
    await expect(meta.sendAdConversions(ctx, 'abc', ev)).rejects.toMatchObject({
      kind: 'bad_request',
    });
  });

  it('lists, connects and reads a catalog, page by page', async () => {
    const f = fakeFetch([
      {
        body: {
          data: [
            { id: '900000000000001', name: 'Tea shop' },
            { id: 'bad', name: 'x' },
          ],
        },
      },
      { body: { success: true } },
      { body: { success: true } },
      {
        body: {
          data: [
            {
              id: '1',
              retailer_id: 'chai-250',
              name: 'Masala chai',
              price: '₹349.00',
              currency: 'INR',
            },
            { id: '2', name: 'no sku' },
          ],
          paging: { cursors: { after: 'CUR1' }, next: 'https://graph.facebook.com/next' },
        },
      },
      {
        body: {
          data: [{ id: '3', retailer_id: 'kahwa-100', name: 'Kahwa' }],
          paging: { cursors: { after: 'CUR2' } },
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    expect(await meta.listCatalogs(ctx)).toEqual([{ id: '900000000000001', name: 'Tea shop' }]);
    await meta.connectCatalog(ctx, '900000000000001');
    await meta.setCommerceSettings(ctx, { cartEnabled: true, catalogVisible: false });
    const p1 = await meta.listCatalogProducts(ctx, '900000000000001');
    const p2 = await meta.listCatalogProducts(ctx, '900000000000001', p1.next);
    expect(p1.items.map((p) => p.retailerId)).toEqual(['chai-250']);
    expect(p1.next).toBe('CUR1');
    expect(p2).toEqual({ items: [expect.objectContaining({ retailerId: 'kahwa-100' })] });
    const u = f.calls.map(
      (c) => `${c.method} ${c.url.replace('https://graph.facebook.com/v23.0', '')}`,
    );
    expect(u[0]).toBe('GET /102290129340398/product_catalogs?fields=id,name');
    expect(u[1]).toBe('POST /102290129340398/product_catalogs');
    expect(f.calls[1]!.body).toEqual({ catalog_id: '900000000000001' });
    expect(u[2]).toBe(
      'POST /106540352242922/whatsapp_commerce_settings?is_cart_enabled=true&is_catalog_visible=false',
    );
    expect(u[3]).toContain('GET /900000000000001/products?fields=id%2Cretailer_id');
    expect(u[3]).toContain('return_only_approved_products=true');
    expect(u[4]).toContain('after=CUR1');
    await expect(meta.connectCatalog(ctx, '../me')).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('WhatsApp Flows (forms)', () => {
  it('creates, updates, publishes, reads and retires a Flow', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; form?: FormData }> = [];
    const replies: unknown[] = [
      { id: '1234567890', success: true, validation_errors: [] },
      {
        success: true,
        validation_errors: [
          {
            error: 'INVALID_PROPERTY_VALUE',
            error_type: 'FLOW_JSON_ERROR',
            message: 'Invalid value found for property label.',
            line_start: 10,
            column_start: 21,
            pointers: [{ path: 'screens[0].layout.children[1].label' }],
          },
          { nothing: true },
        ],
      },
      { success: true },
      {
        id: '1234567890',
        name: 'VIP list',
        status: 'PUBLISHED',
        validation_errors: [],
        preview: {
          preview_url: 'https://business.facebook.com/wa/manage/flows/1234567890/preview/?token=x',
        },
      },
      { success: true },
      { success: true },
      { success: true },
    ];
    const fn = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        ...(init.body instanceof FormData ? { form: init.body } : {}),
      });
      return new Response(JSON.stringify(replies.shift() ?? {}), { status: 200 });
    }) as unknown as typeof fetch;
    const meta = new MetaCloudWhatsAppProvider({ fetch: fn, graphVersion: 'v23.0' });
    const json = JSON.stringify({ version: '7.3', screens: [] });

    const created = await meta.createFlow(ctx, {
      name: 'VIP list',
      categories: ['SIGN_UP'],
      flowJson: json,
    });
    expect(created).toEqual({ flowId: '1234567890', validationErrors: [] });
    expect(calls[0]).toMatchObject({
      url: 'https://graph.facebook.com/v23.0/102290129340398/flows',
      method: 'POST',
      body: { name: 'VIP list', categories: ['SIGN_UP'], flow_json: json },
    });

    const upd = await meta.updateFlowJson(ctx, '1234567890', json);
    expect(upd.validationErrors).toEqual([
      {
        message: 'INVALID_PROPERTY_VALUE: Invalid value found for property label.',
        line: 10,
        column: 21,
        path: 'screens[0].layout.children[1].label',
      },
    ]);
    expect(calls[1]!.url).toBe('https://graph.facebook.com/v23.0/1234567890/assets');
    expect(calls[1]!.form?.get('asset_type')).toBe('FLOW_JSON');
    expect(calls[1]!.form?.get('name')).toBe('flow.json');
    expect(await (calls[1]!.form?.get('file') as Blob).text()).toBe(json);

    await meta.publishFlow(ctx, '1234567890');
    expect(calls[2]).toMatchObject({
      url: 'https://graph.facebook.com/v23.0/1234567890/publish',
      method: 'POST',
    });

    const info = await meta.getFlow(ctx, '1234567890');
    expect(info).toEqual({
      id: '1234567890',
      name: 'VIP list',
      status: 'published',
      validationErrors: [],
      previewUrl: 'https://business.facebook.com/wa/manage/flows/1234567890/preview/?token=x',
    });
    expect(decodeURIComponent(calls[3]!.url)).toContain(
      'fields=id,name,status,validation_errors,preview.invalidate(false)',
    );

    await meta.deprecateFlow(ctx, '1234567890');
    await meta.deleteFlow(ctx, '1234567890');
    expect(calls[4]).toMatchObject({
      url: 'https://graph.facebook.com/v23.0/1234567890/deprecate',
      method: 'POST',
    });
    expect(calls[5]).toMatchObject({
      url: 'https://graph.facebook.com/v23.0/1234567890',
      method: 'DELETE',
    });

    const pem = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBg\n-----END PUBLIC KEY-----\n';
    await meta.setFlowPublicKey(ctx, pem);
    expect(calls[6]!.url).toBe(
      'https://graph.facebook.com/v23.0/106540352242922/whatsapp_business_encryption',
    );
    expect(calls[6]!.form?.get('business_public_key')).toBe(pem.trim());

    await expect(meta.publishFlow(ctx, '../etc')).rejects.toMatchObject({
      providerCode: 'bad_flow_id',
    });
    await expect(meta.setFlowPublicKey(ctx, 'nope')).rejects.toMatchObject({
      providerCode: 'bad_public_key',
    });
  });

  it('maps a publish refusal to a final error', async () => {
    const fn = (async () =>
      new Response(JSON.stringify({ error: { code: 139002, message: 'Publishing failed' } }), {
        status: 400,
      })) as unknown as typeof fetch;
    const meta = new MetaCloudWhatsAppProvider({ fetch: fn });
    const err = await meta.publishFlow(ctx, '1234567890').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: 'bad_request', providerCode: '139002', retryable: false });
  });
});

describe('Meta calling', () => {
  const base = 'https://graph.facebook.com/v23.0/106540352242922';

  it('pushes and reads calling settings on the phone number', async () => {
    const f = fakeFetch([
      { body: { success: true } },
      { body: { calling: { status: 'ENABLED', call_icon_visibility: 'DEFAULT' }, id: 'x' } },
      { body: { id: 'x' } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    await meta.updateCallingSettings(ctx, {
      calling: { status: 'ENABLED', sip: { status: 'DISABLED' } },
    });
    expect(f.calls[0]).toMatchObject({
      url: `${base}/settings`,
      method: 'POST',
      headers: { authorization: 'Bearer EAAG-test-token' },
      body: { calling: { status: 'ENABLED', sip: { status: 'DISABLED' } } },
    });
    expect(await meta.getCallingSettings(ctx)).toEqual({
      status: 'ENABLED',
      call_icon_visibility: 'DEFAULT',
    });
    expect(f.calls[1]).toMatchObject({ url: `${base}/settings?fields=calling`, method: 'GET' });
    expect(await meta.getCallingSettings(ctx)).toBeNull();
  });

  it('checks call permission for a customer', async () => {
    const f = fakeFetch([
      {
        body: {
          messaging_product: 'whatsapp',
          permission: { status: 'temporary', expiration_time: 4102444800 },
          actions: [
            {
              action_name: 'send_call_permission_request',
              can_perform_action: true,
              limits: [{ time_period: 'PT24H', max_allowed: 1, current_usage: 0 }],
            },
            {
              action_name: 'start_call',
              can_perform_action: false,
              limits: [
                {
                  time_period: 'PT24H',
                  max_allowed: 100,
                  current_usage: 100,
                  limit_expiration_time: 4102444000,
                },
              ],
            },
          ],
        },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    expect(await meta.getCallPermission(ctx, '+919876543210')).toEqual({
      status: 'temporary',
      expiresAt: new Date(4102444800000),
      canRequest: true,
      canCall: false,
      requestLimitResetsAt: null,
      callLimitResetsAt: new Date(4102444000000),
    });
    expect(f.calls[0]!.url).toBe(`${base}/call_permissions?user_wa_id=919876543210`);
    await expect(meta.getCallPermission(ctx, 'not a phone')).rejects.toMatchObject({
      kind: 'invalid_recipient',
    });
  });

  it('reads permission shapes defensively', () => {
    const now = new Date('2026-12-26T00:00:00Z');
    expect(parseCallPermissions({}, now)).toEqual({
      status: 'no_permission',
      expiresAt: null,
      canRequest: true,
      canCall: false,
      requestLimitResetsAt: null,
      callLimitResetsAt: null,
    });
    expect(parseCallPermissions({ permission: { status: 'PERMANENT' } }, now)).toMatchObject({
      status: 'permanent',
      canRequest: false,
      canCall: true,
    });
    // An expired temporary permission is no permission (Meta sends no webhook when it ends).
    expect(
      parseCallPermissions({ permission: { status: 'temporary', expiration: 1700000000 } }, now),
    ).toMatchObject({ status: 'no_permission', expiresAt: null, canCall: false });
  });

  it('answers, declines and hangs up calls', async () => {
    const f = fakeFetch([
      { body: { messaging_product: 'whatsapp', success: true } },
      { body: { messaging_product: 'whatsapp', success: true } },
      { body: { messaging_product: 'whatsapp', success: true } },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    await meta.callAction(ctx, { callId: 'wacid.ABC', action: 'accept', sdp: 'v=0\r\n' });
    await meta.callAction(ctx, { callId: 'wacid.ABC', action: 'reject' });
    await meta.callAction(ctx, { callId: 'wacid.ABC', action: 'terminate' });
    expect(f.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      [
        'POST',
        `${base}/calls`,
        {
          messaging_product: 'whatsapp',
          call_id: 'wacid.ABC',
          action: 'accept',
          session: { sdp_type: 'answer', sdp: 'v=0\r\n' },
        },
      ],
      [
        'POST',
        `${base}/calls`,
        { messaging_product: 'whatsapp', call_id: 'wacid.ABC', action: 'reject' },
      ],
      [
        'POST',
        `${base}/calls`,
        { messaging_product: 'whatsapp', call_id: 'wacid.ABC', action: 'terminate' },
      ],
    ]);
    await expect(
      meta.callAction(ctx, { callId: 'wacid.ABC', action: 'pre_accept' }),
    ).rejects.toMatchObject({ kind: 'bad_request', providerCode: 'missing_sdp' });
  });

  it('places a call and keeps Meta calling error codes', async () => {
    const f = fakeFetch([
      { body: { messaging_product: 'whatsapp', calls: [{ id: 'wacid.OUT' }] } },
      {
        status: 401,
        body: { error: { code: 138006, message: 'No approved call permission' } },
      },
    ]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    expect(
      await meta.startCall(ctx, { to: '+919876543210', sdp: 'v=0\r\n', opaque: 'call-1' }),
    ).toEqual({ callId: 'wacid.OUT' });
    expect(f.calls[0]).toMatchObject({
      url: `${base}/calls`,
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        to: '919876543210',
        action: 'connect',
        session: { sdp_type: 'offer', sdp: 'v=0\r\n' },
        biz_opaque_callback_data: 'call-1',
      },
    });
    const err = await meta
      .startCall(ctx, { to: '+919876543210', sdp: 'v=0\r\n' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: 'not_opted_in', providerCode: '138006', retryable: false });
  });
});

describe('Max price (G11)', () => {
  const tpl = {
    to: '+919876543210',
    templateName: 'diwali_sale',
    language: 'en',
    components: [],
    clientReference: 'm1',
    category: 'marketing',
  };
  const ok = { body: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.MP1' }] } };

  it('puts bid_spec.per_message_bid_multiplier in the /marketing_messages body only', async () => {
    const f = fakeFetch([ok, ok, ok]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn });
    await meta.sendTemplate(ctx, { ...tpl, bidMultiplier: 0.7 });
    expect(f.calls[0]!.url).toMatch(/\/marketing_messages$/);
    expect(f.calls[0]!.body).toMatchObject({ bid_spec: { per_message_bid_multiplier: '0.7' } });
    // A multiplier of 1 (or none) sends no bid_spec: the template's own cap applies.
    await meta.sendTemplate(ctx, { ...tpl, bidMultiplier: 1 });
    expect(f.calls[1]!.body).not.toHaveProperty('bid_spec');
    // The Cloud API fallback setting never carries the cap (Meta refuses it there: 131061).
    await meta.sendTemplate(
      { ...ctx, account: { ...ctx.account, marketingRoute: 'cloud_api' } },
      { ...tpl, bidMultiplier: 0.7 },
    );
    expect(f.calls[2]!.url).toMatch(/\/messages$/);
    expect(f.calls[2]!.body).not.toHaveProperty('bid_spec');
  });

  it('drops the cap when Meta reroutes a non-marketing template to /messages', async () => {
    const f = fakeFetch([{ status: 400, body: { error: { code: 131055 } } }, ok]);
    await new MetaCloudWhatsAppProvider({ fetch: f.fn }).sendTemplate(ctx, {
      ...tpl,
      bidMultiplier: 0.5,
    });
    expect(f.calls.map((c) => c.url.split('/').pop())).toEqual(['marketing_messages', 'messages']);
    expect(f.calls[1]!.body).not.toHaveProperty('bid_spec');
  });

  it('reports 131065 as a permanent failure', async () => {
    const f = fakeFetch([
      { status: 400, body: { error: { code: 131065, message: 'not supported in this country' } } },
    ]);
    await expect(
      new MetaCloudWhatsAppProvider({ fetch: f.fn }).sendTemplate(ctx, {
        ...tpl,
        bidMultiplier: 0.5,
      }),
    ).rejects.toMatchObject({ providerCode: '131065', retryable: false });
  });

  it('sets and clears the template cap with optimization_spec', async () => {
    const f = fakeFetch([{ body: { success: true } }, { body: { success: true } }]);
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v27.0' });
    await meta.setTemplateMaxPrice(ctx, '1733678867511493', 87000);
    expect(f.calls[0]!.url).toMatch(/\/v27\.0\/1733678867511493$/);
    expect(f.calls[0]!.body).toEqual({
      optimization_spec: { bid_amount: 87000, bid_strategy: 'LOWEST_COST_WITH_BID_CAP' },
    });
    await meta.setTemplateMaxPrice(ctx, '1733678867511493', null);
    expect(f.calls[1]!.body).toEqual({
      optimization_spec: { bid_amount: null, bid_strategy: null },
    });
    await expect(meta.setTemplateMaxPrice(ctx, '../x', 1)).rejects.toMatchObject({
      providerCode: 'template_id',
    });
  });
});
