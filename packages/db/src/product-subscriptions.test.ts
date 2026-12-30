import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { SUBSCRIPTION_ORDER_TAG, parseSubActionPayload } from '@nudgely/core';
import type {
  CreateMandateInput,
  GatewayCharge,
  GatewayKeys,
  GatewayMandate,
  SubscriptionGatewayProvider,
  SubscriptionWebhookEvent,
} from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  createPool,
  createWorkspace,
  getSubscriptionSetup,
  listProductSubscriptions,
  pendingSubscriptionOrders,
  processInboundMessage,
  recentSubscriptionEvents,
  recordSubscriptionOrder,
  requestSubscriptionAction,
  rotateSubscriptionWebhookSecret,
  runSubscriptionWork,
  saveSubscriptionPlan,
  subscriptionOverview,
  upsertContact,
  withWorkspace,
  workspacesWithSubscriptionWork,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** Like the adapters' sandbox gateway (the db package cannot import adapters). */
class FakeGateway implements SubscriptionGatewayProvider {
  readonly provider = 'sandbox' as const;
  readonly schedule = 'merchant' as const;
  readonly calls: Array<{ op: string; id?: string; amount?: number; ref?: string }> = [];
  async createMandate(_k: GatewayKeys, input: CreateMandateInput): Promise<GatewayMandate> {
    this.calls.push({ op: 'create', ref: input.referenceId, amount: input.amount });
    return { id: `sbx_sub_${input.referenceId.replace(/-/g, '').slice(0, 20)}`, status: 'created' };
  }
  async fetchMandate(_k: GatewayKeys, id: string): Promise<GatewayMandate> {
    return { id, status: 'active' };
  }
  async pause(_k: GatewayKeys, id: string) {
    this.calls.push({ op: 'pause', id });
  }
  async resume(_k: GatewayKeys, id: string) {
    this.calls.push({ op: 'resume', id });
  }
  async cancel(_k: GatewayKeys, id: string) {
    this.calls.push({ op: 'cancel', id });
  }
  async charge(_k: GatewayKeys, input: { mandateId: string; referenceId: string; amount: number }): Promise<GatewayCharge> {
    this.calls.push({ op: 'charge', id: input.mandateId, ref: input.referenceId, amount: input.amount });
    const fail = Math.round(input.amount * 100) % 100 === 13;
    return { id: `pay_${input.referenceId.slice(0, 12)}`, status: fail ? 'failed' : 'paid', providerStatus: fail ? 'FAILED' : 'SUCCESS' };
  }
  async cancelCharge(_k: GatewayKeys, input: { mandateId: string; referenceId: string }) {
    this.calls.push({ op: 'cancel_charge', id: input.mandateId, ref: input.referenceId });
  }
  verifyWebhook(raw: string, headers: Record<string, string>, secret: string): SubscriptionWebhookEvent[] | null {
    const want = createHmac('sha256', secret).update(raw).digest('hex');
    if (headers['x-sandbox-signature'] !== want) return null;
    const b = JSON.parse(raw) as { type: string; subscription_id: string; status: string };
    return [{ eventId: `sbx:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`, type: b.type, subscriptionId: b.subscription_id, status: b.status, payment: null, occurredAt: new Date() }];
  }
}

describe.skipIf(!url)('subscriptions on WhatsApp (G10) against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const gw = new FakeGateway();
  const gateways = { sandbox: gw };
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sub-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let storeId = '';
  let contactId = '';
  const variants: string[] = [];
  let secret = '';
  const phone = `+9195${String(Date.now()).slice(-8)}`;
  const code = `SOAP${run.slice(0, 4).toUpperCase()}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const inbound = (m: { type?: string; text?: string; payload?: string }) =>
    processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone,
      type: m.type ?? 'text', text: m.text ?? null, payload: m.payload ?? null, receivedAt: new Date(),
    });
  type Row = { id: string; title: string };
  const queued = async () =>
    (
      await pool.query<{ text: string | null; interactive: { kind: string; url?: string; body?: string; sections?: Array<{ rows: Row[] }>; buttons?: Row[] } | null; key: string }>(
        `select rendered->>'text' as text, rendered->'interactive' as interactive, idempotency_key as key
           from messages where workspace_id = $1 and status = 'queued' order by created_at`,
        [ws.workspaceId],
      )
    ).rows;
  const last = async () => (await queued()).at(-1)!;
  const sub = async () =>
    (await pool.query<{ id: string; status: string; next_charge_at: Date | null; cycle: number; provider_subscription_id: string | null; page_token: string; pending_action: string | null; resume_at: Date | null; amount: string; variant_id: string | null }>(
      `select id, status, next_charge_at, cycle, provider_subscription_id, page_token, pending_action, resume_at, amount::text, variant_id
         from product_subscriptions where workspace_id = $1 and contact_id = $2 order by created_at limit 1`,
      [ws.workspaceId, contactId],
    )).rows[0]!;
  const work = () => runSubscriptionWork(pool, vault, gateways, ws.workspaceId, { linkBase: 'https://go.test' });
  const webhook = async (body: Record<string, unknown>, sig?: string) => {
    const raw = JSON.stringify(body);
    await pool.query(
      `insert into inbound_events (workspace_id, provider, external_account_id, topic, dedupe_key, signature_valid, payload)
       values ($1, 'razorpay', $4, 'subscription', $2, false, $3)`,
      [ws.workspaceId, randomUUID(), { kind: 'subscription_webhook', gateway: 'sandbox', raw, headers: { 'x-sandbox-signature': sig ?? createHmac('sha256', secret).update(raw).digest('hex') } }, ws.workspaceId],
    );
  };
  const tap = async (title: RegExp) => {
    const m = (await queued()).reverse().find((x) => x.interactive?.sections?.[0]?.rows.some((r) => title.test(r.title)) || x.interactive?.buttons?.some((r) => title.test(r.title)))!;
    const row = [...(m.interactive!.sections?.[0]?.rows ?? []), ...(m.interactive!.buttons ?? [])].find((r) => title.test(r.title))!;
    expect(parseSubActionPayload(row.id)).not.toBeNull();
    return inbound({ type: 'interactive', payload: row.id, text: row.title });
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Asha Organics', slug: `sub-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone, email: `asha-${run}@example.test`, source: 'manual' })).contactId;
    storeId = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'active') returning id`, [
        ws.workspaceId, `test:${run}`, `sub-${run}.myshopify.com`,
      ])
    ).rows[0]!.id;
    const productId = (
      await pool.query<{ id: string }>(`insert into products (workspace_id, store_id, external_id, title, currency) values ($1, $2, '9001', 'Neem soap', 'INR') returning id`, [ws.workspaceId, storeId])
    ).rows[0]!.id;
    for (const [ext, title, price] of [['v1', 'Pack of 3', 499], ['v2', 'Pack of 4', 649], ['v3', 'Pack of 12', 1999]] as const)
      variants.push(
        (await pool.query<{ id: string }>(`insert into product_variants (workspace_id, product_id, external_id, title, price) values ($1, $2, $3, $4, $5) returning id`, [ws.workspaceId, productId, `${run}-${ext}`, title, price])).rows[0]!.id,
      );
    const plan = await saveSubscriptionPlan(pool, as(), {
      name: 'Monthly soap', code, productId, variantId: variants[0]!, allowedVariantIds: variants, intervalUnit: 'month', intervalCount: 1, price: 499, discountPercent: 10, mandateMaxAmount: 1000,
    });
    expect(plan.problems).toEqual([]);
    secret = await rotateSubscriptionWebhookSecret(pool, vault, as());
    await inbound({ text: 'hello' }); // opens the chat window
  });
  afterAll(async () => {
    await pool.end();
  });

  it('refuses bad plans and staff without rights', async () => {
    const bad = await saveSubscriptionPlan(pool, as(), { name: '', code: 'x y', productId: 'nope', intervalUnit: 'day', intervalCount: 1, price: -1, discountPercent: 120, mandateMaxAmount: 0 });
    expect(bad.problems.length).toBeGreaterThan(2);
    await expect(saveSubscriptionPlan(pool, as('marketer'), { name: 'x', code: 'X', productId: randomUUID(), intervalUnit: 'month', intervalCount: 1, price: 1, discountPercent: 0, mandateMaxAmount: 1 })).rejects.toThrow();
    const setup = await getSubscriptionSetup(pool, as());
    expect(setup).toMatchObject({ gateway: null, hasWebhookSecret: true });
    expect(secret).toMatch(/^nwh_[0-9a-f]{48}$/);
  });

  it('SUBSCRIBE <code> creates the mandate and sends the approval link', async () => {
    await inbound({ text: `subscribe ${code.toLowerCase()}` });
    expect((await sub()).status).toBe('pending_mandate');
    expect(await workspacesWithSubscriptionWork(pool, 5000)).toContain(ws.workspaceId);
    const r = await work();
    expect(r.mandates).toBe(1);
    const s = await sub();
    expect(s.provider_subscription_id).toMatch(/^sbx_sub_/);
    expect(gw.calls[0]).toMatchObject({ op: 'create', amount: 449.1 });
    const link = (await queued()).find((x) => x.interactive?.kind === 'cta_url')!;
    expect(link.interactive!.url).toBe(`https://go.test/sub/${s.page_token}`);
    // Asking again does not create a second subscription.
    await inbound({ text: `SUBSCRIBE ${code}` });
    expect((await last()).text).toContain('already subscribed');
  });

  it('verifies webhooks and applies each event once', async () => {
    const s = await sub();
    await webhook({ type: 'subscription.activated', subscription_id: s.provider_subscription_id, status: 'active' }, 'f'.repeat(64));
    let r = await work();
    expect(r.rejected).toBe(1);
    expect((await sub()).status).toBe('pending_mandate');
    const body = { type: 'subscription.activated', subscription_id: s.provider_subscription_id, status: 'active' };
    await webhook(body);
    await webhook(body); // retried by the gateway
    r = await work();
    expect(r.webhooks).toBe(1);
    const after = await sub();
    expect(after.status).toBe('active');
    // First charge a little over two days out, so the pre-debit notice goes at least 24h before.
    expect(after.next_charge_at!.getTime() - Date.now()).toBeGreaterThan(48 * 3600_000);
    const events = await recentSubscriptionEvents(pool, as());
    expect(events.map((e) => e.outcome).sort()).toEqual(['applied', 'rejected']);
  });

  it('sends the pre-debit reminder with Skip, Swap, Pause and Cancel; skip moves the charge a cycle', async () => {
    await pool.query(`update product_subscriptions set next_charge_at = now() + interval '30 hours' where workspace_id = $1`, [ws.workspaceId]);
    const before = (await sub()).next_charge_at!;
    expect((await work()).reminders).toBe(1);
    expect((await work()).reminders).toBe(0);
    const rem = await last();
    expect(rem.text).toMatch(/₹449/);
    expect(rem.interactive!.sections![0]!.rows.map((x) => x.title)).toEqual(['Skip next', 'Swap product', 'Pause', 'Cancel']);
    await tap(/^Skip next$/);
    expect((await sub()).pending_action).toBe('skip');
    await work();
    const s = await sub();
    expect(s.pending_action).toBeNull();
    expect(s.next_charge_at!.getTime()).toBeGreaterThan(before.getTime() + 27 * 24 * 3600_000);
    expect((await last()).text).toContain('skipped');
  });

  it('pause for 2 deliveries, then it resumes by itself', async () => {
    await tap(/^Pause$/);
    await tap(/^2 deliveries$/);
    await work();
    let s = await sub();
    expect(s.status).toBe('paused');
    expect(s.resume_at).not.toBeNull();
    await pool.query(`update product_subscriptions set resume_at = now() - interval '1 minute' where id = $1`, [s.id]);
    expect((await work()).resumed).toBe(1);
    s = await sub();
    expect(s.status).toBe('active');
  });

  it('swap within the mandate changes the variant and amount', async () => {
    await tap(/^Swap product$/);
    await tap(/^Pack of 4$/);
    await work();
    const s = await sub();
    expect(s.variant_id).toBe(variants[1]);
    expect(Number(s.amount)).toBeCloseTo(584.1, 2);
  });

  it('charges when due, records the payment and prepares a tagged Shopify order', async () => {
    const s0 = await sub();
    await pool.query(`update product_subscriptions set next_charge_at = now() + interval '1 hour', reminded_for = now() + interval '1 hour' where id = $1`, [s0.id]);
    const r = await work();
    expect(r.charged).toBe(1);
    const s = await sub();
    expect(s.cycle).toBe(1);
    expect(gw.calls.filter((c) => c.op === 'charge')).toHaveLength(1);
    // Test store: no order, marked not applicable.
    expect(await pendingSubscriptionOrders(pool, vault, ws.workspaceId)).toBeNull();
    const na = await pool.query<{ order_status: string }>(`select order_status from product_subscription_charges where subscription_id = $1`, [s.id]);
    expect(na.rows[0]!.order_status).toBe('not_applicable');
    // A live store: the order input is ready for orderCreate.
    await pool.query(`update product_subscription_charges set order_status = 'pending' where subscription_id = $1`, [s.id]);
    const cred = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) =>
      (await vault.store(db, ws.workspaceId, { provider: 'shopify', purpose: 'admin_token', secret: 'shpat_test' })).id);
    await pool.query(`update stores set external_shop_id = $2, credential_id = $3 where id = $1`, [storeId, `live-${run}`, cred]);
    const batch = (await pendingSubscriptionOrders(pool, vault, ws.workspaceId))!;
    expect(batch.token).toBe('shpat_test');
    expect(batch.orders).toHaveLength(1);
    const input = batch.orders[0]!.input as { tags: string[]; financialStatus: string; lineItems: Array<{ variantId?: string }> };
    expect(input.tags).toContain(SUBSCRIPTION_ORDER_TAG);
    expect(input.financialStatus).toBe('PAID');
    expect(JSON.stringify(input.lineItems)).toContain(`${run}-v2`);
    await recordSubscriptionOrder(pool, ws.workspaceId, batch.orders[0]!.chargeId, { orderId: '555' });
    expect(await pendingSubscriptionOrders(pool, vault, ws.workspaceId)).toBeNull();
  });

  it('a failed charge sends a dunning message and schedules a retry', async () => {
    const s0 = await sub();
    await pool.query(`update product_subscriptions set amount = 584.13, next_charge_at = now() + interval '1 hour', reminded_for = now() + interval '1 hour' where id = $1`, [s0.id]);
    const r = await work();
    expect(r.failed).toBe(1);
    const c = await pool.query<{ status: string; retry_at: Date | null }>(`select status, retry_at from product_subscription_charges where subscription_id = $1 order by cycle desc limit 1`, [s0.id]);
    expect(c.rows[0]!.status).toBe('failed');
    expect(c.rows[0]!.retry_at).not.toBeNull();
    expect((await queued()).some((m) => m.key.includes(':dunning:'))).toBe(true);
  });

  it('cancel from the chat (with a confirm) cancels the mandate at the gateway', async () => {
    await pool.query(`update product_subscriptions set amount = 584.1 where contact_id = $1`, [contactId]);
    await tap(/^Cancel$/);
    await tap(/^Yes, cancel$/);
    await work();
    const s = await sub();
    expect(s.status).toBe('cancelled');
    expect(gw.calls.some((c) => c.op === 'cancel' && c.id === s.provider_subscription_id)).toBe(true);
    await expect(requestSubscriptionAction(pool, as(), s.id, 'cancel')).rejects.toThrow();
  });

  it('shows customers, upcoming charges and revenue', async () => {
    const list = await listProductSubscriptions(pool, as());
    expect(list[0]).toMatchObject({ status: 'cancelled', planName: 'Monthly soap', contactName: 'Asha' });
    const o = await subscriptionOverview(pool, as());
    expect(o.counts.cancelled).toBe(1);
    expect(o.revenue.paidCount).toBe(1);
    expect(o.revenue.allTime).toBeCloseTo(584.1, 2);
  });
});
