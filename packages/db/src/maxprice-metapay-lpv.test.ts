/* eslint-disable @typescript-eslint/no-explicit-any -- assertions walk stored jsonb */
import { randomBytes, randomUUID } from 'node:crypto';
import { emptyDraft, routeMetaWebhook, type PaymentLookup } from '@nudgely/core';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  campaignMaxPriceView,
  changeConsentManually,
  connectMetaWhatsApp,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getMaxPriceSettings,
  linkOpenReport,
  listPayConfigs,
  markTemplateBid,
  maxPriceUnavailable,
  processWhatsAppEvents,
  reconcileWaPayments,
  recordMessageStatus,
  requestChatPaymentRefund,
  requestPayment,
  runTemplateCapChanges,
  saveMaxPriceSettings,
  savePayConfig,
  savePaySettings,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  setCampaignMaxPrice,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  withRole,
  withWorkspace,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('G11 max price, G12 pay in chat, A6 link opens against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const wabaId = `9433${digits}`;
  const phoneNumberId = `9466${digits}`;
  const owner = { id: randomUUID(), email: `g11-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let templateId = '';
  let segmentId = '';
  const c: Record<string, string> = {};
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const sent: SendRequest[] = [];
  const fakeSend = async (_provider: string, req: SendRequest): Promise<SendOutcome> => {
    sent.push(req);
    return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'marketing', route: 'mm_api' };
  };
  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [
          s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice),
        ]),
      );
  };
  const messagesChange = (value: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: wabaId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
  });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `g11-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours, freq_caps)
       values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}', '{"marketing": {"whatsapp": {"max": 0, "weekly_max": 0}}}')`,
      [ws.workspaceId],
    );
    accountId = (
      await connectMetaWhatsApp(pool, vault, as(), { wabaId, phoneNumberId, accessToken: `EAAG${'d'.repeat(80)}`, phoneE164: '+919800000098', verifiedName: 'Chai Co' })
    ).id;
    for (const [k, phone] of [['asha', `+91987${digits.slice(-7)}`], ['bharat', `+91986${digits.slice(-7)}`]] as const) {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone, tags: ['g11'], source: 'manual' })).contactId!;
      await changeConsentManually(pool, as(), c[k]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    // Asha is a likely buyer by the existing predictions.
    await withWorkspace(pool, sys(), (db) => db.query(`update contacts set p_alive = 0.9, expected_orders_90d = 0.8 where id = $1`, [c.asha]));
    segmentId = (await createSegment(pool, as(), { name: 'G11', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'g11' }] } })).id;
    templateId = (await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, { ...emptyDraft('g11_sale', 'marketing', 'en'), body: 'New arrivals are here. Reply STOP to opt out.' });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({ externalTemplateId: `17336${digits}`, status: 'APPROVED' }));
  });
  afterAll(() => pool.end());

  async function startRun(name: string): Promise<{ campaignId: string; runId: string }> {
    const id = await createCampaign(pool, as(), { name, segmentId });
    await updateCampaign(pool, as(), id, { name, segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    return { campaignId: id, runId: '' };
  }
  async function go(id: string): Promise<string> {
    await scheduleCampaign(pool, as(), id);
    const runId = await startCampaign(pool, ws.workspaceId, id);
    expect(runId).toBeTruthy();
    return runId!;
  }
  async function sendAll(runId: string) {
    for (let i = 0; i < 5; i++) if ((await sendRunBatch(pool, ws.workspaceId, runId, fakeSend, { limit: 50 })).state === 'done') break;
  }

  // -- G11 ------------------------------------------------------------------------------------
  it('validates brand max price settings and campaign caps', async () => {
    await expect(saveMaxPriceSettings(pool, as(), { enabled: true, defaultCapPaise: null, unavailableAction: 'skip', buyerCapPaise: null })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveMaxPriceSettings(pool, as(), { enabled: true, defaultCapPaise: 70, unavailableAction: 'skip', buyerCapPaise: 50 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveMaxPriceSettings(pool, as('support'), { enabled: true, defaultCapPaise: 70, unavailableAction: 'skip', buyerCapPaise: 100 })).rejects.toThrow();
    const s = await saveMaxPriceSettings(pool, as(), { enabled: true, defaultCapPaise: 70, unavailableAction: 'send_uncapped', buyerCapPaise: 100 });
    expect(s).toMatchObject({ enabled: true, defaultCapPaise: 70, buyerCapPaise: 100, unsupportedCountries: [] });
  });

  let firstCampaign = '';
  it('sets the template cap at the highest tier and sends a lower multiplier to everyone else', async () => {
    const { campaignId } = await startRun('Capped sale');
    firstCampaign = campaignId;
    await expect(setCampaignMaxPrice(pool, as(), campaignId, { mode: 'custom', capPaise: null, buyerCapPaise: null })).rejects.toMatchObject({ code: 'invalid' });
    const view = await campaignMaxPriceView(pool, as(), campaignId, 2);
    expect(view).toMatchObject({ effective: { capPaise: 70, buyerCapPaise: 100 }, notApplied: null });
    expect(view!.estimate).toMatchObject({ upToInr: 1.7, buyers: 1, others: 1 }); // ₹1.00 + ₹0.70
    const runId = await go(campaignId);
    // Before sending, the worker sets the template's cap at Meta: ₹1.00 a message = 100000.
    const changes = await runTemplateCapChanges(pool, ws.workspaceId, runId);
    expect(changes).toEqual([expect.objectContaining({ templateId, bidAmount: 100000 })]);
    await markTemplateBid(pool, ws.workspaceId, templateId, 100000);
    expect(await runTemplateCapChanges(pool, ws.workspaceId, runId)).toEqual([]);
    sent.length = 0;
    await sendAll(runId);
    const byContact = async (contactId: string) =>
      (await pool.query<{ id: string; max_price_paise: number | null }>(`select id, max_price_paise from messages where campaign_id = $1 and contact_id = $2`, [campaignId, contactId])).rows[0]!;
    const a = await byContact(c.asha!);
    const b = await byContact(c.bharat!);
    expect(a.max_price_paise).toBe(100);
    expect(b.max_price_paise).toBe(70);
    expect(sent.find((r) => r.messageId === a.id)?.bidMultiplier).toBeUndefined(); // the template's own cap
    expect(sent.find((r) => r.messageId === b.id)?.bidMultiplier).toBe(0.7);
  });

  it('records the price Meta reports and shows it on the campaign', async () => {
    const m = (await pool.query<{ id: string }>(`select id from messages where campaign_id = $1 order by id`, [firstCampaign])).rows;
    for (const [i, x] of m.entries())
      await recordMessageStatus(pool, ws.workspaceId, {
        providerMessageId: `wamid.${x.id}`, status: 'delivered', occurredAt: new Date(),
        pricing: { category: 'marketing_lite_dynamic', billable: true, type: 'regular', cost: { amount: i ? 0.6 : 0.9, currency: 'INR' } },
      });
    const view = await campaignMaxPriceView(pool, as(), firstCampaign, 0);
    expect(view!.actual).toMatchObject({ delivered: 2, priced: 2, totalInr: 1.5, avgInr: 0.75, capped: 2 });
  });

  it('remembers 131065 per country and skips those customers when the brand chose skip', async () => {
    const m = (await pool.query<{ id: string }>(`select id from messages where campaign_id = $1 limit 1`, [firstCampaign])).rows[0]!;
    expect(await maxPriceUnavailable(pool, ws.workspaceId, m.id)).toMatchObject({ action: 'send_uncapped', country: 'IN', templateId });
    expect((await getMaxPriceSettings(pool, as())).unsupportedCountries).toEqual(['IN']);
    await saveMaxPriceSettings(pool, as(), { enabled: true, defaultCapPaise: 70, unavailableAction: 'skip', buyerCapPaise: 100 });
    const { campaignId } = await startRun('Second sale');
    const runId = await go(campaignId);
    sent.length = 0;
    await sendAll(runId);
    expect(sent).toHaveLength(0);
    const r = await pool.query<{ status: string; skip_reason: string }>(`select status::text, skip_reason from messages where campaign_id = $1`, [campaignId]);
    expect(r.rows.map((x) => x.skip_reason)).toEqual(['max_price_unavailable', 'max_price_unavailable']);
  });

  it('turns caps off for a campaign with max price off (template back to the rate card)', async () => {
    await withWorkspace(pool, sys(), (db) => db.query(`update max_price_settings set unsupported_countries = '{}'`));
    const { campaignId } = await startRun('Uncapped sale');
    await setCampaignMaxPrice(pool, as(), campaignId, { mode: 'off', capPaise: null, buyerCapPaise: null });
    const runId = await go(campaignId);
    expect(await runTemplateCapChanges(pool, ws.workspaceId, runId)).toEqual([expect.objectContaining({ templateId, bidAmount: null })]);
    await markTemplateBid(pool, ws.workspaceId, templateId, null);
    sent.length = 0;
    await sendAll(runId);
    expect(sent.every((r) => r.bidMultiplier === undefined)).toBe(true);
  });

  // -- A6 -------------------------------------------------------------------------------------
  it('stores Meta click and page view events once, maps them to the message, and reports them', async () => {
    const msg = (await pool.query<{ id: string }>(`select id from messages where campaign_id = $1 order by id limit 1`, [firstCampaign])).rows[0]!;
    const code = `G${digits}`.slice(0, 10).padEnd(10, 'x');
    await withWorkspace(pool, sys(), (db) =>
      db.query(`insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at)
                select $1, $2, m.id, m.created_at, 'https://chai.example/sale', now() + interval '1 day' from messages m where m.id = $3`, [ws.workspaceId, code, msg.id]),
    );
    // The customer opens our short link; Meta appended its click id.
    const r = await withRole(pool, 'app_ingress', (db) => db.query<{ url: string }>('select app.follow_short_link_mm($1, false, $2) as url', [code, `clk-${run}`]));
    expect(r.rows[0]!.url).toBe('https://chai.example/sale');
    const ts = String(Math.floor(Date.now() / 1000));
    const view = { action_type: 'landing_page_view', timestamp: ts, marketing_messages_link_click_data: { tracking_token: `tok-${run}` } };
    await ingest(messagesChange({
      user_actions: [
        { action_type: 'marketing_messages_link_click', timestamp: ts, marketing_messages_link_click_data: { click_component: 'cta', click_id: `clk-${run}`, tracking_token: `tok-${run}` } },
        view,
      ],
    }));
    await ingest(messagesChange({ user_actions: [view] })); // Meta delivers the view again
    await withRole(pool, 'app_ingress', (db) =>
      db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, 'user_actions', $2, true, '{}'::jsonb, $3::jsonb)`, [
        phoneNumberId, `ua:retry-${run}`, JSON.stringify({ type: 'user_action', action: view }),
      ]),
    );
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    const ev = await pool.query<{ action: string; message_id: string | null; match_method: string | null; campaign_id: string | null }>(
      `select action, message_id, match_method, campaign_id from mm_link_events where workspace_id = $1 order by action`, [ws.workspaceId],
    );
    expect(ev.rows).toEqual([
      { action: 'click', message_id: msg.id, match_method: 'click_id', campaign_id: firstCampaign },
      { action: 'landing_page_view', message_id: msg.id, match_method: 'tracking_token', campaign_id: firstCampaign },
    ]);
    const rep = await linkOpenReport(pool, as(), { campaignId: firstCampaign });
    expect(rep).toMatchObject({ delivered: 2, clicks: 1, pageViews: 1, slowPage: false, unmatchedViews: 0 });
    expect((await linkOpenReport(pool, as(), { templateId }))!.pageViews).toBe(1);
  });

  // -- G12 ------------------------------------------------------------------------------------
  it('uses each WhatsApp number’s own payment configuration, and refuses Cashfree for in-chat payments', async () => {
    await savePaySettings(pool, as(), { enabled: true, provider: 'razorpay', configurationName: 'brand-default', goodsType: 'physical-goods', expiryMinutes: 60, autoProcessing: true });
    await expect(savePayConfig(pool, as(), accountId, { provider: 'cashfree', configurationName: 'cf' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(savePayConfig(pool, as('support'), accountId, { provider: 'payu', configurationName: 'waba-payu' })).rejects.toThrow();
    await savePayConfig(pool, as(), accountId, { provider: 'payu', configurationName: 'waba-payu' });
    expect((await listPayConfigs(pool, as())).find((x) => x.channelAccountId === accountId)).toMatchObject({ provider: 'payu', configurationName: 'waba-payu' });
    // Open the 24-hour window, then request a payment.
    const wa = (await pool.query<{ phone_e164: string }>(`select phone_e164 from contacts where id = $1`, [c.asha])).rows[0]!.phone_e164.slice(1);
    await ingest(messagesChange({ contacts: [{ wa_id: wa, profile: { name: 'Asha' } }], messages: [{ id: `wamid.in${run}`, from: wa, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Pay here?' } }] }));
    await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher });
    const r = await requestPayment(pool, as('support'), c.asha!, { items: [{ name: 'Chai', amountPaise: 50000, quantity: 1 }], shippingPaise: 0, discountPaise: 0, taxPaise: 0 });
    const row = (await pool.query<{ provider: string; configuration_name: string }>(`select provider, configuration_name from wa_payment_requests where id = $1`, [r.id])).rows[0]!;
    expect(row).toEqual({ provider: 'payu', configuration_name: 'waba-payu' });
    const m = (await pool.query<{ rendered: any }>(`select m.rendered from messages m where m.id = $1`, [r.messageId])).rows[0]!;
    expect(m.rendered.interactive.parameters.payment_settings[0].payment_gateway).toMatchObject({ type: 'payu', configuration_name: 'waba-payu' });
    // Removing the number's configuration goes back to the brand default.
    await savePayConfig(pool, as(), accountId, { provider: 'payu', configurationName: '' });
    expect((await listPayConfigs(pool, as())).find((x) => x.channelAccountId === accountId)?.configurationName).toBeNull();
  });

  it('reconciles: a late payment on an expired request becomes paid (order card updated); a changed amount is flagged', async () => {
    const mk = async (amount: number) =>
      requestPayment(pool, as('support'), c.asha!, { items: [{ name: 'Tea', amountPaise: amount, quantity: 1 }], shippingPaise: 0, discountPaise: 0, taxPaise: 0 });
    const late = await mk(30000);
    const paid = await mk(40000);
    await withWorkspace(pool, sys(), async (db) => {
      await db.query(`update wa_payment_requests set status = 'expired', expires_at = now() - interval '2 hours', check_after = null where id = $1`, [late.id]);
      await db.query(`update wa_payment_requests set status = 'paid', paid_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1`, [paid.id]);
    });
    const lookup = async ({ referenceId }: { referenceId: string }): Promise<PaymentLookup> => ({
      referenceId, status: 'captured', amountPaise: referenceId === late.referenceId ? 30000 : 39000, currency: 'INR',
      transactions: [{ id: `tx-${referenceId}`, pgTransactionId: 'pay_ABC123', status: 'success', method: 'upi' }],
    });
    const sum = await reconcileWaPayments(pool, ws.workspaceId, lookup);
    expect(sum).toMatchObject({ paidLate: 1, mismatch: 1 });
    const rows = await pool.query<{ id: string; status: string; order_status: string; reconcile_result: string }>(
      `select id, status, order_status, reconcile_result from wa_payment_requests where id = any($1::uuid[])`, [[late.id, paid.id]],
    );
    expect(rows.rows.find((x) => x.id === late.id)).toMatchObject({ status: 'paid', order_status: 'processing', reconcile_result: 'paid_late' });
    expect(rows.rows.find((x) => x.id === paid.id)).toMatchObject({ reconcile_result: 'mismatch' });
    const card = await pool.query(`select 1 from messages where idempotency_key = $1`, [`auto:order-status:${late.referenceId}:processing`]);
    expect(card.rowCount).toBe(1);
    // Not reconciled twice.
    expect((await reconcileWaPayments(pool, ws.workspaceId, lookup)).checked).toBe(0);
    // A refund needs the same gateway connected in Nudgely.
    await expect(requestChatPaymentRefund(pool, vault, {}, as(), { requestId: late.id, amountPaise: 10000 })).rejects.toMatchObject({ message: expect.stringMatching(/Connect Razorpay/) });
  });
});
