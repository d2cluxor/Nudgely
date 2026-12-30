import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft, type FlowActionRequest } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  OptInError,
  OrderMessageError,
  addSandboxWhatsApp,
  changeConsentManually,
  collectFlowTriggers,
  createPool,
  createTemplate,
  createWorkspace,
  dueFlowTriggers,
  markFlowTrigger,
  recordShopifyOptIn,
  runFlowAction,
  saveTemplate,
  shopifyOptInNotices,
  shopifyOrderMessage,
  shopifyOrderMessageContext,
  shopifyShopLink,
  submitTemplate,
  upsertContact,
  type Membership,
  type ShopifyLinkRef,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shopify Flow, thank-you opt-in and admin order action (A5) against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const shop = `flow-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `flow-owner-${run}@example.test` };
  let ws: Membership;
  let link: ShopifyLinkRef;
  let asha = '';
  let bharat = '';
  let saleId = '';
  let updateId = '';
  const O = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const flow = (handle: FlowActionRequest['handle'], customerId: string, properties: Record<string, string>, runId: string = randomUUID()): FlowActionRequest => ({
    handle, shopDomain: shop, shopId: 1, actionRunId: runId, customerId, properties,
  });
  const msgs = async (contactId: string) =>
    (await pool.query<{ status: string; skip_reason: string | null; idempotency_key: string }>(`select status::text, skip_reason, idempotency_key from messages where contact_id = $1 order by created_at`, [contactId])).rows;
  const consents = async (contactId: string) =>
    (await pool.query<{ purpose: string; status: string }>(`select purpose::text, status::text from consents where contact_id = $1 and channel = 'whatsapp' order by purpose`, [contactId])).rows;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Flow Co', slug: `flow-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    await pool.query(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3)`, [ws.workspaceId, `s-${run}`, shop]);
    const l = (await shopifyShopLink(pool, shop))!;
    link = { workspaceId: l.workspaceId, storeId: l.storeId };
    asha = (await upsertContact(pool, hasher, O(), { firstName: 'Asha', phone: '9876513001', shopifyCustomerId: `7${run.replace(/\D/g, '').slice(0, 5)}1`, source: 'shopify' })).contactId;
    bharat = (await upsertContact(pool, hasher, O(), { firstName: 'Bharat', phone: '9876513002', shopifyCustomerId: `7${run.replace(/\D/g, '').slice(0, 5)}2`, source: 'shopify' })).contactId;
    await changeConsentManually(pool, O(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    const accountId = (await addSandboxWhatsApp(pool, O())).id;
    saleId = (await createTemplate(pool, O(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, O(), saleId, { ...emptyDraft('sale', 'marketing', 'en'), body: 'Hi, 20% off today. Reply STOP to opt out.' });
    await submitTemplate(pool, O(), saleId, accountId, async () => ({ externalTemplateId: 'sbx_sale', status: 'APPROVED' }));
    updateId = (await createTemplate(pool, O(), { name: 'Order update', category: 'utility', language: 'en' })).id;
    await saveTemplate(pool, O(), updateId, { ...emptyDraft('order_update', 'utility', 'en'), body: 'Your order is on its way.' });
    await submitTemplate(pool, O(), updateId, accountId, async () => ({ externalTemplateId: 'sbx_upd', status: 'APPROVED' }));
    await pool.query(
      `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, total, currency, placed_at) values ($1, $2, '5001', '#5001', $3, 999, 'INR', now()), ($1, $2, '5002', '#5002', $4, 499, 'INR', now())`,
      [ws.workspaceId, link.storeId, asha, bharat],
    );
  });
  afterAll(() => pool.end());
  const shopifyId = (n: 1 | 2) => `7${run.replace(/\D/g, '').slice(0, 5)}${n}`;

  it('Flow "Send WhatsApp template": queued once per run id, through the send gate', async () => {
    const req = flow('nudgely-send-whatsapp-template', shopifyId(1), { template_name: 'sale' }, `run-${run}-1`);
    expect(await runFlowAction(pool, hasher, link, req)).toEqual({ status: 200, body: { outcome: 'done', message: 'WhatsApp message queued.' } });
    const again = await runFlowAction(pool, hasher, link, req);
    expect(again.body).toMatchObject({ outcome: 'done', replayed: true });
    expect((await msgs(asha)).map((m) => [m.status, m.idempotency_key])).toEqual([['queued', `auto:shopify:flow:run-${run}-1`]]);
    // No marketing consent: recorded as skipped, Flow gets 200 (nothing to retry).
    const b = await runFlowAction(pool, hasher, link, flow('nudgely-send-whatsapp-template', shopifyId(2), { template_name: 'sale' }));
    expect(b).toMatchObject({ status: 200, body: { outcome: 'skipped', message: 'Not sent: no consent.' } });
    expect((await msgs(bharat)).map((m) => m.skip_reason)).toEqual(['no_consent']);
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and actor_label = 'Shopify Flow' and action = 'shopify_flow.send_whatsapp_template'`, [ws.workspaceId]);
    expect(audit.rowCount).toBe(2);
  });

  it('Flow errors the merchant must fix are 400 with a message', async () => {
    const t = await runFlowAction(pool, hasher, link, flow('nudgely-send-whatsapp-template', shopifyId(1), { template_name: 'nope' }));
    expect(t).toMatchObject({ status: 400, body: { outcome: 'failed' } });
    expect(t.body.message).toContain('nope');
    const c = await runFlowAction(pool, hasher, link, flow('nudgely-add-contact-tag', '999999999', { tag: 'vip' }));
    expect(c.body.message).toContain('not in Nudgely');
    const j = await runFlowAction(pool, hasher, link, flow('nudgely-start-journey', shopifyId(1), { event_name: 'vip.welcome' }));
    expect(j.body.message).toContain('No journey');
  });

  it('Flow "Add contact tag" and "Start Nudgely journey"', async () => {
    expect((await runFlowAction(pool, hasher, link, flow('nudgely-add-contact-tag', shopifyId(1), { tag: 'flow vip' }))).body.message).toBe('Tag “flow vip” added.');
    expect((await pool.query<{ tags: string[] }>(`select tags from contacts where id = $1`, [asha])).rows[0]!.tags).toContain('flow vip');
    await pool.query(
      `insert into journeys (workspace_id, name, status, trigger_type, trigger_filter) values ($1, 'VIP welcome', 'active', 'api_event', $2)`,
      [ws.workspaceId, { op: 'and', rules: [{ field: 'event.name', operator: 'eq', value: 'vip.welcome' }] }],
    );
    const r = await runFlowAction(pool, hasher, link, flow('nudgely-start-journey', shopifyId(1), { event_name: 'vip.welcome' }));
    expect(r.body).toMatchObject({ outcome: 'done', message: 'Started “VIP welcome”.' });
    const ev = await pool.query(`select payload from domain_events where workspace_id = $1 and event_type = 'api.event' and contact_id = $2`, [ws.workspaceId, asha]);
    expect(ev.rows[0].payload).toMatchObject({ name: 'vip.welcome', properties: { source: 'shopify_flow' } });
  });

  it('thank-you opt-in: order updates only, marketing only when ticked, with notice and evidence', async () => {
    const n = await shopifyOptInNotices(pool, link);
    expect(n.transactional.version).toBe('shopify-optin-default-1');
    const base = { orderId: '6001', phone: '+91 98765 13009', orderUpdates: true as const, marketing: false, transactionalNotice: n.transactional.version, marketingNotice: null, target: 'purchase.thank-you.block.render' as const };
    const meta = { shop, customerGid: null, tokenId: 'jti-1' };
    const a = await recordShopifyOptIn(pool, hasher, link, base, meta);
    expect(a.granted).toEqual(['transactional']);
    expect(await consents(a.contactId)).toEqual([{ purpose: 'transactional', status: 'granted' }]);
    const ev = await pool.query<{ source: string; notice_version: string; evidence: Record<string, unknown> }>(`select source, notice_version, evidence from consent_events where contact_id = $1`, [a.contactId]);
    expect(ev.rows[0]).toMatchObject({ source: 'shopify_thank_you', notice_version: 'shopify-optin-default-1', evidence: { order_id: '6001', checkbox: 'order_updates', shop } });
    const b = await recordShopifyOptIn(pool, hasher, link, { ...base, marketing: true, marketingNotice: n.marketing.version, target: 'customer-account.order-status.block.render' }, meta);
    expect(b).toMatchObject({ contactId: a.contactId, granted: ['marketing'], already: ['transactional'] });
    await expect(recordShopifyOptIn(pool, hasher, link, { ...base, transactionalNotice: 'old' }, meta)).rejects.toBeInstanceOf(OptInError);
    await expect(recordShopifyOptIn(pool, hasher, link, { ...base, phone: '123' }, meta)).rejects.toMatchObject({ code: 'invalid_phone' });
    // The order's own contact is used when the phone matches.
    const c = await recordShopifyOptIn(pool, hasher, link, { ...base, orderId: '5002', phone: '9876513002' }, meta);
    expect(c.contactId).toBe(bharat);
  });

  it('admin order action: context, preview and a send that respects consent', async () => {
    const ctx = await shopifyOrderMessageContext(pool, link, '5001');
    expect(ctx.contact).toMatchObject({ id: asha, consent: { marketing: 'granted' } });
    expect(ctx.templates.map((t) => t.name).sort()).toEqual(['order_update', 'sale']);
    const p = await shopifyOrderMessage(pool, hasher, link, { orderId: '5001', templateId: saleId, variables: {} }, { preview: true, staffUserId: '42', requestId: 'r1' });
    expect(p).toEqual({ preview: 'Hi, 20% off today. Reply STOP to opt out.', missing: [] });
    // Bharat agreed to order updates on the thank-you page, but not offers: the offer is skipped.
    const m = await shopifyOrderMessage(pool, hasher, link, { orderId: '5002', templateId: saleId, variables: {} }, { preview: false, staffUserId: '42', requestId: `r2-${run}` });
    expect(m.sent).toMatchObject({ status: 'skipped', skipReason: 'no_consent' });
    const u = await shopifyOrderMessage(pool, hasher, link, { orderId: '5002', templateId: updateId, variables: {} }, { preview: false, staffUserId: '42', requestId: `r3-${run}` });
    expect(u.sent).toMatchObject({ status: 'queued' });
    const audit = await pool.query(`select actor_label from audit_logs where workspace_id = $1 and action = 'shopify_admin.message_sent'`, [ws.workspaceId]);
    expect(audit.rows.map((r) => r.actor_label)).toEqual(['Shopify admin (staff 42)', 'Shopify admin (staff 42)']);
    await expect(shopifyOrderMessage(pool, hasher, link, { orderId: '0000', templateId: saleId, variables: {} }, { preview: true, staffUserId: null, requestId: 'x' })).rejects.toBeInstanceOf(OrderMessageError);
  });

  it('Flow triggers: opt-ins become outbox rows once, only for Shopify customers', async () => {
    await pool.query(`delete from shopify_flow_cursors where workspace_id = $1`, [ws.workspaceId]);
    const queued = await collectFlowTriggers(pool, ws.workspaceId, { appBaseUrl: 'https://app.example.com' });
    expect(queued).toBeGreaterThanOrEqual(2); // asha marketing (setup) and bharat order updates
    expect(await collectFlowTriggers(pool, ws.workspaceId, { appBaseUrl: 'https://app.example.com' })).toBe(0);
    const due = await dueFlowTriggers(pool, ws.workspaceId);
    const ids = due.map((d) => d.payload.customer_id);
    expect(ids).toContain(Number(shopifyId(1)));
    expect(ids).toContain(Number(shopifyId(2)));
    // The thank-you contact (+91 98765 13009) has no Shopify customer id: left out.
    expect(due.every((d) => d.handle === 'nudgely-customer-opted-in')).toBe(true);
    await markFlowTrigger(pool, ws.workspaceId, due[0]!.id, null);
    await markFlowTrigger(pool, ws.workspaceId, due[1]!.id, 'bad_request: no such trigger', false);
    const rows = await pool.query<{ status: string }>(`select status from shopify_flow_triggers where id = any($1) order by status`, [[due[0]!.id, due[1]!.id]]);
    expect(rows.rows.map((r) => r.status)).toEqual(['failed', 'sent']);
  });
});
