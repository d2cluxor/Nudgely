import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  abandonCheckouts,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  changeConsentManually,
  connectIntegration,
  createPool,
  createTemplate,
  createWorkspace,
  disconnectIntegration,
  dispatchDomainEvents,
  installPlaybook,
  listIntegrations,
  playbookSetup,
  processIntegrationEvents,
  recentIntegrationEvents,
  saveTemplate,
  setJourneyStatus,
  starterTemplates,
  submitTemplate,
  upsertContact,
  withRole,
  workspacesWithPendingIntegrationEvents,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

describe.skipIf(!url)('app integrations (Shiprocket, Shopflo, GoKwik, Judge.me) against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `int-owner-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `int-mkt-${run}@example.test` };
  let ws: Membership;
  let asha = '';
  let orderId = '';
  let fulfillmentId = '';
  const keys: Record<string, string> = {};
  let token = '';
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'utility' };
    },
    session: async (_p, req) => ({ ok: true, providerMessageId: `test.${req.messageId}` }),
  };
  const as = (who = owner, role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: who.id, role });
  let n = 0;
  const post = (app: string, body: unknown, opts: { key?: string; tokens?: string[] } = {}) =>
    withRole(pool, 'app_ingress', (db) =>
      db.query<{ outcome: string }>(`select outcome from app.ingest_inbound_event('app_webhook', $1, 'webhook', $2, true, '{}'::jsonb, $3::jsonb)`, [
        opts.key ?? keys[app],
        `app:${run}:${n++}`,
        JSON.stringify({ key: opts.key ?? keys[app], body, token_sha256: (opts.tokens ?? []).map(sha) }),
      ]),
    ).then((r) => r.rows[0]!.outcome);
  type Comp = { type: string; parameters?: Array<{ text?: string }> };
  const body = (name: string) =>
    ((sent.find((s) => s.templateName === name)?.components ?? []) as Comp[]).find((c) => c.type === 'body')?.parameters?.map((p) => p.text ?? '');
  const runJourneys = async () => {
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, marketer.id, marketer.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `int-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'marketer')`, [ws.workspaceId, marketer.id]);
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}, "utility": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', email: 'asha@example.test', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    const store = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'active') returning id`, [
        ws.workspaceId,
        `s-${run}`,
        `${run}.myshopify.com`,
      ])
    ).rows[0]!.id;
    orderId = (
      await pool.query<{ id: string }>(
        `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, total, currency, placed_at) values ($1, $2, $3, '#1042', $4, 998, 'INR', now()) returning id`,
        [ws.workspaceId, store, `o-${run}`, asha],
      )
    ).rows[0]!.id;
    fulfillmentId = (
      await pool.query<{ id: string }>(
        `insert into fulfillments (workspace_id, order_id, external_id, status, shipment_status, tracking_number) values ($1, $2, 'f1', 'success', 'in_transit', 'AWB1') returning id`,
        [ws.workspaceId, orderId],
      )
    ).rows[0]!.id;
    for (const k of ['ndr_delivery_failed', 'review_thank_you', 'review_low_rating']) {
      const draft = starterTemplates('https://go.nudgely.test')[k]!;
      const { id } = await createTemplate(pool, as(), { name: k, category: draft.category, language: 'en' });
      await saveTemplate(pool, as(), id, draft);
      await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
    }
    for (const k of ['ndr_delivery_failed', 'review_thank_you', 'review_low_rating']) {
      const setup = await playbookSetup(pool, as(), k);
      const id = await installPlaybook(pool, as(), k, { templates: Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? ''])) });
      await setJourneyStatus(pool, as(), id, 'active');
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects each app once; only managers can; only Shiprocket gets a token; reconnecting changes the address', async () => {
    await expect(connectIntegration(pool, as(marketer, 'marketer'), 'shiprocket')).rejects.toBeTruthy();
    await expect(connectIntegration(pool, as(), 'nope')).rejects.toBeTruthy();
    const first = await connectIntegration(pool, as(), 'shiprocket');
    const again = await connectIntegration(pool, as(), 'shiprocket');
    expect(again.integration.webhookKey).not.toBe(first.integration.webhookKey);
    expect(again.integration.webhookKey).toMatch(/^[0-9a-f]{40}$/);
    expect(again.token).toMatch(/^nut_[0-9a-f]{48}$/);
    keys.shiprocket = again.integration.webhookKey;
    token = again.token!;
    for (const app of ['shopflo', 'gokwik', 'judgeme']) {
      const c = await connectIntegration(pool, as(), app);
      expect(c.token).toBeNull();
      keys[app] = c.integration.webhookKey;
    }
    expect((await listIntegrations(pool, as())).map((i) => i.app).sort()).toEqual(['gokwik', 'judgeme', 'shiprocket', 'shopflo']);
  });

  it('Shiprocket: rejects a missing/wrong token, matches by AWB or order number, updates the parcel and sends the NDR message once', async () => {
    const ndr = { awb: 'AWB1', courier_name: 'Delhivery', shipment_status: 'UNDELIVERED', shipment_status_id: 21, current_status_id: 21, current_timestamp: '28 12 2026 18:05:00', order_id: '1042', undelivered_reason: 'Customer not available', delivery_attempt_count: 1 };
    expect(await post('shiprocket', ndr, { tokens: ['nut_wrong'] })).toBe('accepted');
    expect(await post('shiprocket', ndr, { key: 'f'.repeat(40) })).toBe('unrouted');
    expect(await workspacesWithPendingIntegrationEvents(pool, 1000)).toContain(ws.workspaceId);
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ rejected: 1, applied: 0 });

    await post('shiprocket', ndr, { tokens: [token] });
    await post('shiprocket', ndr, { tokens: ['Bearer x', token] }); // the same update again
    await post('shiprocket', { awb: '123456', shipment_status_id: 7 }, { tokens: [token] }); // Shiprocket's test webhook
    await post('shiprocket', { awb: 'NOPE', shipment_status_id: 17, order_id: '9999' }, { tokens: [token] });
    const r = await processIntegrationEvents(pool, hasher, ws.workspaceId);
    expect(r).toMatchObject({ applied: 1, duplicate: 1, ignored: 1, waiting: 1, no_match: 0, failed: 0 });
    // The unmatched update is retried (the order may still be syncing); on the last try it is recorded.
    await pool.query(`update inbound_events set attempts = 4, processed_at = now() - interval '1 hour' where workspace_id = $1 and status = 'failed' and last_error = 'not_matched_yet'`, [ws.workspaceId]);
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ no_match: 1, waiting: 0 });
    await runJourneys();
    expect(body('ndr_delivery_failed')).toEqual(['Asha', 'Delhivery', '#1042', 'Customer not available']);
    expect((await pool.query(`select shipment_status from fulfillments where id = $1`, [fulfillmentId])).rows[0].shipment_status).toBe('attempted_delivery');

    // Matched by order number but with another AWB (a split order): the known parcel is left alone.
    await post('shiprocket', { awb: 'OTHER', shipment_status_id: 17, current_timestamp: '29 12 2026 09:00:00', order_id: '1042_77' }, { tokens: [token] });
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1 });
    expect((await pool.query(`select shipment_status from fulfillments where id = $1`, [fulfillmentId])).rows[0].shipment_status).toBe('attempted_delivery');
    // Out for delivery for this parcel → the order status event.
    await post('shiprocket', { awb: 'AWB1', shipment_status_id: 17, current_timestamp: '29 12 2026 09:30:00' }, { tokens: [token] });
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1 });
    const ev = await pool.query(`select payload from domain_events where workspace_id = $1 and event_type = 'fulfillment.status_changed' order by id desc limit 1`, [ws.workspaceId]);
    expect(ev.rows[0].payload).toMatchObject({ order_id: orderId, shipment_status: 'out_for_delivery', source: 'shiprocket' });
    expect(sent.filter((s) => s.templateName === 'ndr_delivery_failed')).toHaveLength(1);
    // RTO initiated: kept on the order for COD risk outcomes.
    await post('shiprocket', { awb: 'AWB1', shipment_status_id: 9, current_timestamp: '30 12 2026 10:00:00' }, { tokens: [token] });
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1 });
    expect((await pool.query(`select returned_at from orders where id = $1`, [orderId])).rows[0].returned_at).not.toBeNull();
  });

  it('Shopflo / GoKwik: abandoned carts become checkouts (contact created) and the sweep marks them abandoned', async () => {
    await post('shopflo', {
      event_name: 'checkout_abandoned',
      checkout_id: 'sf-1',
      abandoned_checkout_url: 'https://checkout.shopflo.co/?tokenId=abc',
      phone: '+919811100001',
      updated_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
      line_items: [{ price: 499, id: 1, quantity: 2, title: 'Masala Chai' }],
      customer: { first_name: 'Ravi', phone: '+919811100001' },
      currency: 'INR',
      total_price: 998,
    });
    await post('gokwik', { event: 'abandoned_cart', data: { cart_id: 'gk-1', mobile: '9811100002', checkout_url: 'https://pay.example/c/1', cart_value: 450 } });
    await post('gokwik', { event: 'order_placed', cart_id: 'gk-1', phone: '9811100002' });
    await post('shopflo', { event_name: 'checkout_abandoned', checkout_id: 'sf-2' });
    const r = await processIntegrationEvents(pool, hasher, ws.workspaceId);
    expect(r).toMatchObject({ applied: 2, ignored: 2, failed: 0 });
    const rows = await pool.query<{ source: string; status: string; total: string; recovery_url: string; first_name: string | null }>(
      `select k.source, k.status, k.total::text, k.recovery_url, c.first_name from checkouts k join contacts c on c.id = k.contact_id where k.workspace_id = $1 order by k.source`,
      [ws.workspaceId],
    );
    expect(rows.rows).toEqual([
      { source: 'gokwik', status: 'open', total: '450.00', recovery_url: 'https://pay.example/c/1', first_name: null },
      { source: 'shopflo', status: 'open', total: '998.00', recovery_url: 'https://checkout.shopflo.co/?tokenId=abc', first_name: 'Ravi' },
    ]);
    expect(await abandonCheckouts(pool, ws.workspaceId)).toMatchObject({ abandoned: 1 });
  });

  it('Judge.me: thanks 4–5 star reviewers, follows up on 1–2 stars, skips people who are not contacts', async () => {
    await post('judgeme', { review: { id: 501, rating: 5, title: 'Lovely', reviewer: { name: 'Asha', email: 'ASHA@example.test' }, product_title: 'Masala Chai' } });
    await post('judgeme', { review: { id: 502, rating: 1, reviewer: { email: 'asha@example.test' }, product_title: 'Green Tea' } });
    await post('judgeme', { review: { id: 503, rating: 3, reviewer: { email: 'asha@example.test' } } });
    await post('judgeme', { review: { id: 504, rating: 5, reviewer: { email: 'stranger@example.test' } } });
    await post('judgeme', { review: { id: 501, rating: 5, reviewer: { email: 'asha@example.test' } } });
    const r = await processIntegrationEvents(pool, hasher, ws.workspaceId);
    expect(r).toMatchObject({ applied: 3, no_match: 1, duplicate: 1 });
    await runJourneys();
    expect(body('review_thank_you')).toEqual(['Masala Chai', 'Asha', 'Chai Co']);
    expect(body('review_low_rating')).toEqual(['Asha', 'Green Tea']);
    expect(sent.filter((s) => s.templateName.startsWith('review_'))).toHaveLength(2);
    const recent = await recentIntegrationEvents(pool, as());
    expect(recent.find((e) => e.app === 'judgeme' && e.status === 'no_match')?.reason).toBe('reviewer_is_not_a_contact');
    expect((await listIntegrations(pool, as())).find((i) => i.app === 'judgeme')?.eventsReceived).toBe(5);
  });

  it('stops taking events after disconnecting', async () => {
    await disconnectIntegration(pool, as(), 'judgeme');
    expect(await post('judgeme', { review: { id: 9, rating: 5 } })).toBe('unrouted');
    await expect(disconnectIntegration(pool, as(), 'judgeme')).rejects.toBeTruthy();
  });
});
