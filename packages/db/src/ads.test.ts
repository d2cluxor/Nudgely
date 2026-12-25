import { randomBytes, randomUUID } from 'node:crypto';
import { routeMetaWebhook } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AD_CONTACT_TAG,
  CredentialVault,
  IdentityHasher,
  adConversionsDue,
  adsReport,
  connectMetaWhatsApp,
  createPool,
  createWorkspace,
  latestAdForContact,
  processWhatsAppEvents,
  runAdConversions,
  setAdConversions,
  upsertContact,
  withRole,
  type AdConversionsMeta,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Click-to-WhatsApp ads against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const wabaId = `9122${digits}`;
  const phoneNumberId = `9165${digits}`;
  const owner = { id: randomUUID(), email: `ads-${run}@example.test` };
  const newPhone = `91987${digits.slice(-7)}`;
  let ws: Membership;
  let accountId = '';
  let knownId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice)]),
      );
  };
  const message = (from: string, id: string, text: string, referral?: Record<string, unknown>, name = 'Kavya Rao') => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: from, profile: { name } }],
              messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text }, ...(referral ? { referral } : {}) }],
            },
          },
        ],
      },
    ],
  });
  const ad = (id: string, clid?: string) => ({
    source_url: 'https://fb.me/abc', source_id: id, source_type: 'ad', headline: `Ad ${id}`, media_type: 'image', image_url: 'https://cdn.example/a.jpg',
    ...(clid ? { ctwa_clid: clid } : {}),
  });
  const sent: Array<{ dataset: string; events: Array<Record<string, unknown>> }> = [];
  let datasets = 0;
  const meta: AdConversionsMeta = {
    adsDataset: async () => {
      datasets++;
      return '7001234567890';
    },
    sendAdConversions: async (_ctx, dataset, events) => {
      sent.push({ dataset, events });
      return events.length;
    },
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Ads Co', slug: `ads-${run}` });
    accountId = (
      await connectMetaWhatsApp(pool, vault, as(), {
        wabaId, phoneNumberId, accessToken: `EAAG${'a'.repeat(80)}`, phoneE164: '+919800000088', verifiedName: 'Ads Co',
      })
    ).id;
    knownId = (await upsertContact(pool, hasher, as(), { phone: '+919811100099', firstName: 'Old', source: 'manual' })).contactId!;
  });
  afterAll(() => pool.end());

  it('keeps the ad a chat started from, creating the contact without consent', async () => {
    await ingest(message(newPhone, `wamid.ad1${run}`, 'Hi! Is the masala chai in stock?', ad('120001', 'CLID-new-1')));
    await ingest(message(newPhone, `wamid.ad2${run}`, 'Also, do you ship to Pune?'));
    await ingest(message('919811100099', `wamid.ad3${run}`, 'Hello', ad('120002'), 'Old Customer'));
    const r = await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher });
    expect(r.failed).toBe(0);
    const c = (await pool.query(`select id, source, tags, first_name from contacts where workspace_id = $1 and phone_e164 = $2`, [ws.workspaceId, `+${newPhone}`])).rows[0];
    expect(c).toMatchObject({ source: 'whatsapp_ad', first_name: 'Kavya' });
    expect(c.tags).toContain(AD_CONTACT_TAG);
    expect((await pool.query(`select count(*)::int as n from consents where contact_id = $1 and status = 'granted'`, [c.id])).rows[0].n).toBe(0);
    const clicks = (await pool.query(`select ad_id, ctwa_clid, headline, contact_id from ad_clicks where workspace_id = $1 order by ad_id`, [ws.workspaceId])).rows;
    expect(clicks).toEqual([
      { ad_id: '120001', ctwa_clid: 'CLID-new-1', headline: 'Ad 120001', contact_id: c.id },
      { ad_id: '120002', ctwa_clid: null, headline: 'Ad 120002', contact_id: knownId },
    ]);
    expect((await pool.query(`select tags from contacts where id = $1`, [knownId])).rows[0].tags).toContain(AD_CONTACT_TAG);
    expect(await latestAdForContact(pool, as(), c.id)).toMatchObject({ adId: '120001', headline: 'Ad 120001' });
  });

  it('sends purchases and opt-ins after the click to Meta once switched on, each once', async () => {
    const contactId = (await pool.query(`select id from contacts where workspace_id = $1 and phone_e164 = $2`, [ws.workspaceId, `+${newPhone}`])).rows[0].id;
    const store = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [
        ws.workspaceId, `s-${run}`, `${run}.myshopify.com`,
      ])
    ).rows[0]!.id;
    const order = (ext: string, total: number, cod: string, method = 'prepaid') =>
      pool.query(
        `insert into orders (workspace_id, store_id, external_id, contact_id, total, currency, payment_method, cod_status, placed_at)
         values ($1, $2, $3, $4, $5, 'INR', $6, $7, now())`,
        [ws.workspaceId, store, `${run}-${ext}`, contactId, total, method, cod],
      );
    await order('o1', 1299, 'not_applicable');
    await order('o2', 499, 'pending_confirmation', 'cod');
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
       values ($1, $2, 'whatsapp', 'marketing', 'grant', 'keyword_resubscribe', 'inbound_opt_in_keyword', 'contact', $2, '{}', now())`,
      [ws.workspaceId, contactId],
    );
    // Off by default: nothing is queued or sent.
    expect(await adConversionsDue(pool)).not.toContain(ws.workspaceId);
    expect(await runAdConversions(pool, vault, ws.workspaceId, meta)).toEqual({ queued: 0, sent: 0, failed: 0, skipped: 0 });
    await expect(setAdConversions(pool, as('marketer'), accountId, true)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await setAdConversions(pool, as(), accountId, true);
    expect(await adConversionsDue(pool)).toContain(ws.workspaceId);
    expect(await runAdConversions(pool, vault, ws.workspaceId, meta)).toEqual({ queued: 2, sent: 2, failed: 0, skipped: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.dataset).toBe('7001234567890');
    const byName = Object.fromEntries(sent[0]!.events.map((e) => [e.event_name as string, e]));
    expect(byName.Purchase).toMatchObject({
      action_source: 'business_messaging', messaging_channel: 'whatsapp',
      user_data: { whatsapp_business_account_id: wabaId, ctwa_clid: 'CLID-new-1' },
      custom_data: { currency: 'INR', value: 1299 },
    });
    expect(byName.LeadSubmitted).toMatchObject({ user_data: { ctwa_clid: 'CLID-new-1' } });
    // The COD order counts once it is confirmed; nothing is sent twice; the dataset is remembered.
    await pool.query(`update orders set cod_status = 'confirmed' where external_id = $1`, [`${run}-o2`]);
    expect(await runAdConversions(pool, vault, ws.workspaceId, meta)).toMatchObject({ queued: 1, sent: 1 });
    expect(await runAdConversions(pool, vault, ws.workspaceId, meta)).toMatchObject({ queued: 0, sent: 0 });
    expect(datasets).toBe(1);

    const report = await adsReport(pool, as('analyst'), { days: 30 });
    expect(report.totals).toMatchObject({ chats: 2, newContacts: 1, optIns: 1, orders: 2, revenue: 1798, eventsSent: 3 });
    expect(report.ads[0]).toMatchObject({ adId: '120001', chats: 1, orders: 2, revenue: 1798, eventsSent: 3 });
    expect(report.numbers[0]).toMatchObject({ id: accountId, enabled: true, datasetId: '7001234567890', lastError: null });
  });

  it('keeps events for a retry when Meta refuses, with a plain reason on the number', async () => {
    const contactId = (await pool.query(`select id from contacts where workspace_id = $1 and phone_e164 = $2`, [ws.workspaceId, `+${newPhone}`])).rows[0].id;
    const store = (await pool.query(`select id from stores where workspace_id = $1`, [ws.workspaceId])).rows[0].id;
    await pool.query(
      `insert into orders (workspace_id, store_id, external_id, contact_id, total, placed_at) values ($1, $2, $3, $4, 250, now())`,
      [ws.workspaceId, store, `${run}-o3`, contactId],
    );
    const refusing: AdConversionsMeta = {
      ...meta,
      sendAdConversions: async () => {
        throw new ProviderError('auth_expired', false, '200');
      },
    };
    expect(await runAdConversions(pool, vault, ws.workspaceId, refusing)).toMatchObject({ queued: 1, sent: 0, failed: 0 });
    const a = (await pool.query(`select ads_last_error from channel_accounts where id = $1`, [accountId])).rows[0];
    expect(a.ads_last_error).toContain('whatsapp_business_manage_events');
    expect((await pool.query(`select status, attempts from ad_conversions where source_id = (select id from orders where external_id = $1)`, [`${run}-o3`])).rows[0]).toEqual({
      status: 'pending',
      attempts: 1,
    });
    expect(await runAdConversions(pool, vault, ws.workspaceId, meta)).toMatchObject({ sent: 1 });
    expect((await pool.query(`select ads_last_error from channel_accounts where id = $1`, [accountId])).rows[0].ads_last_error).toBeNull();
    await setAdConversions(pool, as(), accountId, false);
    const audit = await pool.query(`select string_agg(action, ',' order by occurred_at) as a from audit_logs where workspace_id = $1 and action like 'channel.ad_%'`, [ws.workspaceId]);
    expect(audit.rows[0].a).toBe('channel.ad_conversions_on,channel.ad_conversions_off');
  });
});
