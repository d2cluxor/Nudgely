import { randomBytes, randomUUID } from 'node:crypto';
import { emptyDraft, routeMetaWebhook, type MarketingMessagesStatus } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  connectMetaWhatsApp,
  createPool,
  createTemplate,
  getTemplate,
  saveTemplate,
  setTemplateTtl,
  submitTemplate,
  createWorkspace,
  listChannelAccounts,
  processWhatsAppEvents,
  refreshMarketingMessages,
  requestMarketingMessages,
  sendAccount,
  setMarketingRoute,
  withRole,
  type Membership,
  type MarketingMessagesMeta,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Marketing Messages API against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const wabaId = `9022${digits}`;
  const phoneNumberId = `9065${digits}`;
  const owner = { id: randomUUID(), email: `mm-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice)]),
      );
  };
  const hook = (entryId: string, field: string, value: unknown) => ({ object: 'whatsapp_business_account', entry: [{ id: entryId, changes: [{ field, value }] }] });
  const metaStatus: MarketingMessagesStatus = 'eligible';
  const requests: string[] = [];
  const meta: MarketingMessagesMeta = {
    marketingMessagesStatus: async () => metaStatus,
    requestMarketingMessages: async (_ctx, businessId) => {
      requests.push(businessId);
      return 'req-1';
    },
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'MM Co', slug: `mm-${run}` });
    accountId = (
      await connectMetaWhatsApp(pool, vault, as(), {
        wabaId,
        phoneNumberId,
        accessToken: `EAAG${'m'.repeat(80)}`,
        phoneE164: '+919800000077',
        verifiedName: 'MM Co',
        businessId: '2729063490586005',
      })
    ).id;
  });
  afterAll(() => pool.end());

  // Fixed clock and connection date so the 2027 deadlines do not change these tests.
  const jan2027 = new Date('2027-01-10T00:00:00Z');
  const setSince = (iso: string) => pool.query(`update channel_accounts set connected_at = $2 where id = $1`, [accountId, iso]);

  it('starts on the Marketing Messages API route, and an owner can switch it back', async () => {
    await setSince('2026-06-01T00:00:00Z');
    expect((await sendAccount(pool, vault, ws.workspaceId, accountId, jan2027))?.marketingRoute).toBe('mm_api');
    expect((await listChannelAccounts(pool, as(), jan2027))[0]!.marketing).toMatchObject({
      route: 'mm_api',
      effectiveRoute: 'mm_api',
      cloudApiBlocked: null,
      status: 'unknown',
      canRequest: true,
    });
    expect((await listChannelAccounts(pool, as(), jan2027))[0]!.marketing.warning).toMatch(/not ready for the Marketing Messages API/);
    await expect(setMarketingRoute(pool, as('marketer'), accountId, 'cloud_api', jan2027)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await setMarketingRoute(pool, as(), accountId, 'cloud_api', jan2027);
    expect((await sendAccount(pool, vault, ws.workspaceId, accountId, jan2027))?.marketingRoute).toBe('cloud_api');
    // After Meta's sunset the stored fallback is ignored: marketing goes to the MM API.
    const oct2027 = new Date('2027-10-13T00:00:00Z');
    expect((await sendAccount(pool, vault, ws.workspaceId, accountId, oct2027))?.marketingRoute).toBe('mm_api');
    expect((await listChannelAccounts(pool, as(), oct2027))[0]!.marketing).toMatchObject({
      route: 'cloud_api',
      effectiveRoute: 'mm_api',
      cloudApiBlocked: 'sunset',
    });
    await setMarketingRoute(pool, as(), accountId, 'mm_api', jan2027);
    const audit = await pool.query(`select count(*)::int as n from audit_logs where workspace_id = $1 and action = 'channel.marketing_route_changed'`, [ws.workspaceId]);
    expect(audit.rows[0].n).toBe(2);
  });

  it('refuses the Cloud API fallback for numbers added from 13 Apr 2027 and for everyone after 13 Oct 2027', async () => {
    await setSince('2027-04-20T00:00:00Z');
    await expect(setMarketingRoute(pool, as(), accountId, 'cloud_api', new Date('2027-05-01T00:00:00Z'))).rejects.toMatchObject({
      code: 'not_allowed',
      message: expect.stringMatching(/13 April 2027/),
    });
    await setSince('2026-06-01T00:00:00Z');
    await expect(setMarketingRoute(pool, as(), accountId, 'cloud_api', new Date('2027-10-13T00:00:00Z'))).rejects.toMatchObject({
      code: 'not_allowed',
      message: expect.stringMatching(/13 October 2027/),
    });
    // Switching back to the MM API is always allowed.
    await setMarketingRoute(pool, as(), accountId, 'mm_api', new Date('2027-10-13T00:00:00Z'));
    expect((await sendAccount(pool, vault, ws.workspaceId, accountId))?.marketingRoute).toBe('mm_api');
  });

  it('checks the sign-up state, sends the onboarding request, and the terms webhook finishes it', async () => {
    expect(await refreshMarketingMessages(pool, vault, ws.workspaceId, accountId, meta)).toBe('eligible');
    expect(await requestMarketingMessages(pool, vault, as(), accountId, meta)).toBe('requested');
    expect(requests).toEqual(['2729063490586005']);
    // Meta still says eligible while the brand has not accepted: we keep "requested".
    await refreshMarketingMessages(pool, vault, ws.workspaceId, accountId, meta);
    expect((await listChannelAccounts(pool, as()))[0]!.marketing.status).toBe('requested');
    await ingest(hook('2729063490586005', 'account_update', { event: 'MM_LITE_TERMS_SIGNED', waba_info: { owner_business_id: '2729063490586005', waba_id: wabaId } }));
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await listChannelAccounts(pool, as()))[0]!.marketing.status).toBe('onboarded');
    expect((await listChannelAccounts(pool, as()))[0]!.marketing.warning).toBeNull();
    // Meta's status field can lag the webhook.
    await refreshMarketingMessages(pool, vault, ws.workspaceId, accountId, meta);
    expect((await listChannelAccounts(pool, as()))[0]!.marketing.status).toBe('onboarded');
    expect(await requestMarketingMessages(pool, vault, as(), accountId, meta)).toBe('onboarded');
    expect(requests).toHaveLength(1);
  });

  it('a failed request explains where to accept the terms by hand', async () => {
    await pool.query(`update channel_accounts set mm_status = 'eligible' where id = $1`, [accountId]);
    const failing: MarketingMessagesMeta = {
      ...meta,
      requestMarketingMessages: async () => {
        throw new ProviderError('bad_request', false, '100');
      },
    };
    await expect(requestMarketingMessages(pool, vault, as(), accountId, failing)).rejects.toMatchObject({
      code: 'meta_error',
      message: expect.stringContaining('WhatsApp Manager'),
    });
    await pool.query(`update channel_accounts set business_portfolio_id = null where id = $1`, [accountId]);
    await expect(requestMarketingMessages(pool, vault, as(), accountId, meta)).rejects.toMatchObject({ code: 'no_business' });
  });

  it('records the real route from Meta pricing (marketing_lite) and follows re-categorised templates', async () => {
    const wamid = `wamid.MM${run}`;
    await pool.query(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, idempotency_key, status, provider_message_id, sent_at, send_route, pricing_category)
       values ($1, 'whatsapp', $2, '+919876543277', 'marketing', $3, 'sent', $4, now(), 'mm_api', 'marketing')`,
      [ws.workspaceId, accountId, `mm:${run}`, wamid],
    );
    const status = (id: string, category: string) =>
      hook(wabaId, 'messages', {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: phoneNumberId },
        statuses: [{ id, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '919876543277', pricing: { billable: true, pricing_model: 'PMP', category, type: 'regular' } }],
      });
    await ingest(status(wamid, 'marketing_lite'));
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await pool.query(`select pricing_category, send_route from messages where provider_message_id = $1`, [wamid])).rows[0]).toEqual({
      pricing_category: 'marketing',
      send_route: 'mm_api',
    });
    expect((await listChannelAccounts(pool, as()))[0]!.marketing).toMatchObject({ sent30d: 1, viaApi30d: 1 });

    const t = await pool.query<{ id: string }>(
      `insert into templates (workspace_id, channel_account_id, channel, name, language, category, status, external_template_id)
       values ($1, $2, 'whatsapp', $3, 'en', 'utility', 'approved', $4) returning id`,
      [ws.workspaceId, accountId, `order_update_${run}`, `77${digits}`],
    );
    await ingest(hook(wabaId, 'template_category_update', { message_template_id: Number(`77${digits}`), message_template_name: `order_update_${run}`, previous_category: 'UTILITY', new_category: 'MARKETING' }));
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await pool.query(`select category from templates where id = $1`, [t.rows[0]!.id])).rows[0].category).toBe('marketing');
  });

  it('stores the business portfolio messaging limit from business_capability_update', async () => {
    await ingest(hook(wabaId, 'business_capability_update', { max_daily_conversations_per_business: 2000, max_phone_numbers_per_waba: 25 }));
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await listChannelAccounts(pool, as()))[0]!.messagingLimitTier).toBe('TIER_2K');
  });

  it('a marketing template can stop delivering after a set time, sent to Meta on submission', async () => {
    const id = (await createTemplate(pool, as(), { name: `Flash Sale ${run}`, category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), id, { ...emptyDraft(`flash_sale_${run}`, 'marketing', 'en'), body: 'Flash sale: 30% off until midnight! Reply STOP to opt out.' });
    await expect(setTemplateTtl(pool, as(), id, 3600)).rejects.toMatchObject({ code: 'invalid' });
    await expect(setTemplateTtl(pool, as('analyst'), id, 43200)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await setTemplateTtl(pool, as(), id, 43200);
    expect((await getTemplate(pool, as(), id))?.messageTtlSeconds).toBe(43200);
    await pool.query(`update channel_accounts set status = 'active' where id = $1`, [accountId]);
    let sent: unknown = null;
    await submitTemplate(pool, as(), id, accountId, async (t) => {
      sent = t;
      return { externalTemplateId: `ttl_${run}`, status: 'PENDING' };
    });
    expect(sent).toMatchObject({ category: 'marketing', messageTtlSeconds: 43200 });
    const u = await createTemplate(pool, as(), { name: `Order Note ${run}`, category: 'utility', language: 'en' });
    await expect(setTemplateTtl(pool, as(), u.id, 43200)).rejects.toMatchObject({ message: expect.stringContaining('Only marketing') });
  });
});
