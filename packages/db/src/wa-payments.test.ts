/* eslint-disable @typescript-eslint/no-explicit-any -- assertions walk stored jsonb */
import { randomBytes, randomUUID } from 'node:crypto';
import { routeMetaWebhook, type PaymentLookup } from '@nudgely/core';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  connectMetaWhatsApp,
  createPool,
  createWorkspace,
  getPaySettings,
  getPaymentRequest,
  listPaymentRequests,
  payComposer,
  paymentSummary,
  processInboundMessage,
  processWhatsAppEvents,
  requestPayment,
  runWaPaymentWork,
  savePaySettings,
  simulatePayment,
  updateOrderStatus,
  upsertContact,
  withRole,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Pay inside WhatsApp against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const wabaId = `9233${digits}`;
  const phoneNumberId = `9266${digits}`;
  const owner = { id: randomUUID(), email: `pay-${run}@example.test` };
  const custWa = `91977${digits.slice(-7)}`;
  let ws: Membership;
  let contactId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });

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
    entry: [{ id: wabaId, time: Math.floor(Date.now() / 1000), changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
  });
  const paymentWebhook = (ref: string, status: string, tx: Record<string, unknown>) =>
    messagesChange({
      statuses: [{
        id: `pay-${randomUUID()}`, recipient_id: custWa, type: 'payment', status, timestamp: String(Math.floor(Date.now() / 1000)),
        payment: { reference_id: ref, amount: { value: 1, offset: 100 }, currency: 'INR', transaction: { type: 'razorpay', created_timestamp: 1, updated_timestamp: 1, ...tx } },
      }],
    });
  const due = (id: string) => withWorkspace(pool, sys(), (db) => db.query(`update wa_payment_requests set check_after = now() - interval '1 second' where id = $1`, [id]));

  const items = [
    { name: 'Masala chai 250 g', amountPaise: 34900, quantity: 2 },
    { name: 'Steel strainer', amountPaise: 19900, quantity: 1 },
  ];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `pay-${run}` });
    await connectMetaWhatsApp(pool, vault, as(), {
      wabaId, phoneNumberId, accessToken: `EAAG${'c'.repeat(80)}`, phoneE164: '+919800000078', verifiedName: 'Chai Co',
    });
    contactId = (await upsertContact(pool, hasher, as(), { phone: `+${custWa}`, source: 'manual', firstName: 'Ravi' })).contactId!;
  });
  afterAll(() => pool.end());

  it('needs settings, then an open chat or an approved Review and Pay template', async () => {
    const base = { items, shippingPaise: 5000, discountPaise: 10000, taxPaise: 0 };
    await expect(requestPayment(pool, as(), contactId, base)).rejects.toMatchObject({ code: 'not_set_up' });
    await expect(savePaySettings(pool, as(), { enabled: true, provider: 'razorpay', configurationName: '', goodsType: 'physical-goods', expiryMinutes: 60, autoProcessing: true }))
      .rejects.toMatchObject({ code: 'invalid' });
    await expect(savePaySettings(pool, as('support'), { enabled: true, provider: 'razorpay', configurationName: 'chai-razorpay', goodsType: 'physical-goods', expiryMinutes: 60, autoProcessing: true }))
      .rejects.toThrow();
    await savePaySettings(pool, as(), { enabled: true, provider: 'razorpay', configurationName: 'chai-razorpay', goodsType: 'physical-goods', expiryMinutes: 60, autoProcessing: true });
    expect(await getPaySettings(pool, as())).toMatchObject({ enabled: true, configurationName: 'chai-razorpay', expiryMinutes: 60 });

    await expect(requestPayment(pool, as('support'), contactId, base)).rejects.toMatchObject({ code: 'window_closed' });
    await expect(requestPayment(pool, as(), contactId, { ...base, items: [] })).rejects.toMatchObject({ code: 'invalid', message: 'Add at least one item.' });
    await ingest(messagesChange({ contacts: [{ wa_id: custWa, profile: { name: 'Ravi' } }], messages: [{ id: `wamid.hi${run}`, from: custWa, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Can I pay here?' } }] }));
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    const info = await payComposer(pool, as('support'), contactId);
    expect(info).toMatchObject({ windowOpen: true, template: null, sandbox: false });
  });

  let first = { id: '', referenceId: '' };
  it('sends a Review and pay order card with the right totals', async () => {
    const r = await requestPayment(pool, as('support'), contactId, { items, shippingPaise: 5000, discountPaise: 10000, taxPaise: 0, note: 'Order #1042' });
    expect(r.sentAs).toBe('interactive');
    expect(r.referenceId).toMatch(/^CHAICO-[A-Za-z0-9]{1,16}$/);
    first = r;
    const m = await withWorkspace(pool, sys(), (db) => db.query<{ rendered: any; status: string; purpose: string }>(`select rendered, status, purpose from messages where id = $1`, [r.messageId]));
    const { interactive, text } = m.rows[0]!.rendered;
    expect(m.rows[0]).toMatchObject({ status: 'queued', purpose: 'service' });
    expect(interactive).toMatchObject({ kind: 'order_details', referenceId: r.referenceId, totalPaise: 84700, itemCount: 2 });
    expect(interactive.body).toContain('Order #1042');
    const p = interactive.parameters;
    expect(p).toMatchObject({
      reference_id: r.referenceId, type: 'physical-goods', currency: 'INR', total_amount: { value: 84700, offset: 100 },
      payment_settings: [{ type: 'payment_gateway', payment_gateway: { type: 'razorpay', configuration_name: 'chai-razorpay' } }],
    });
    expect(p.order).toMatchObject({ status: 'pending', subtotal: { value: 89700 }, shipping: { value: 5000 }, discount: { value: 10000 } });
    expect(text).toContain('🧾 Payment request ₹847');
    const row = await getPaymentRequest(pool, as(), r.id);
    expect(row).toMatchObject({ status: 'pending', orderStatus: 'pending', totalPaise: 84700, contactName: 'Ravi', sandbox: false });
  });

  it('trusts only a lookup: a webhook makes it look now, a wrong amount is flagged, then it is paid', async () => {
    await ingest(paymentWebhook(first.referenceId, 'pending', { id: 'order_1', status: 'failed', error: { code: 'BAD_REQUEST_ERROR', reason: 'incorrect_pin' }, method: { type: 'upi' } }));
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    let row = await getPaymentRequest(pool, as(), first.id);
    expect(row).toMatchObject({ status: 'pending', failedAttempts: 1, lastError: 'Wrong UPI PIN', method: 'upi' });

    let answer: PaymentLookup = { referenceId: first.referenceId, status: 'captured', amountPaise: 100, currency: 'INR', transactions: [{ id: 'order_1', status: 'success', method: 'upi' }] };
    const seen: string[] = [];
    const lookup = async (q: { configurationName: string; referenceId: string }) => {
      seen.push(`${q.configurationName}/${q.referenceId}`);
      return answer;
    };
    expect(await runWaPaymentWork(pool, ws.workspaceId, lookup)).toMatchObject({ checked: 1, errors: 1, paid: 0 });
    expect(seen).toEqual([`chai-razorpay/${first.referenceId}`]);
    row = await getPaymentRequest(pool, as(), first.id);
    expect(row!.status).toBe('pending');
    expect(row!.checkError).toContain('different amount');

    // A captured webhook asks for a fresh look; this time the amount matches.
    answer = { ...answer, amountPaise: 84700, transactions: [{ id: 'order_1', pgTransactionId: 'pay_ABC', status: 'success', method: 'upi' }] };
    await ingest(paymentWebhook(first.referenceId, 'captured', { id: 'order_1', status: 'success' }));
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    expect(await runWaPaymentWork(pool, ws.workspaceId, lookup)).toMatchObject({ paid: 1 });
    row = await getPaymentRequest(pool, as(), first.id);
    expect(row).toMatchObject({ status: 'paid', orderStatus: 'processing', lastError: null });
    expect(row!.paidAt).toBeInstanceOf(Date);

    const side = await withWorkspace(pool, sys(), async (db) => ({
      ev: (await db.query<{ payload: any }>(`select payload from domain_events where event_type = 'whatsapp_payment.paid' and aggregate_id = $1`, [first.id])).rows,
      msg: (await db.query<{ rendered: any }>(`select rendered from messages where idempotency_key = $1`, [`auto:order-status:${first.referenceId}:processing`])).rows,
    }));
    expect(side.ev).toHaveLength(1);
    expect(side.ev[0]!.payload).toMatchObject({ reference_id: first.referenceId, amount_paise: 84700 });
    expect(side.msg[0]!.rendered.interactive).toMatchObject({ kind: 'order_status', status: 'processing', referenceId: first.referenceId });
    expect(await paymentSummary(pool, as())).toMatchObject({ collected30dPaise: 84700, paid30d: 1, pending: 0 });
  });

  it('moves the order card along Meta\'s rules', async () => {
    await expect(updateOrderStatus(pool, as(), first.id, 'canceled')).rejects.toMatchObject({ code: 'conflict' });
    await expect(updateOrderStatus(pool, as('analyst'), first.id, 'shipped')).rejects.toThrow();
    await updateOrderStatus(pool, as('support'), first.id, 'shipped', 'Blue Dart AWB 123');
    await updateOrderStatus(pool, as('support'), first.id, 'completed');
    await expect(updateOrderStatus(pool, as(), first.id, 'shipped')).rejects.toMatchObject({ message: 'This order is closed.' });
    const msgs = await withWorkspace(pool, sys(), (db) =>
      db.query<{ s: string; d: string | null }>(`select rendered->'interactive'->>'status' as s, rendered->'interactive'->>'description' as d from messages where rendered->>'payment_reference' = $1 and rendered->'interactive'->>'kind' = 'order_status' order by created_at`, [first.referenceId]),
    );
    expect(msgs.rows).toEqual([{ s: 'processing', d: null }, { s: 'shipped', d: 'Blue Dart AWB 123' }, { s: 'completed', d: null }]);
  });

  it('cancels an unpaid request and expires an old one', async () => {
    const a = await requestPayment(pool, as(), contactId, { items: [items[0]!], shippingPaise: 0, discountPaise: 0, taxPaise: 0 });
    await expect(updateOrderStatus(pool, as(), a.id, 'shipped')).rejects.toMatchObject({ message: 'Wait for the payment first.' });
    await updateOrderStatus(pool, as(), a.id, 'canceled');
    expect(await getPaymentRequest(pool, as(), a.id)).toMatchObject({ status: 'canceled', orderStatus: 'canceled' });

    const b = await requestPayment(pool, as(), contactId, { items: [items[1]!], shippingPaise: 0, discountPaise: 0, taxPaise: 0 });
    await withWorkspace(pool, sys(), (db) => db.query(`update wa_payment_requests set expires_at = now() - interval '1 minute' where id = $1`, [b.id]));
    await due(b.id);
    const pending = async (): Promise<PaymentLookup> => ({ referenceId: b.referenceId, status: 'pending', amountPaise: 19900, currency: 'INR', transactions: [] });
    expect(await runWaPaymentWork(pool, ws.workspaceId, pending)).toMatchObject({ expired: 1 });
    expect((await getPaymentRequest(pool, as(), b.id))!.status).toBe('expired');
    expect((await listPaymentRequests(pool, as(), { status: 'pending' })).length).toBe(0);
    expect((await listPaymentRequests(pool, as(), { contactId })).map((r) => r.status)).toEqual(['expired', 'canceled', 'paid']);
  });

  it('simulates payments on the test number only', async () => {
    await expect(simulatePayment(pool, as(), first.id, 'captured')).rejects.toMatchObject({ code: 'invalid' });
    const other = await createWorkspace(pool, owner.id, { name: 'Sandbox Co', slug: `pay-sb-${run}` });
    const sb = { workspaceId: other.workspaceId, userId: owner.id, role: 'owner' as const };
    const acc = (await addSandboxWhatsApp(pool, sb)).id;
    const phone = `+91966${digits.slice(-7)}`;
    const c = (await upsertContact(pool, hasher, sb, { phone, source: 'manual' })).contactId!;
    await processInboundMessage(pool, other.workspaceId, { channelAccountId: acc, providerMessageId: `wamid.sb${run}`, from: phone, type: 'text', text: 'hi', receivedAt: new Date() });
    await savePaySettings(pool, sb, { enabled: true, provider: 'upi', configurationName: 'shop-upi', goodsType: 'digital-goods', expiryMinutes: 30, autoProcessing: false });
    expect((await payComposer(pool, sb, c)).sandbox).toBe(true);
    const r = await requestPayment(pool, sb, c, { items: [{ name: 'Gift card', amountPaise: 50000, quantity: 1 }], shippingPaise: 0, discountPaise: 0, taxPaise: 0 });
    const m = await withWorkspace(pool, { workspaceId: other.workspaceId, actorType: 'system' }, (db) => db.query<{ rendered: any }>(`select rendered from messages where id = $1`, [r.messageId]));
    expect(m.rows[0]!.rendered.interactive.parameters).toMatchObject({ payment_type: 'upi', payment_configuration: 'shop-upi', type: 'digital-goods' });
    expect(await simulatePayment(pool, sb, r.id, 'failed')).toBe('failed');
    expect(await getPaymentRequest(pool, sb, r.id)).toMatchObject({ status: 'pending', lastError: 'Wrong UPI PIN', failedAttempts: 1 });
    expect(await simulatePayment(pool, sb, r.id, 'captured')).toBe('paid');
    // Auto "processing" is off for this brand: the card stays as it was until they move it.
    expect(await getPaymentRequest(pool, sb, r.id)).toMatchObject({ status: 'paid', orderStatus: 'pending', sandbox: true });
    await expect(simulatePayment(pool, sb, r.id, 'captured')).rejects.toMatchObject({ code: 'conflict' });
    await updateOrderStatus(pool, sb, r.id, 'completed');
  });
});
