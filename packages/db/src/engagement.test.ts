import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addKeywordRule,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  getAutoReplies,
  saveAutoReplies,
  workspacesWithJourneyWork,
  attributeOrder,
  attributionReport,
  creditedOrders,
  deliveryReport,
  recordMessageStatus,
  getAttributionSettings,
  saveAttributionSettings,
  campaignResults,
  changeConsentManually,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  deleteKeywordRule,
  listKeywordRules,
  listReplies,
  ordersNeedingAttribution,
  processInboundMessage,
  processLinkClicks,
  reviewCampaign,
  simulateSandboxReply,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  withRole,
  workspacesWithPendingClicks,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('clicks, attribution and replies against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `e-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  let accountId = '';
  let campaignId = '';
  let storeId = '';
  const sent: SendRequest[] = [];
  const send = async (_p: string, req: SendRequest): Promise<SendOutcome> => {
    sent.push(req);
    return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'marketing' };
  };
  const follow = (code: string, bot = false) =>
    withRole(pool, 'app_ingress', async (db) => (await db.query<{ url: string | null }>('select app.follow_short_link($1, $2) as url', [code, bot])).rows[0]!.url);
  const codeFor = (phone: string) => {
    const r = sent.find((s) => s.to === phone)!;
    return ((r.components[1] as { parameters: { text: string }[] }).parameters[0]!.text);
  };
  const order = async (key: string, contact: string | null, total: number, placed: string, extra: { landing?: string; cancelled?: boolean } = {}) => {
    const r = await pool.query<{ id: string }>(
      `insert into orders (workspace_id, store_id, external_id, contact_id, total, placed_at, landing_site, cancelled_at)
       values ($1, $2, $3, $4, $5, now() + $6::interval, $7, case when $8 then now() end) returning id`,
      [ws.workspaceId, storeId, `${run}-${key}`, contact, total, placed, extra.landing ?? null, !!extra.cancelled],
    );
    return r.rows[0]!.id;
  };
  const consent = async (contact: string, purpose = 'marketing') =>
    (await pool.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = $2`, [contact, purpose])).rows[0]?.status;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `eng-${run}` });
    await pool.query(`insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing":{"start":"00:00","end":"00:00"}}')`, [ws.workspaceId]);
    for (const [k, phone] of [['asha', '9876543210'], ['bharat', '9876543211'], ['chitra', '9876543212']] as const) {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone, tags: ['vip'], source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), c[k]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    const segmentId = (await createSegment(pool, as(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    const templateId = (await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, {
      ...emptyDraft('sale_link', 'marketing', 'en'),
      body: 'Hi {{1}}, the sale is on. Reply STOP to opt out.',
      buttons: [{ type: 'url', text: 'Shop now', url: 'https://go.nudgely.test/l/{{1}}' }],
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
        'button.0.1': { sample: 'Ab3kZ9qW2x', binding: 'link.tracked' },
      },
    });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({ externalTemplateId: 'sbx_l', status: 'APPROVED' }));
    campaignId = await createCampaign(pool, as(), { name: 'Diwali Sale — VIPs', segmentId });
    const input = { name: 'Diwali Sale — VIPs', segmentId, templateId, sendAt: 'now' as const, scheduledAt: null, quietHoursOverride: false };
    await updateCampaign(pool, as(), campaignId, input);
    expect((await reviewCampaign(pool, as(), campaignId)).problems).toContain('This template has a tracked link. Add the page it should open.');
    await expect(updateCampaign(pool, as(), campaignId, { ...input, linkUrl: 'http://chai.co/sale' })).rejects.toMatchObject({ code: 'invalid' });
    await updateCampaign(pool, as(), campaignId, { ...input, linkUrl: 'https://chai.co/sale' });
    await scheduleCampaign(pool, as(), campaignId);
    const runId = await startCampaign(pool, ws.workspaceId, campaignId);
    expect(await sendRunBatch(pool, ws.workspaceId, runId!, send)).toMatchObject({ state: 'done', sent: 3 });
    storeId = (await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [ws.workspaceId, `s-${run}`, `${run}.myshopify.com`])).rows[0]!.id;
  });

  afterAll(() => pool.end());

  it('gives each message its own short link and records clicks without bots or repeats', async () => {
    const asha = codeFor('+919876543210');
    const bharat = codeFor('+919876543211');
    expect(asha).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(asha).not.toBe(bharat);
    const dest = new URL((await follow(asha))!);
    expect(dest.origin + dest.pathname).toBe('https://chai.co/sale');
    expect(Object.fromEntries(dest.searchParams)).toMatchObject({ utm_source: 'whatsapp', utm_medium: 'nudgely_campaign', utm_campaign: 'diwali-sale-vips', ndg_ct: asha });
    await follow(asha); // repeat within 30 s
    await follow(asha, true); // link preview
    await follow(bharat);
    expect(await follow('ZZZZZZZZZZ')).toBeNull();
    expect(await follow("x' or 1=1")).toBeNull();
    const counts = await pool.query<{ code: string; click_count: number }>(`select code, click_count from short_links where code = any($1)`, [[asha, bharat]]);
    expect(Object.fromEntries(counts.rows.map((r) => [r.code, r.click_count]))).toEqual({ [asha]: 2, [bharat]: 1 });

    expect(await workspacesWithPendingClicks(pool)).toContain(ws.workspaceId);
    expect(await processLinkClicks(pool, ws.workspaceId)).toEqual({ processed: 4, touches: 2 });
    expect(await processLinkClicks(pool, ws.workspaceId)).toEqual({ processed: 0, touches: 0 });
    await follow(bharat);
    await pool.query(`update link_clicks set occurred_at = now() + interval '1 minute' where processed_at is null and workspace_id = $1`, [ws.workspaceId]);
    expect(await processLinkClicks(pool, ws.workspaceId)).toEqual({ processed: 1, touches: 1 }); // a later click counts again
    expect(await campaignResults(pool, as('analyst'), campaignId)).toMatchObject({ clicks: 3, uniqueClickers: 2, orders: 0, windowHours: 24 });
  });

  it('credits orders to the last click within the window', async () => {
    const bharatCode = codeFor('+919876543211');
    const o1 = await order('o1', c.asha!, 1499, '2 minutes');
    const o2 = await order('o2', null, 800, '3 minutes', { landing: `/collections/sale?utm_source=whatsapp&ndg_ct=${bharatCode}` });
    const o3 = await order('o3', c.chitra!, 500, '2 minutes'); // never clicked
    const o4 = await order('o4', c.asha!, 999, '-1 hour'); // before the click
    const o5 = await order('o5', c.bharat!, 650, '4 minutes', { cancelled: true });
    const o6 = await order('o6', c.asha!, 300, '2 days'); // outside 24 h
    const due = (await ordersNeedingAttribution(pool, 5000)).filter((x) => x.workspaceId === ws.workspaceId).map((x) => x.orderId);
    expect(due).toEqual(expect.arrayContaining([o1, o2, o3, o4, o5]));
    expect(await attributeOrder(pool, ws.workspaceId, o1)).toBe('attributed');
    expect(await attributeOrder(pool, ws.workspaceId, o2)).toBe('attributed');
    expect(await attributeOrder(pool, ws.workspaceId, o3)).toBe('unattributed');
    expect(await attributeOrder(pool, ws.workspaceId, o4)).toBe('unattributed');
    expect(await attributeOrder(pool, ws.workspaceId, o5)).toBe('reversed');
    expect(await attributeOrder(pool, ws.workspaceId, o6)).toBe('unattributed');
    expect(await attributeOrder(pool, ws.workspaceId, o1)).toBe('attributed'); // idempotent
    const m = await pool.query<{ order_id: string; match_method: string | null; campaign_id: string | null }>(`select order_id, match_method, campaign_id from conversions where workspace_id = $1`, [ws.workspaceId]);
    const by = Object.fromEntries(m.rows.map((r) => [r.order_id, r]));
    expect(by[o1]).toMatchObject({ match_method: 'identity_window', campaign_id: campaignId });
    expect(by[o2]).toMatchObject({ match_method: 'click_token', campaign_id: campaignId });
    expect(by[o5]).toBeUndefined();
    expect(await campaignResults(pool, as(), campaignId)).toMatchObject({ orders: 2, revenue: 2299 });
    // Cancelled after attribution: the conversion goes away.
    await pool.query(`update orders set cancelled_at = now(), updated_at = now() where id = $1`, [o2]);
    expect(await attributeOrder(pool, ws.workspaceId, o2)).toBe('reversed');
    expect(await campaignResults(pool, as(), campaignId)).toMatchObject({ orders: 1, revenue: 1499 });
  });

  it('lets admins change the attribution rules and recalculates recent orders', async () => {
    const defaults = await getAttributionSettings(pool, as('analyst'));
    expect(defaults).toMatchObject({ clickWindowDays: 1, maxMessageAgeDays: 7, countMultipleOrders: true, revenueMeasure: 'order_total', saved: false, recomputePending: 0 });
    // An order from 10 days ago, already computed and not touched since.
    const old = await order('o7', c.chitra!, 450, '-10 days');
    await pool.query(`update orders set updated_at = placed_at where id = $1`, [old]);
    await attributeOrder(pool, ws.workspaceId, old);
    const due = async () => (await ordersNeedingAttribution(pool, 5000)).filter((x) => x.workspaceId === ws.workspaceId).map((x) => x.orderId);
    expect(await due()).not.toContain(old);

    const input = { clickWindowDays: 3, maxMessageAgeDays: 7, countMultipleOrders: true, revenueMeasure: 'subtotal' };
    await expect(saveAttributionSettings(pool, as('analyst'), input)).rejects.toThrow();
    await expect(saveAttributionSettings(pool, as('marketer'), input)).rejects.toThrow();
    await expect(saveAttributionSettings(pool, as(), { ...input, clickWindowDays: 2 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveAttributionSettings(pool, as(), { ...input, maxMessageAgeDays: 15 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveAttributionSettings(pool, as(), { ...input, revenueMeasure: 'net_of_refunds' })).rejects.toMatchObject({ code: 'invalid' });
    const saved = await saveAttributionSettings(pool, as('admin'), input);
    expect(saved).toMatchObject({ clickWindowDays: 3, revenueMeasure: 'subtotal', saved: true, version: 1, updatedBy: owner.email });
    expect(saved.recomputePending).toBeGreaterThan(0);
    const [audit] = (await pool.query<{ n: number }>(`select count(*)::int as n from audit_logs where workspace_id = $1 and target_type = 'attribution_settings'`, [ws.workspaceId])).rows;
    expect(audit!.n).toBe(1);

    // The sweep picks up the old order too; once all are recomputed nothing is left.
    const queued = await due();
    expect(queued).toContain(old);
    await pool.query(`update orders set subtotal = 1200 where workspace_id = $1 and external_id = $2`, [ws.workspaceId, `${run}-o1`]);
    for (const id of queued) await attributeOrder(pool, ws.workspaceId, id);
    expect((await getAttributionSettings(pool, as())).recomputePending).toBe(0);
    // With 3 days, the order two days after Asha's click now counts; revenue is the subtotal
    // (already after discounts in Shopify), or the total when there is none.
    const conv = await pool.query<{ external_id: string; revenue: string; match_method: string | null; window_hours: number }>(
      `select o.external_id, cv.revenue::text, cv.match_method, cv.window_hours from conversions cv join orders o on o.id = cv.order_id where cv.workspace_id = $1`,
      [ws.workspaceId],
    );
    const byKey = Object.fromEntries(conv.rows.map((r) => [r.external_id.slice(run.length + 1), r]));
    expect(byKey.o6).toMatchObject({ match_method: 'identity_window', revenue: '300.00', window_hours: 72 });
    expect(byKey.o1).toMatchObject({ revenue: '1200.00' });
    expect(await campaignResults(pool, as(), campaignId)).toMatchObject({ windowHours: 72 });

    // Saving the same rules again changes nothing.
    expect((await saveAttributionSettings(pool, as(), input)).version).toBe(1);
    expect(await due()).not.toContain(old);
  });

  it('reports sends, clicks and credited orders by campaign, template and channel', async () => {
    // State from the tests above: 3 campaign messages, Asha and Bharat clicked, Asha's two
    // orders credited (1,200 subtotal and 300) under the 3-day, subtotal rules.
    const bySource = await attributionReport(pool, as('analyst'), { days: '30', group: 'source' });
    expect(bySource.rule).toMatchObject({ clickWindowDays: 3, revenueMeasure: 'subtotal', recomputePending: 0 });
    expect(bySource.rows).toEqual([
      { key: `campaign:${campaignId}`, kind: 'campaign', name: 'Diwali Sale — VIPs', sent: 3, delivered: 0, clicked: 2, orders: 2, revenue: 1500 },
    ]);
    expect(bySource.totals).toMatchObject({ sent: 3, clicked: 2, orders: 2, revenue: 1500 });
    // Store revenue: o1 (subtotal 1,200), o3, o4, o6 and the 10-day-old o7; cancelled ones left out.
    expect(bySource.store).toEqual({ orders: 5, revenue: 1200 + 500 + 999 + 300 + 450 });
    expect((await attributionReport(pool, as(), { days: 7 })).store.orders).toBe(4);
    expect((await attributionReport(pool, as(), { days: 'bad', group: 'bad' })).days).toBe(30);

    const byTemplate = await attributionReport(pool, as(), { group: 'template' });
    expect(byTemplate.rows.map((r) => [r.name, r.orders])).toEqual([['sale_link', 2]]);
    const byChannel = await attributionReport(pool, as(), { group: 'channel' });
    expect(byChannel.rows.map((r) => [r.key, r.name, r.sent])).toEqual([['channel:whatsapp', 'WhatsApp', 3]]);

    const masked = await creditedOrders(pool, as('analyst'), { days: 30, key: `campaign:${campaignId}` });
    expect(masked!.name).toBe('Diwali Sale — VIPs');
    expect(masked!.orders.map((o) => [o.revenue, o.matchMethod, o.template])).toEqual([
      [300, 'identity_window', 'sale_link'],
      [1200, 'identity_window', 'sale_link'],
    ]);
    expect(masked!.orders[0]!.contact).toBe('asha · •••• 3210');
    expect(masked!.orders[0]!.minutesToOrder).toBeGreaterThan(2 * 24 * 60 - 5);
    const full = await creditedOrders(pool, as(), { days: 30, key: `template:${byTemplate.rows[0]!.key.split(':')[1]}` });
    expect(full!.orders[1]!.contact).toBe('asha · +919876543210');
    expect(await creditedOrders(pool, as(), { key: "campaign:x' or 1=1" })).toBeNull();
    expect(await creditedOrders(pool, as(), { key: `journey:${randomUUID()}` })).toBeNull();
    // The click shows on the message itself too (contact timeline).
    const [m] = (await pool.query<{ n: number }>(`select count(*)::int as n from messages where campaign_id = $1 and first_clicked_at is not null`, [campaignId])).rows;
    expect(m!.n).toBe(2);
  });

  it('reports delivery, failures and skips in plain English', async () => {
    const msgs = (await pool.query<{ id: string; provider_message_id: string; contact_id: string; channel_account_id: string; template_id: string }>(
      `select id, provider_message_id, contact_id, channel_account_id, template_id from messages where campaign_id = $1 order by provider_message_id`,
      [campaignId],
    )).rows;
    const at = new Date();
    await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: msgs[0]!.provider_message_id, status: 'read', occurredAt: at });
    await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: msgs[1]!.provider_message_id, status: 'delivered', occurredAt: at });
    await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: msgs[2]!.provider_message_id, status: 'failed', occurredAt: at, errorCode: '131049' });
    // A message the cap held back, and an order update interrupted mid-send.
    const extra = (key: string, status: string, purpose: string, codes: { skip?: string; error?: string }) =>
      pool.query(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, purpose, template_id, campaign_id, idempotency_key, status, skip_reason, error_code)
         values ($1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8::message_status, $9, $10)`,
        [ws.workspaceId, msgs[0]!.channel_account_id, msgs[0]!.contact_id, purpose, msgs[0]!.template_id, purpose === 'marketing' ? campaignId : null, `${run}:${key}`, status, codes.skip ?? null, codes.error ?? null],
      );
    await extra('cap', 'skipped', 'marketing', { skip: 'frequency_cap' });
    await extra('cut', 'failed', 'transactional', { error: 'outcome_unknown' });

    const r = await deliveryReport(pool, as('analyst'), { days: 30, group: 'template' });
    expect(r.group).toBe('template');
    expect(r.rows).toEqual([{ key: `template:${msgs[0]!.template_id}`, name: 'sale_link', sent: 3, delivered: 2, read: 1, clicked: 2, failed: 2, pending: 0 }]);
    expect(r.failures.map((f) => [f.code, f.label, f.count, f.top])).toEqual([
      ['131049', 'Not delivered by WhatsApp (marketing limit)', 1, [{ name: 'Diwali Sale — VIPs', count: 1 }]],
      ['outcome_unknown', 'Interrupted while sending', 1, [{ name: 'Other (API and replies)', count: 1 }]],
    ]);
    expect(r.failures[0]!.fix).toMatch(/try again in a few days/);
    expect(r.skips).toMatchObject([{ code: 'frequency_cap', label: 'Message limit reached', count: 1 }]);
    const byPurpose = await deliveryReport(pool, as(), { group: 'purpose' });
    expect(byPurpose.rows.map((x) => [x.name, x.sent, x.failed])).toEqual([
      ['Marketing', 3, 1],
      ['Order and account updates', 0, 1],
    ]);
    expect(byPurpose.totals).toMatchObject({ sent: 3, delivered: 2, read: 1, failed: 2 });
    expect((await deliveryReport(pool, as(), { group: 'bad' })).group).toBe('template');
  });

  it('applies STOP and START keywords and stores replies', async () => {
    const msg = (from: string, text: string, extra: Partial<Parameters<typeof processInboundMessage>[2]> = {}) =>
      processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from, type: 'text', text, receivedAt: new Date(), ...extra });
    const stop = await msg('+919876543212', ' Stop! ', { providerMessageId: 'in.dup' });
    expect(stop).toMatchObject({ intent: 'stop', action: 'optout_marketing', contactId: c.chitra, consentChanged: true });
    expect(await consent(c.chitra!)).toBe('withdrawn');
    expect(await msg('+919876543212', 'STOP', { providerMessageId: 'in.dup' })).toMatchObject({ duplicate: true });
    expect(await msg('+919876543212', 'stop')).toMatchObject({ consentChanged: false }); // already out
    expect(await msg('+919876543212', 'START')).toMatchObject({ intent: 'start', consentChanged: true });
    expect(await consent(c.chitra!)).toBe('granted');
    const ev = await pool.query<{ source: string; actor_type: string }>(`select source, actor_type::text from consent_events where contact_id = $1 order by occurred_at desc limit 1`, [c.chitra]);
    expect(ev.rows[0]).toEqual({ source: 'inbound_opt_in_keyword', actor_type: 'contact' });

    expect(await msg('+919876543211', 'STOP ALL')).toMatchObject({ action: 'optout_all' });
    expect([await consent(c.bharat!), await consent(c.bharat!, 'transactional')]).toEqual(['withdrawn', 'withdrawn']);
    expect(await msg('+919876543211', "don't stop my delivery please")).toMatchObject({ intent: 'free_text', consentChanged: false });

    const ashaMsg = sent.find((s) => s.to === '+919876543210')!;
    expect(await msg('+919876543210', 'Yes please', { type: 'button', payload: 'more_info', contextProviderMessageId: `wamid.${ashaMsg.messageId}` })).toMatchObject({ intent: 'quick_reply' });
    expect(await msg('+919999999999', 'hello?')).toMatchObject({ contactId: null, intent: 'free_text' });
    expect(await msg('+919876543210', 'Stop promotions', { type: 'button', payload: 'optout:marketing' })).toMatchObject({ action: 'optout_marketing', consentChanged: true });

    const all = await listReplies(pool, as('support'));
    expect(all).toHaveLength(8); // the duplicate is stored once
    const button = all.find((r) => r.intent === 'quick_reply')!;
    expect(button).toMatchObject({ contactName: 'asha', campaignId, campaignName: 'Diwali Sale — VIPs', buttonPayload: 'more_info' });
    expect((await listReplies(pool, as(), { filter: 'stop' })).map((r) => r.keyword).sort()).toEqual(['optout:marketing', 'stop', 'stop', 'stop all']);
    await expect(listReplies(pool, as('analyst'))).rejects.toMatchObject({ name: 'ForbiddenError' });
    const replyTouch = await pool.query(`select 1 from attribution_touches where campaign_id = $1 and touch_type = 'reply'`, [campaignId]);
    expect(replyTouch.rowCount).toBe(1);

    // Each change of consent queued one confirmation (STOP, START, STOP ALL, Stop promotions);
    // the repeated STOP did not.
    const conf = await pool.query<{ to_address: string; action: string; text: string; purpose: string; status: string }>(
      `select to_address, rendered->>'action' as action, rendered->>'text' as text, purpose::text, status::text
         from messages where workspace_id = $1 and idempotency_key like 'auto:%' order by created_at`,
      [ws.workspaceId],
    );
    expect(conf.rows.map((r) => `${r.to_address} ${r.action}`)).toEqual([
      '+919876543212 optout_marketing',
      '+919876543212 optin_marketing',
      '+919876543211 optout_all',
      '+919876543210 optout_marketing',
    ]);
    expect(conf.rows.every((r) => r.purpose === 'service' && r.status === 'queued')).toBe(true);
    expect(conf.rows[0]!.text).toMatch(/^You won't get offers from .+ on WhatsApp anymore\. Order updates will still come\./);
    expect(await workspacesWithJourneyWork(pool)).toContain(ws.workspaceId);

    // The worker sends them as session messages.
    const texts: string[] = [];
    const r = await advanceDueEnrollments(pool, ws.workspaceId, {
      template: () => Promise.reject(new Error('no templates here')),
      session: async (_p, req) => {
        texts.push(req.text);
        return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'service' };
      },
    });
    expect(r).toMatchObject({ autoReplies: 4 });
    expect(texts).toHaveLength(4);
    const after = await pool.query(`select count(*)::int as n from messages where workspace_id = $1 and idempotency_key like 'auto:%' and status = 'sent'`, [ws.workspaceId]);
    expect(after.rows[0]).toEqual({ n: 4 });
    const queued = await pool.query(`select count(*)::int as n from messages where workspace_id = $1 and idempotency_key like 'auto:%' and status = 'queued'`, [ws.workspaceId]);
    expect(queued.rows[0]).toEqual({ n: 0 });
  });

  it('lets admins edit or turn off the confirmation replies', async () => {
    expect((await getAutoReplies(pool, as('support'))).enabled).toBe(true);
    await expect(saveAutoReplies(pool, as('marketer'), { enabled: false, texts: {} })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await saveAutoReplies(pool, as(), { enabled: true, texts: { optout_marketing: 'Done, {brand} will stop offers.', optin_marketing: '  ' } });
    const v = await getAutoReplies(pool, as());
    expect(v.texts.optout_marketing).toBe('Done, {brand} will stop offers.');
    expect(v.texts.optin_marketing).toBe(v.defaults.optin_marketing);
    await saveAutoReplies(pool, as(), { enabled: false, texts: {} });
    const res = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543212', type: 'text', text: 'stop', receivedAt: new Date(),
    });
    expect(res).toMatchObject({ consentChanged: true, confirmationQueued: false });
    await saveAutoReplies(pool, as(), { enabled: true, texts: {} });
  });

  it('lets admins add their own keywords', async () => {
    await expect(addKeywordRule(pool, as(), { pattern: 'STOP', matchType: 'exact', action: 'optout_marketing' })).rejects.toMatchObject({ code: 'exists' });
    await expect(addKeywordRule(pool, as('marketer'), { pattern: 'no more', matchType: 'exact', action: 'optout_marketing' })).rejects.toMatchObject({ name: 'ForbiddenError' });
    const id = await addKeywordRule(pool, as(), { pattern: 'No more!', matchType: 'exact', action: 'optout_marketing' });
    await expect(addKeywordRule(pool, as(), { pattern: 'no more', matchType: 'exact', action: 'optout_marketing' })).rejects.toMatchObject({ code: 'exists' });
    expect((await listKeywordRules(pool, as('marketer'))).filter((r) => !r.builtIn)).toEqual([{ id, pattern: 'no more', matchType: 'exact', action: 'optout_marketing', builtIn: false }]);
    await changeConsentManually(pool, as(), c.chitra!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked again in store' });
    const r = await processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `in.${run}.nm`, from: '+919876543212', type: 'text', text: 'no more', receivedAt: new Date() });
    expect(r).toMatchObject({ action: 'optout_marketing', consentChanged: true });
    const sim = await simulateSandboxReply(pool, as(), { phone: '98765 43211', text: 'Tell me more', button: true });
    expect(sim).toMatchObject({ intent: 'quick_reply', contactId: c.bharat });
    const linked = await listReplies(pool, as());
    expect(linked[0]).toMatchObject({ text: 'Tell me more', campaignId, buttonPayload: 'tell_me_more' });
    await expect(simulateSandboxReply(pool, as('analyst'), { phone: '9876543211', text: 'x', button: false })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await deleteKeywordRule(pool, as(), id);
    expect((await listKeywordRules(pool, as())).some((k) => k.id === id)).toBe(false);
  });
});
