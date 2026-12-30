import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { JourneyDefinition } from '@nudgely/core';
import { ProviderError, type CreatePaymentLinkInput, type GatewayLink, type PaymentGatewayProvider } from '@nudgely/core/ports';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  connectRazorpay,
  disconnectPaymentGateway,
  getPaymentGateway,
  hasGatewayLinksToCreate,
  recentPaymentLinks,
  runPaymentLinkWork,
  workspacesWithPaymentWork,
  abandonCheckouts,
  addSandboxWhatsApp,
  actOnCodOrder,
  advanceDueEnrollments,
  codQueue,
  listNotifications,
  changeConsentManually,
  connectTestStore,
  createPool,
  createStarterTemplates,
  createTemplate,
  createWorkspace,
  dispatchDomainEvents,
  applyPlaybookUpdate,
  getJourney,
  installPlaybook,
  listJourneys,
  listPlaybooks,
  playbookSetup,
  processShopifyEvents,
  saveTemplate,
  sendTestStoreEvent,
  setJourneyStatus,
  setPrepaidDiscount,
  prepaidSaving,
  setWelcomeCode,
  simulateSandboxReply,
  starterTemplates,
  submitTemplate,
  upsertContact,
  workspacesWithJourneyWork,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

const IST = 330 * 60_000;
/** Now, or the last 20:30 India time if now is outside 07:00–21:00 (the "out for delivery" window). */
function dayClock(): Date {
  const now = new Date();
  const ist = new Date(now.getTime() + IST);
  const h = ist.getUTCHours();
  if (h >= 7 && h < 21) return now;
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - (h < 7 ? 1 : 0), 20, 30) - IST);
}

describe.skipIf(!url)('journeys against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `j-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const templates: Record<string, string> = {};
  const journeys: Record<string, string> = {};
  const contacts: Record<string, string> = {};

  const sentTemplates: SendRequest[] = [];
  const sentSessions: Array<{ to: string; text: string }> = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sentTemplates.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'utility' };
    },
    session: async (_p, req) => {
      sentSessions.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}` };
    },
  };

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  const tick = async () => {
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await abandonCheckouts(pool, ws.workspaceId, 30);
    const d = await dispatchDomainEvents(pool, ws.workspaceId);
    const a = await advanceDueEnrollments(pool, ws.workspaceId, sender);
    return { ...d, ...a };
  };
  /** Pretend `hours` passed for every enrollment of this workspace. */
  const shift = async (hours: number) => {
    const iv = `${hours} hours`;
    await pool.query(
      `update journey_enrollments set entered_at = entered_at - $2::interval, next_run_at = next_run_at - $2::interval where workspace_id = $1`,
      [ws.workspaceId, iv],
    );
    await pool.query(
      `update journey_step_runs set started_at = started_at - $2::interval, scheduled_for = scheduled_for - $2::interval where workspace_id = $1`,
      [ws.workspaceId, iv],
    );
    await pool.query(`update journey_wait_tokens set expires_at = expires_at - $2::interval where workspace_id = $1`, [ws.workspaceId, iv]);
  };
  const enrollmentsOf = (journey: string) =>
    q<{ id: string; contact_id: string; status: string; current_node_id: string | null; exit_reason: string | null; trigger_ref_id: string }>(
      `select id, contact_id, status, current_node_id, exit_reason, trigger_ref_id from journey_enrollments where workspace_id = $1 and journey_id = $2 order by entered_at`,
      [journeys[journey]],
    );
  const latestOrder = async () =>
    (await q<{ id: string; tags: string[]; cod_status: string }>(`select id, tags, cod_status::text from orders where workspace_id = $1 order by created_at desc limit 1`))[0]!;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `jrn-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    await connectTestStore(pool, as());
    contacts.asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), contacts.asha!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    contacts.chitra = (await upsertContact(pool, hasher, as(), { firstName: 'Chitra', phone: '9876543213', source: 'manual' })).contactId;
    for (const [key, draft] of Object.entries(starterTemplates('https://go.nudgely.test'))) {
      const { id } = await createTemplate(pool, as(), { name: key, category: draft.category, language: 'en' });
      await saveTemplate(pool, as(), id, draft);
      templates[key] = id;
    }
  });
  afterAll(async () => {
    await pool.end();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('installs playbooks with the workspace templates and blocks turning on until approved', async () => {
    const list = await listPlaybooks(pool, as('analyst'));
    expect(list.map((p) => p.key)).toEqual([
      'abandoned_cart_3_step',
      'browse_abandonment',
      'cod_confirmation',
      'cod_to_prepaid',
      'cod_high_risk_prepaid',
      'cod_address_check',
      'missed_call_followup',
      'order_confirmation',
      'order_status_updates',
      'order_cancellation',
      'welcome_series',
      'review_request',
      'nps_feedback',
      'cross_sell',
      'replenishment',
      'win_back',
      'back_in_stock',
      'price_drop',
      'birthday',
      'api_event',
      'loyalty_points_earned',
      'loyalty_points_expiring',
      'loyalty_coupon',
      'loyalty_tier_up',
      'loyalty_referral_reward',
      'ndr_delivery_failed',
      'review_thank_you',
      'review_low_rating',
      'ticket_opened',
      'ticket_resolved_csat',
      'churn_rescue',
      'order_due_reminder',
      'product_reorder',
    ]);
    const setup = await playbookSetup(pool, as(), 'cod_confirmation');
    expect(setup.slots.map((s) => [s.key, s.kind])).toEqual([
      ['cod_confirm', 'template'],
      ['cod_confirm_reminder', 'template'],
      ['session:cod_confirmed_ack', 'session'],
      ['session:cod_address_ack', 'session'],
      ['session:cod_cancel_ack', 'session'],
    ]);
    expect(setup.slots[0]).toMatchObject({ suggestedTemplateId: templates.cod_confirm, buttons: ['Confirm', 'Cancel', 'Change address'] });
    expect(setup.notes.join(' ')).toContain('webhooks');

    await expect(installPlaybook(pool, as('analyst'), 'cod_confirmation', { templates })).rejects.toThrow();
    await expect(installPlaybook(pool, as(), 'cod_confirmation', { templates: {} })).rejects.toMatchObject({ code: 'invalid' });
    await expect(installPlaybook(pool, as(), 'no_such_playbook', { templates })).rejects.toMatchObject({ code: 'not_found' });
    journeys.cod = await installPlaybook(pool, as('marketer'), 'cod_confirmation', { templates });
    journeys.cart = await installPlaybook(pool, as(), 'abandoned_cart_3_step', { templates });
    await expect(installPlaybook(pool, as(), 'cod_confirmation', { templates })).rejects.toMatchObject({ code: 'exists' });

    const before = (await getJourney(pool, as(), journeys.cod!))!;
    expect(before.status).toBe('draft');
    expect(before.problems.map((p) => p.message)).toContain('Template cod_confirm for "Ask to confirm COD" is not approved yet.');
    await expect(setJourneyStatus(pool, as(), journeys.cod!, 'active')).rejects.toMatchObject({ code: 'blocked' });
    await expect(setJourneyStatus(pool, as('analyst'), journeys.cod!, 'active')).rejects.toThrow();

    for (const id of Object.values(templates))
      await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
    expect((await getJourney(pool, as(), journeys.cod!))!.problems).toEqual([]);
    await setJourneyStatus(pool, as(), journeys.cod!, 'active');
    await setJourneyStatus(pool, as(), journeys.cart!, 'active');
    expect((await listJourneys(pool, as())).map((j) => j.status)).toEqual(['active', 'active']);
  });

  it('runs the cart journey: reminder now, the next after a day, and stops on an order', async () => {
    await sendTestStoreEvent(pool, as(), { kind: 'checkout', phone: '9876543210', firstName: 'Asha', amount: 1299, quietMinutes: 45 });
    await sendTestStoreEvent(pool, as(), { kind: 'checkout', phone: '9876543213', firstName: 'Chitra', amount: 499, quietMinutes: 45 });
    const t = await tick();
    expect(t.enrolled).toBe(2);
    expect(await workspacesWithJourneyWork(pool, 1000)).not.toContain(ws.workspaceId);
    const cart = await enrollmentsOf('cart');
    const asha = cart.find((x) => x.contact_id === contacts.asha);
    const chitra = cart.find((x) => x.contact_id === contacts.chitra);
    expect(asha).toMatchObject({ contact_id: contacts.asha!, status: 'active', current_node_id: 'n_wait2' });
    // Chitra has no WhatsApp consent: the send is skipped and the journey carries on.
    expect(chitra).toMatchObject({ contact_id: contacts.chitra!, current_node_id: 'n_wait2' });
    expect(sentTemplates).toHaveLength(1);
    expect(sentTemplates[0]!.templateName).toBe('cart_reminder_1');
    const body = JSON.stringify(sentTemplates[0]!.components);
    expect(body).toContain('Asha');
    expect(body).toContain('Sample product');
    const [link] = await q<{ code: string; destination_url: string; source_type: string; node_id: string }>(
      `select l.code, l.destination_url, l.source_type, l.node_id from short_links l join messages m on m.id = l.message_id
        where l.workspace_id = $1 and m.journey_id = $2`,
      [journeys.cart!],
    );
    expect(link).toMatchObject({ source_type: 'journey', node_id: 'n_cart1' });
    expect(body).toContain(link!.code);
    expect(link!.destination_url).toMatch(/\/recover\?utm_source=whatsapp&utm_medium=nudgely_journey&utm_campaign=abandoned-cart-recovery-1-2-3&utm_id=\w+&ndg_ct=/);

    // Nothing more until a day has passed since the journey started.
    await tick();
    expect(sentTemplates).toHaveLength(1);
    await shift(25);
    expect(await workspacesWithJourneyWork(pool, 1000)).toContain(ws.workspaceId);
    await tick();
    expect(sentTemplates.map((s) => s.templateName)).toEqual(['cart_reminder_1', 'cart_reminder_2_offer']);
    expect((await enrollmentsOf('cart')).find((x) => x.contact_id === contacts.asha)!.current_node_id).toBe('n_wait3');

    // Asha orders: her enrollment ends on the goal; Chitra's continues.
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543210', amount: 1299 });
    const g = await tick();
    expect(g.goals).toBe(1);
    const after = await enrollmentsOf('cart');
    expect(after.find((x) => x.contact_id === contacts.asha)).toMatchObject({ status: 'exited', exit_reason: 'goal:g_order' });
    expect(after.find((x) => x.contact_id === contacts.chitra)!.status).toBe('active');

    const d = (await getJourney(pool, as('analyst'), journeys.cart!))!;
    expect(d.totals).toMatchObject({ entered: 2, inProgress: 1, goalMet: 1 });
    const step1 = d.steps.find((s) => s.id === 'n_cart1')!;
    expect(step1).toMatchObject({ sent: 1, skipped: [{ reason: 'no_consent', count: 1 }] });
    expect(d.enrollments.find((e) => e.contactId === contacts.chitra!)!.contact).toContain('••');
    // The delivery report counts the journey steps that stopped before a message was made
    // (Chitra's first and second reminders).
    const { deliveryReport } = await import('./analytics');
    const skip = (await deliveryReport(pool, as('analyst'), { days: 7 })).skips.find((x) => x.code === 'no_consent')!;
    const stepSkips = d.steps.flatMap((x) => x.skipped).filter((x) => x.reason === 'no_consent');
    expect(skip).toMatchObject({ label: 'No consent', count: stepSkips.reduce((a, x) => a + x.count, 0) });
    expect(skip.count).toBe(2);
    expect(skip.top).toEqual([{ name: d.name, count: 2 }]);

    // Chitra replies STOP: her cart journey ends and she gets one confirmation.
    const { processInboundMessage } = await import('./replies');
    const stop = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543213', type: 'text', text: 'STOP', receivedAt: new Date(),
    });
    expect(stop).toMatchObject({ action: 'optout_marketing', consentChanged: true, journeysEnded: 1, confirmationQueued: true });
    expect((await enrollmentsOf('cart')).find((x) => x.contact_id === contacts.chitra)).toMatchObject({ status: 'exited', exit_reason: 'opted_out' });
    const before = sentSessions.length;
    await tick();
    expect(sentSessions.slice(before).map((x) => x.to)).toEqual(['+919876543213']);
  });

  it('confirms a COD order from a quick-reply tap and acknowledges it in the chat', async () => {
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', firstName: 'Asha', amount: 1299 });
    await tick();
    const order = await latestOrder();
    expect(order.cod_status).toBe('pending_confirmation');
    const [e] = await enrollmentsOf('cod');
    expect(e).toMatchObject({ status: 'waiting', current_node_id: 'n_wait1', trigger_ref_id: order.id });
    expect(sentTemplates.map((s) => s.templateName)).toEqual(['cod_confirm']);
    const comps = sentTemplates[0]!.components as Array<{ type: string; sub_type?: string; parameters: Array<{ text?: string; payload?: string }> }>;
    expect(comps[0]!.parameters.map((p) => p.text)).toEqual(['Asha', expect.stringMatching(/^#\d+$/), '₹1,299']);
    const payloads = comps.filter((c) => c.sub_type === 'quick_reply').map((c) => c.parameters[0]!.payload!);
    expect(payloads).toHaveLength(3);
    expect(payloads[0]).toMatch(/^j1\.[0-9a-f]{10}\.n_wait1\.confirm\.[0-9a-f]{4}$/);
    expect((await q<{ state: string }>(`select state::text from cod_confirmations where workspace_id = $1 and order_id = $2`, [order.id]))[0]!.state).toBe('sent');

    // A forged payload (wrong mac) does nothing.
    const forged = payloads[0]!.replace(/\.[0-9a-f]{4}$/, '.0000');
    const { processInboundMessage } = await import('./replies');
    const f = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543210', type: 'button', text: 'Confirm order', payload: forged, receivedAt: new Date(),
    });
    expect(f.journey).toBeNull();

    const r = await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'Confirm order', button: true });
    expect(r.journey).toMatchObject({ enrollmentId: e!.id, choice: 'confirm' });
    await tick();
    expect((await enrollmentsOf('cod'))[0]).toMatchObject({ status: 'completed' });
    const o = await latestOrder();
    expect(o).toMatchObject({ tags: ['cod_confirmed'], cod_status: 'confirmed' });
    expect((await q<{ state: string }>(`select state::text from cod_confirmations where workspace_id = $1 and order_id = $2`, [order.id]))[0]!.state).toBe('confirmed');
    expect(sentSessions.at(-1)!.text).toMatch(/^Thank you! Your order #\d+ is confirmed/);
  });

  it('handles a typed cancel, a reply timeout and the paid goal', async () => {
    // Typed "nahi" → cancel request; the webhook step is passed over.
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', amount: 799 });
    await tick();
    const r = await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'Nahi', button: false });
    expect(r.journey?.choice).toBe('cancel');
    await tick();
    expect((await latestOrder()).tags).toEqual(['cod_cancel_requested']);
    expect(sentSessions.at(-1)!.text).toContain('cancel order');

    // No reply: a reminder after 12 hours, then tagged unconfirmed after 12 more.
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', amount: 599 });
    await tick();
    await shift(13);
    await tick();
    expect(sentTemplates.map((s) => s.templateName)).toEqual(['cod_confirm', 'cod_confirm_reminder']);
    const third = (await enrollmentsOf('cod'))[2]!;
    expect(third.current_node_id).toBe('n_wait2');
    await shift(13);
    await tick();
    expect((await enrollmentsOf('cod'))[2]!.status).toBe('completed');
    expect(await latestOrder()).toMatchObject({ tags: ['cod_unconfirmed'], cod_status: 'unconfirmed_timeout' });

    // Paid before replying → the enrollment ends on the goal.
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', amount: 399 });
    await tick();
    const paid = await latestOrder();
    await pool.query(
      `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload) values ($1, 'order.paid', 'order', $2, $3, '{}')`,
      [ws.workspaceId, paid.id, contacts.asha!],
    );
    await tick();
    expect((await enrollmentsOf('cod'))[3]).toMatchObject({ status: 'exited', exit_reason: 'goal:g_paid' });

    const d = (await getJourney(pool, as(), journeys.cod!))!;
    expect(d.steps.find((s) => s.id === 'n_wait1')!.outcomes).toEqual(
      expect.arrayContaining([{ outcome: 'choice:confirm', count: 1 }, { outcome: 'choice:cancel', count: 1 }, { outcome: 'timeout', count: 1 }]),
    );
    expect(d.steps.find((s) => s.id === 'n_cancel_hook')!.skipped).toEqual([{ reason: 'not_available', count: 1 }]);
  });

  it('holds enrollments while paused and resumes them', async () => {
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', amount: 299 });
    await tick();
    const waiting = (await enrollmentsOf('cod'))[4]!;
    expect(waiting.status).toBe('waiting');
    await setJourneyStatus(pool, as(), journeys.cod!, 'paused');
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543210', amount: 199 });
    await shift(13);
    const t = await tick();
    expect(t.enrolled).toBe(0); // paused journeys enroll nobody
    expect((await enrollmentsOf('cod'))).toHaveLength(5);
    const [held] = await q<{ next_run_at: Date | null; current_node_id: string }>(
      `select next_run_at, current_node_id from journey_enrollments where workspace_id = $1 and id = $2`,
      [waiting.id],
    );
    expect(held).toEqual({ next_run_at: null, current_node_id: 'n_wait1' });
    await setJourneyStatus(pool, as(), journeys.cod!, 'active');
    await tick();
    expect((await enrollmentsOf('cod'))[4]!.current_node_id).toBe('n_wait2');
  });
  it('groups COD orders for support and lets them confirm or cancel by hand', async () => {
    const q0 = await codQueue(pool, as('support'), 'action');
    expect(q0.counts).toEqual({ action: 1, waiting: 3, no_reply: 1, confirmed: 1, cancelled: 0 });
    expect(q0.orders[0]).toMatchObject({ state: 'cancel_requested', lastReply: 'Nahi', contact: '+919876543210' });
    const masked = await codQueue(pool, as('analyst'), 'action');
    expect(masked.orders[0]!.contact).toContain('••');
    expect(masked.orders[0]!.lastReply).toMatch(/hidden/);
    await expect(actOnCodOrder(pool, as('analyst'), q0.orders[0]!.id, 'cancel')).rejects.toThrow();

    await actOnCodOrder(pool, as('support'), q0.orders[0]!.id, 'cancel');
    await expect(actOnCodOrder(pool, as('support'), q0.orders[0]!.id, 'confirm')).rejects.toMatchObject({ code: 'conflict' });

    // The order whose journey is still waiting for a reply: confirming ends the journey.
    const waiting = (await enrollmentsOf('cod'))[4]!;
    await actOnCodOrder(pool, as('support'), waiting.trigger_ref_id, 'confirm');
    expect((await enrollmentsOf('cod'))[4]).toMatchObject({ status: 'exited', exit_reason: 'handled_manually' });
    const [state] = await q<{ state: string; actor: string }>(
      `select state::text, actor from cod_confirmations where workspace_id = $1 and order_id = $2`,
      [waiting.trigger_ref_id],
    );
    expect(state).toEqual({ state: 'manually_confirmed', actor: 'member' });
    const q1 = await codQueue(pool, as(), 'confirmed');
    expect(q1.counts).toEqual({ action: 0, waiting: 2, no_reply: 1, confirmed: 2, cancelled: 1 });
    expect(q1.orders.map((o) => o.actedBy).sort()).toEqual(['member', 'system']);
    await expect(actOnCodOrder(pool, as('support'), waiting.trigger_ref_id, 'cancel')).rejects.toMatchObject({ code: 'conflict' });
  });

  it('sends order updates once per parcel status, with a tracked link, and never late', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: dayClock() });
    journeys.status = await installPlaybook(pool, as(), 'order_status_updates', { templates });
    expect((await getJourney(pool, as(), journeys.status!))!.notes.join(' ')).toContain('shipping app');
    await setJourneyStatus(pool, as(), journeys.status!, 'active');
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543210', firstName: 'Asha', amount: 799 });
    await tick();
    const order = await latestOrder();
    const ship = async (shipmentStatus: 'shipped' | 'out_for_delivery' | 'delivered', noTracking = false) => {
      await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone: '9876543210', shipmentStatus, noTracking });
      return tick();
    };

    await ship('shipped');
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['order_shipped']);
    const body = JSON.stringify(sentTemplates[0]!.components);
    expect(body).toContain('Test Courier');
    const [link] = await q<{ code: string; destination_url: string }>(
      `select l.code, l.destination_url from short_links l join messages m on m.id = l.message_id where l.workspace_id = $1 and m.journey_id = $2`,
      [journeys.status!],
    );
    expect(body).toContain(link!.code);
    expect(link!.destination_url).toMatch(/^https:\/\/track\.example\.com\/TST\d+\?utm_source=whatsapp&utm_medium=nudgely_journey/);

    await ship('shipped'); // the same parcel again: nothing new
    await ship('out_for_delivery');
    await ship('delivered');
    await ship('delivered');
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['order_shipped', 'out_for_delivery', 'order_delivered']);
    const e = await enrollmentsOf('status');
    expect(e.map((x) => x.status)).toEqual(['completed', 'completed', 'completed']);
    const [f] = await q<{ order_id: string }>(`select order_id from fulfillments where workspace_id = $1 and id = $2`, [e[0]!.trigger_ref_id]);
    expect(f!.order_id).toBe(order.id);

    // After an outage: a status update older than a day is not sent.
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543210', amount: 499 });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone: '9876543210', shipmentStatus: 'shipped' });
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await pool.query(
      `update domain_events set occurred_at = occurred_at - interval '2 days' where workspace_id = $1 and event_type = 'fulfillment.status_changed' and dispatched_at is null`,
      [ws.workspaceId],
    );
    expect((await tick()).enrolled).toBe(0);
    expect(sentTemplates).toHaveLength(3);

    // STOP ALL withdraws order updates too: the next one is skipped for lack of consent.
    const { processInboundMessage } = await import('./replies');
    await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543210', type: 'text', text: 'STOP ALL', receivedAt: new Date(),
    });
    await ship('delivered');
    expect(sentTemplates).toHaveLength(3);
    const d = (await getJourney(pool, as(), journeys.status!))!;
    expect(d.steps.find((x) => x.id === 'n_delivered')).toMatchObject({ sent: 1, skipped: [{ reason: 'no_consent', count: 1 }] });
  });

  it('names the items in each parcel of a split order and holds late "out for delivery" updates', async () => {
    // One evening and the next morning, India time, ending before now (Shopify updates must
    // move forward in time).
    const ist = new Date(Date.now() + IST);
    const back = ist.getUTCHours() * 60 + ist.getUTCMinutes() < 7 * 60 + 30 ? 1 : 0;
    const at = (day: number, hh: number, mm: number) =>
      new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - back + day, hh, mm) - IST);
    vi.useFakeTimers({ toFake: ['Date'], now: at(-1, 20, 0) });
    const notes = (await getJourney(pool, as(), journeys.status!))!.notes.join(' ');
    expect(notes).toContain('between 07:00 and 21:00');
    expect(notes).toContain('own message');
    const esha = (await upsertContact(pool, hasher, as(), { firstName: 'Esha', phone: '9876543216', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), esha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543216', firstName: 'Esha', amount: 1200, twoItems: true });
    await tick();
    await expect(
      sendTestStoreEvent(pool, as(), { kind: 'shipment', phone: '9876543210', shipmentStatus: 'shipped', partial: true }),
    ).rejects.toMatchObject({ code: 'invalid' }); // Asha's latest order has one item
    sentTemplates.length = 0;
    const ship = async (shipmentStatus: 'shipped' | 'out_for_delivery' | 'delivered', partial: boolean) => {
      await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone: '9876543216', shipmentStatus, partial });
      return tick();
    };

    // Two parcels: each gets the split wording with its own items and its own tracking link.
    await ship('shipped', true);
    await ship('shipped', false);
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['order_shipped_partial', 'order_shipped_partial']);
    const [first, second] = sentTemplates.map((t) => JSON.stringify(t.components));
    expect(first).toContain('Sample product ×1');
    expect(first).not.toContain('Second sample product');
    expect(second).toContain('Second sample product ×1');
    const links = await q<{ destination_url: string }>(
      `select l.destination_url from short_links l join messages m on m.id = l.message_id
        where l.workspace_id = $1 and m.contact_id = $2 order by l.created_at`,
      [esha],
    );
    expect(new Set(links.map((l) => l.destination_url.split('?')[0])).size).toBe(2);

    // Both parcels go out for delivery at 21:30: neither message is sent at night.
    vi.setSystemTime(at(-1, 21, 30));
    await ship('out_for_delivery', true);
    await ship('out_for_delivery', false);
    expect(sentTemplates).toHaveLength(2);
    const held = await q<{ status: string; next_run_at: Date }>(
      `select status, next_run_at from journey_enrollments where workspace_id = $1 and contact_id = $2 and current_node_id = 'n_ofd'`,
      [esha],
    );
    expect(held).toHaveLength(2);
    for (const h of held) expect(h.next_run_at.getTime()).toBe(at(0, 7, 0).getTime());

    // The second parcel arrives at 22:00; in the morning only the first one's update is sent.
    vi.setSystemTime(at(-1, 22, 0));
    await ship('delivered', false);
    expect(sentTemplates.map((t) => t.templateName).at(-1)).toBe('order_delivered');
    vi.setSystemTime(at(0, 7, 30));
    await tick();
    expect(sentTemplates.filter((t) => t.templateName === 'out_for_delivery')).toHaveLength(1);
    const d = (await getJourney(pool, as(), journeys.status!))!;
    expect(d.steps.find((x) => x.id === 'n_ofd')!.skipped).toContainEqual({ reason: 'already_delivered', count: 1 });
    expect(d.steps.find((x) => x.id === 'n_shipped_partial')).toMatchObject({ sent: 2 });
    await setJourneyStatus(pool, as(), journeys.status!, 'paused');
  });

  it('confirms prepaid orders (not COD) and tells customers about cancellations', async () => {
    journeys.confirm = await installPlaybook(pool, as(), 'order_confirmation', { templates });
    journeys.cancel = await installPlaybook(pool, as(), 'order_cancellation', { templates });
    expect((await getJourney(pool, as(), journeys.confirm!))!.notes.join(' ')).toContain('Cash-on-delivery orders are left out');
    expect((await getJourney(pool, as(), journeys.cancel!))!.notes.join(' ')).toContain('cancelled in Shopify');
    await setJourneyStatus(pool, as(), journeys.confirm!, 'active');
    await setJourneyStatus(pool, as(), journeys.cancel!, 'active');
    sentTemplates.length = 0;
    const divya = (await upsertContact(pool, hasher, as(), { firstName: 'Divya', phone: '9876543215', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), divya, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    await tick();
    sentTemplates.length = 0;

    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543215', firstName: 'Divya', amount: 1499 });
    await tick();
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['order_confirmed']);
    const body = JSON.stringify(sentTemplates[0]!.components);
    expect(body).toContain('Divya');
    expect(body).toContain('1,499');
    const [link] = await q<{ code: string; destination_url: string }>(
      `select l.code, l.destination_url from short_links l join messages m on m.id = l.message_id where l.workspace_id = $1 and m.journey_id = $2`,
      [journeys.confirm!],
    );
    expect(body).toContain(link!.code);
    expect(link!.destination_url).toMatch(/^https:\/\/nudgely-test-[0-9a-f]+\.myshopify\.com\/orders\/[0-9a-f]{24}\?utm_source=whatsapp/);

    // COD orders are confirmed by the COD playbook, not here.
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543215', firstName: 'Divya', amount: 650 });
    await tick();
    expect(sentTemplates.map((t) => t.templateName).filter((n) => n === 'order_confirmed')).toHaveLength(1);

    // Cancelling the latest open order (the COD one) sends one cancellation; a repeat does nothing.
    const sentBefore = sentTemplates.length;
    await sendTestStoreEvent(pool, as(), { kind: 'cancel', phone: '9876543215' });
    await tick();
    const cancelled = sentTemplates.slice(sentBefore).filter((t) => t.templateName === 'order_cancelled');
    expect(cancelled).toHaveLength(1);
    expect(JSON.stringify(cancelled[0]!.components)).toContain('Divya');
    const [cod] = await q<{ cancelled: boolean }>(
      `select cancelled_at is not null as cancelled from orders where workspace_id = $1 and total = 650 order by created_at desc limit 1`,
    );
    expect(cod!.cancelled).toBe(true);
    await sendTestStoreEvent(pool, as(), { kind: 'cancel', phone: '9876543215' }); // now cancels the paid order
    await tick();
    expect(sentTemplates.filter((t) => t.templateName === 'order_cancelled')).toHaveLength(2);
    await expect(sendTestStoreEvent(pool, as(), { kind: 'cancel', phone: '9876543215' })).rejects.toMatchObject({ code: 'not_found' });
    await setJourneyStatus(pool, as(), journeys.confirm!, 'paused');
    await setJourneyStatus(pool, as(), journeys.cancel!, 'paused');
  });

  it('welcomes new subscribers once with three messages, skips imported lists and stops when they buy', async () => {
    // Days pass by moving enrollments back; sent messages keep their real time, so lift the
    // 24-hour marketing cap for this test.
    await pool.query(`update messaging_policies set freq_caps = '{"marketing": {"whatsapp": {"max": 10, "per": "P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
    const setup = await playbookSetup(pool, as(), 'welcome_series');
    expect(setup.asksAboutImports).toBe(true);
    expect(setup.welcome).toEqual({ currentCode: null });
    expect(setup.notes.join(' ')).toContain('Email fallback');
    expect(setup.slots.map((x) => [x.key, x.needs.join('+')])).toEqual([
      ['welcome_offer', 'no_code'],
      ['welcome_code_offer', 'code'],
      ['welcome_bestsellers', 'three'],
      ['welcome_reminder', 'three+no_code'],
      ['welcome_reminder_code', 'three+code'],
    ]);
    journeys.welcome = await installPlaybook(pool, as(), 'welcome_series', { templates });
    const installed = (await getJourney(pool, as(), journeys.welcome!))!;
    expect(installed.notes.join(' ')).toContain('Sends 3 WhatsApp messages');
    expect(installed.notes.join(' ')).toContain('Stops when they place their first order');
    expect(installed.welcomeCode).toBeNull();
    await setJourneyStatus(pool, as(), journeys.welcome!, 'active');
    sentTemplates.length = 0;
    const welcomeSends = () => sentTemplates.filter((x) => x.templateName.startsWith('welcome')).map((x) => `${x.templateName} ${x.to}`);

    const person = async (firstName: string, phone: string) =>
      (await upsertContact(pool, hasher, as(), { firstName, phone, source: 'manual' })).contactId;
    const dev = await person('Dev', '9876543220');
    const esha = await person('Esha', '9876543221');
    const farah = await person('Farah', '9876543222');
    const grant = (id: string, note = 'Asked to join') =>
      changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note });
    await grant(dev);
    await grant(farah);
    // Esha came from a CSV import with declared consent: not welcomed by default.
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, evidence)
       values ($1, $2, 'whatsapp', 'marketing', 'grant', 'import', 'csv_import_declared', 'user', '{}')`,
      [ws.workspaceId, esha],
    );
    const t = await tick();
    expect(t.enrolled).toBe(2);
    expect(welcomeSends().sort()).toEqual(['welcome_offer +919876543220', 'welcome_offer +919876543222']);
    expect(JSON.stringify(sentTemplates[0]!.components)).toContain('Chai Co');

    // Farah buys on day 1: her series ends on the goal.
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876543222', amount: 999 });
    await tick();
    const byContact = async () => Object.fromEntries((await enrollmentsOf('welcome')).map((x) => [x.contact_id, x]));
    expect((await byContact())[farah]).toMatchObject({ status: 'exited', exit_reason: 'goal:g_first_order' });

    // Dev: bestsellers on day 2, the reminder on day 5, then he is tagged.
    await shift(49);
    await tick();
    expect(welcomeSends().slice(2)).toEqual(['welcome_bestsellers +919876543220']);
    await shift(73);
    await tick();
    expect(welcomeSends().slice(2)).toEqual(['welcome_bestsellers +919876543220', 'welcome_reminder +919876543220']);
    expect((await byContact())[dev]).toMatchObject({ status: 'completed' });
    const [tags] = await q<{ tags: string[] }>(`select tags from contacts where workspace_id = $1 and id = $2`, [dev]);
    expect(tags!.tags).toContain('welcomed');

    // Opting out and back in later does not start the series again (re-entry: never).
    await changeConsentManually(pool, as(), dev, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Asked to stop' });
    await grant(dev, 'Changed their mind');
    expect((await tick()).enrolled).toBe(0);
    expect(welcomeSends()).toHaveLength(4);
    const [ev] = await q<{ n: number }>(`select count(*)::int as n from domain_events where workspace_id = $1 and event_type = 'consent.marketing_granted' and contact_id = $2`, [dev]);
    expect(ev!.n).toBe(2);
  });

  it('quotes the welcome code, sends one message when asked, and can keep going after an order', async () => {
    await pool.query(`update journeys set status = 'archived' where id = $1`, [journeys.welcome]);
    await expect(
      installPlaybook(pool, as(), 'welcome_series', { templates, welcomeCode: 'TEN OFF!' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    journeys.welcome = await installPlaybook(pool, as(), 'welcome_series', {
      templates,
      messages: 1,
      welcomeCode: ' WELCOME10 ',
      continueAfterOrder: true,
    });
    expect((await playbookSetup(pool, as(), 'welcome_series')).welcome).toEqual({ currentCode: 'WELCOME10' });
    const j = (await getJourney(pool, as(), journeys.welcome!))!;
    expect(j.steps.map((x) => x.id)).toEqual(['n_w1', 'n_tag', 'n_exit']);
    expect(j.goals).toEqual([]);
    expect(j.welcomeCode).toEqual({ code: 'WELCOME10' });
    expect(j.notes.join(' ')).toContain('Keeps going after an order');
    expect(j.notes.join(' ')).toContain('Quotes your welcome code');
    // The buttons open the store, so a journey without one cannot be turned on.
    await pool.query(`update stores set uninstalled_at = now() where workspace_id = $1`, [ws.workspaceId]);
    expect((await getJourney(pool, as(), journeys.welcome!))!.problems.map((x) => x.message)).toContain(
      'Connect your Shopify store first: the button in "Welcome message" links to it.',
    );
    await pool.query(`update stores set uninstalled_at = null where workspace_id = $1`, [ws.workspaceId]);
    await setJourneyStatus(pool, as(), journeys.welcome!, 'active');
    sentTemplates.length = 0;

    const hari = (await upsertContact(pool, hasher, as(), { firstName: 'Hari', phone: '9876543230', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), hari, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked to join' });
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['welcome_code_offer']);
    expect(JSON.stringify(sentTemplates[0]!.components)).toContain('WELCOME10');
    const [hariRun] = (await enrollmentsOf('welcome')).filter((x) => x.contact_id === hari);
    expect(hariRun).toMatchObject({ status: 'completed' });

    // The merchant replaces the code: later messages quote the new one. It cannot be emptied.
    await expect(setWelcomeCode(pool, as('analyst'), 'SPRING15')).rejects.toThrow();
    await expect(setWelcomeCode(pool, as(), '  ')).rejects.toMatchObject({ code: 'invalid' });
    await setWelcomeCode(pool, as(), 'SPRING15');
    const isha = (await upsertContact(pool, hasher, as(), { firstName: 'Isha', phone: '9876543231', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), isha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked to join' });
    await tick();
    expect(JSON.stringify(sentTemplates.at(-1)!.components)).toContain('SPRING15');
    const [audit] = await q<{ n: number }>(`select count(*)::int as n from audit_logs where workspace_id = $1 and target_type = 'workspace_settings'`);
    expect(audit!.n).toBeGreaterThan(0);
    await setJourneyStatus(pool, as(), journeys.welcome!, 'paused');
  });

  it('offers COD customers a payment link with a discount, and tags the order when they pay', async () => {
    expect(prepaidSaving(1299, { kind: 'flat', value: 50, cap: null })).toBe(50);
    expect(prepaidSaving(1299, { kind: 'percent', value: 10, cap: 100 })).toBe(100);
    expect(prepaidSaving(999, { kind: 'percent', value: 5, cap: null })).toBe(49);
    expect(prepaidSaving(40, { kind: 'flat', value: 100, cap: null })).toBe(39);
    expect(prepaidSaving(999, { kind: 'none', value: null, cap: null })).toBe(0);

    const setup = await playbookSetup(pool, as(), 'cod_to_prepaid');
    expect(setup.slots.map((x) => [x.key, x.needs])).toEqual([
      ['cod_to_prepaid_link_offer', ['offer']],
      ['cod_to_prepaid_link', ['plain']],
      ['cod_to_prepaid_paid', []],
    ]);
    expect(setup.prepaid).toEqual({ kind: 'none', value: null, cap: null });
    await expect(
      installPlaybook(pool, as(), 'cod_to_prepaid', { templates, prepaid: { kind: 'percent', value: 80 } }),
    ).rejects.toMatchObject({ code: 'invalid' });
    journeys.c2p = await installPlaybook(pool, as(), 'cod_to_prepaid', { templates, prepaid: { kind: 'flat', value: 50 } });
    const j = (await getJourney(pool, as(), journeys.c2p))!;
    expect(j.steps.map((x) => x.id)).toEqual(['n_wait', 'n_link_offer', 'n_send_offer', 'n_wait_pay', 'n_mark_paid', 'n_exit_nopay', 'n_send_thanks', 'n_exit_paid']);
    expect(j.problems).toEqual([]);
    expect(j.prepaid).toMatchObject({ discount: { kind: 'flat', value: 50 }, links: 0, paid: 0 });
    expect(j.notes.join(' ')).toContain('test links');
    await expect(setPrepaidDiscount(pool, as(), { kind: 'none' })).rejects.toMatchObject({ code: 'invalid' });
    await setJourneyStatus(pool, as(), journeys.c2p, 'active');

    const neha = (await upsertContact(pool, hasher, as(), { firstName: 'Neha', phone: '9876543240', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), neha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    sentTemplates.length = 0;
    // A small order is left out; a big one waits 15 minutes, then gets the offer.
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 199 });
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 1299 });
    await tick();
    const runs = (await enrollmentsOf('c2p')).filter((x) => x.contact_id === neha);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'active', current_node_id: 'n_wait' });
    expect(sentTemplates.map((x) => x.templateName)).not.toContain('cod_to_prepaid_link_offer');
    await shift(0.3);
    await tick();
    const offer = sentTemplates.find((x) => x.templateName === 'cod_to_prepaid_link_offer')!;
    expect(offer).toBeTruthy();
    const text = JSON.stringify(offer.components);
    expect(text).toContain('₹50');
    expect(text).toContain('₹1,249');
    const [link] = await q<{ id: string; provider_link_id: string; amount: string; discount_amount: string; status: string; url: string }>(
      `select id, provider_link_id, amount::text, discount_amount::text, status, url from payment_links where workspace_id = $1 and journey_enrollment_id = $2`,
      [runs[0]!.id],
    );
    expect(link).toMatchObject({ amount: '1249.00', discount_amount: '50.00', status: 'created', url: `https://go.nudgely.app/pay/${link!.provider_link_id}` });
    // The button carries a tracked short link to the payment page.
    const [short] = await q<{ destination_url: string }>(`select destination_url from short_links where workspace_id = $1 order by created_at desc limit 1`);
    expect(short!.destination_url.startsWith(link!.url)).toBe(true);
    expect((await enrollmentsOf('c2p')).find((x) => x.id === runs[0]!.id)).toMatchObject({ status: 'waiting', current_node_id: 'n_wait_pay' });

    // The customer pays on the test page.
    const pay = async (token: string) => (await pool.query<{ r: string }>('select app.pay_test_payment_link($1) as r', [token])).rows[0]!.r;
    const info = (await pool.query<{ i: Record<string, unknown> }>('select app.test_payment_link($1) as i', [link!.provider_link_id])).rows[0]!.i;
    expect(info).toMatchObject({ shop: 'Chai Co', amount: 1249, discount: 50, status: 'open' });
    expect(await pay('x'.repeat(24))).toBe('not_found');
    expect(await pay(link!.provider_link_id)).toBe('paid');
    expect(await pay(link!.provider_link_id)).toBe('already_paid');
    sentTemplates.length = 0;
    await tick();
    // They get a thank-you saying nothing is due on delivery.
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['cod_to_prepaid_paid']);
    const thanks = JSON.stringify(sentTemplates[0]!.components);
    expect(thanks).toContain('₹1,249');
    expect(thanks).toContain('Neha');
    expect(thanks).toMatch(/"#\d+"/);
    expect((await enrollmentsOf('c2p')).find((x) => x.id === runs[0]!.id)).toMatchObject({ status: 'completed', exit_reason: 'converted' });
    const [order] = await q<{ cod_status: string; financial_status: string; tags: string[] }>(
      `select cod_status::text, financial_status, tags from orders where workspace_id = $1 and id = $2`,
      [runs[0]!.trigger_ref_id],
    );
    expect(order).toMatchObject({ cod_status: 'converted_to_prepaid', financial_status: 'paid' });
    expect(order!.tags).toContain('converted_to_prepaid');
    const paidView = (await getJourney(pool, as(), journeys.c2p))!;
    expect(paidView.prepaid).toMatchObject({ links: 1, paid: 1, collected: 1249, discounts: 50 });
    // The report: offers, taps (bots left out upstream), payments and the COD orders paid online.
    const report = paidView.prepaid!.report;
    expect(report.map((p) => p.label)).toEqual(['Last 7 days', 'Last 30 days', 'All time']);
    expect(report[2]).toMatchObject({ offers: 1, tapped: 0, paid: 1, conversion: 1, collected: 1249, discounts: 50, converted: 1 });
    expect(report[2]!.codOrders).toBeGreaterThanOrEqual(2);
    await pool.query(`update messages set first_clicked_at = now() where workspace_id = $1 and id = (select message_id from journey_step_runs where enrollment_id = $2 and node_id = 'n_send_offer')`, [ws.workspaceId, runs[0]!.id]);
    expect((await getJourney(pool, as(), journeys.c2p))!.prepaid!.report[0]).toMatchObject({ offers: 1, tapped: 1, paid: 1 });
    expect(paidView.totals).toMatchObject({ goalMet: 1, completed: 0 });
    expect(paidView.steps.find((x) => x.id === 'n_wait_pay')).toMatchObject({ typeLabel: 'Wait for payment', outcomes: [{ outcome: 'paid', count: 1 }] });

    // A cancelled order gets nothing; an unpaid link expires and the journey ends.
    await setPrepaidDiscount(pool, as(), { kind: 'percent', value: 10, cap: 100 });
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 2000 });
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 600 });
    await tick();
    const totalOf = async (orderId: string) => (await q<{ t: string }>(`select total::text as t from orders where workspace_id = $1 and id = $2`, [orderId]))[0]!.t;
    const later = (await enrollmentsOf('c2p')).filter((x) => x.contact_id === neha && x.id !== runs[0]!.id);
    const first = (await Promise.all(later.map(async (x) => ((await totalOf(x.trigger_ref_id)) === '2000.00' ? x : null)))).find(Boolean)!;
    const second = later.find((x) => x.id !== first.id)!;
    await pool.query(`update orders set cancelled_at = now() where id = $1`, [first!.trigger_ref_id]);
    await shift(0.3);
    await tick();
    const after = await enrollmentsOf('c2p');
    expect(after.find((x) => x.id === first!.id)).toMatchObject({ status: 'exited', exit_reason: 'order_closed' });
    const [late] = await q<{ provider_link_id: string; amount: string }>(
      `select provider_link_id, amount::text from payment_links where workspace_id = $1 and journey_enrollment_id = $2`,
      [second!.id],
    );
    expect(late!.amount).toBe('540.00');
    await shift(25);
    await tick();
    expect((await enrollmentsOf('c2p')).find((x) => x.id === second!.id)).toMatchObject({ status: 'completed', exit_reason: 'stayed_cod' });
    expect(await pay(late!.provider_link_id)).toBe('closed');
    await setJourneyStatus(pool, as(), journeys.c2p, 'paused');
  });

  it('can offer the payment link right after the customer confirms their COD order', async () => {
    await pool.query(`update journeys set status = 'archived' where id = $1`, [journeys.c2p]);
    await setJourneyStatus(pool, as(), journeys.cod!, 'paused');
    await pool.query(`update journeys set status = 'archived' where id = $1`, [journeys.cod]);
    // Without a COD confirmation journey there is nothing to follow.
    expect((await playbookSetup(pool, as(), 'cod_to_prepaid')).prepaidTiming).toEqual({ codConfirmation: false });
    await expect(installPlaybook(pool, as(), 'cod_to_prepaid', { templates, prepaidTiming: 'after_confirm' })).rejects.toMatchObject({ code: 'invalid' });
    await pool.query(`update journeys set status = 'paused' where id = $1`, [journeys.cod]);
    expect((await playbookSetup(pool, as(), 'cod_to_prepaid')).prepaidTiming).toEqual({ codConfirmation: true });

    journeys.c2p = await installPlaybook(pool, as(), 'cod_to_prepaid', { templates, prepaidTiming: 'after_confirm' });
    const j = (await getJourney(pool, as(), journeys.c2p))!;
    expect(j.trigger).toBe('Customer confirms a cash-on-delivery order');
    expect(j.steps.map((x) => x.id)).not.toContain('n_wait');
    expect(j.notes.join(' ')).toContain('right after the customer confirms');
    // It can only run while the confirmation journey does.
    expect(j.problems.map((x) => x.message)).toEqual(['Turn on the COD confirmation journey first: this journey starts when customers confirm there.']);
    await setJourneyStatus(pool, as(), journeys.cod!, 'active');
    await setJourneyStatus(pool, as(), journeys.c2p, 'active');

    // The customer taps Confirm: the offer follows at once, with no 15-minute wait.
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 1500 });
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['cod_confirm']);
    expect((await enrollmentsOf('c2p'))).toHaveLength(0);
    await simulateSandboxReply(pool, as(), { phone: '9876543240', text: 'Confirm order', button: true });
    await tick(); // the confirmation journey records the Confirm…
    await tick(); // …and the next worker pass starts the offer (seconds later in production)
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['cod_confirm', 'cod_to_prepaid_link']);
    expect(JSON.stringify(sentTemplates[1]!.components)).toContain('₹1,500');
    const [run] = await enrollmentsOf('c2p');
    expect(run).toMatchObject({ status: 'waiting', current_node_id: 'n_wait_pay' });

    // Support confirming by hand counts too, and does not stop a payment offer already running.
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543240', firstName: 'Neha', amount: 800 });
    await tick();
    const order = await latestOrder();
    await actOnCodOrder(pool, as('support'), order.id, 'confirm');
    await tick();
    const runs = await enrollmentsOf('c2p');
    expect(runs).toHaveLength(2);
    expect(runs.find((x) => x.id === run!.id)).toMatchObject({ status: 'waiting' });
    expect(runs.find((x) => x.trigger_ref_id === order.id)).toMatchObject({ status: 'waiting', current_node_id: 'n_wait_pay' });

    // A newer playbook version keeps the timing chosen at setup: nothing to offer.
    const v = (await pool.query<{ version: number }>(`select version from playbooks where key = 'cod_to_prepaid'`)).rows[0]!.version;
    try {
      await pool.query(`update playbooks set version = version + 1 where key = 'cod_to_prepaid'`);
      expect((await getJourney(pool, as(), journeys.c2p))!.update).toBeNull();
    } finally {
      await pool.query(`update playbooks set version = $1 where key = 'cod_to_prepaid'`, [v]);
    }
    await setJourneyStatus(pool, as(), journeys.c2p, 'paused');
  });

  it('flags an order paid online after the customer asked to cancel, and holds the thank-you', async () => {
    await pool.query(`update journeys set status = 'archived' where id = $1`, [journeys.c2p]);
    journeys.c2p = await installPlaybook(pool, as(), 'cod_to_prepaid', { templates, prepaidTiming: 'standalone' });
    await setJourneyStatus(pool, as(), journeys.c2p, 'active');
    await setJourneyStatus(pool, as(), journeys.cod!, 'active');
    const before = (await listNotifications(pool, as())).items.length;

    // The offer goes out 15 minutes after the order, while the confirmation is still unanswered.
    const meera = (await upsertContact(pool, hasher, as(), { firstName: 'Meera', phone: '9876543261', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), meera, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543261', firstName: 'Meera', amount: 950 });
    await tick();
    const order = await latestOrder();
    await shift(0.3);
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['cod_confirm', 'cod_to_prepaid_link']);
    const [run] = (await enrollmentsOf('c2p')).filter((x) => x.trigger_ref_id === order.id);
    const [link] = await q<{ provider_link_id: string }>(`select provider_link_id from payment_links where workspace_id = $1 and journey_enrollment_id = $2`, [run!.id]);

    // She replies "cancel" to the confirmation; nothing to review yet.
    await simulateSandboxReply(pool, as(), { phone: '9876543261', text: 'cancel', button: false });
    await tick();
    expect((await codQueue(pool, as('support'), 'action')).orders.find((o) => o.id === order.id)).toMatchObject({ state: 'cancel_requested', paidThenCancel: false });
    expect((await listNotifications(pool, as())).items.length).toBe(before);

    // Then she pays: the payment wins, the team is told, and no "ships as usual" thank-you goes out.
    sentTemplates.length = 0;
    expect((await pool.query<{ r: string }>('select app.pay_test_payment_link($1) as r', [link!.provider_link_id])).rows[0]!.r).toBe('paid');
    await tick();
    expect(sentTemplates).toEqual([]);
    expect((await enrollmentsOf('c2p')).find((x) => x.id === run!.id)).toMatchObject({ status: 'completed', exit_reason: 'converted' });
    const [thanks] = await q<{ outcome: string }>(`select outcome from journey_step_runs where workspace_id = $1 and enrollment_id = $2 and node_id = 'n_send_thanks'`, [run!.id]);
    expect(thanks!.outcome).toBe('skipped_order_under_review');
    const flagged = (await codQueue(pool, as('support'), 'action')).orders.find((o) => o.id === order.id);
    expect(flagged).toMatchObject({ view: 'action', paidThenCancel: true });
    const notes = (await listNotifications(pool, as())).items;
    expect(notes.length).toBe(before + 1);
    expect(notes[0]).toMatchObject({ type: 'cod_paid_then_cancel', payload: { order_id: order.id } });

    // Support keeps the order: it stays paid online and leaves the queue.
    await actOnCodOrder(pool, as('support'), order.id, 'confirm');
    const [kept] = await q<{ cod_status: string }>(`select cod_status::text from orders where workspace_id = $1 and id = $2`, [order.id]);
    expect(kept!.cod_status).toBe('converted_to_prepaid');
    expect((await codQueue(pool, as('support'), 'confirmed')).orders.find((o) => o.id === order.id)).toMatchObject({ paidThenCancel: false });
    await expect(actOnCodOrder(pool, as('support'), order.id, 'cancel')).rejects.toMatchObject({ code: 'conflict' });
    await setJourneyStatus(pool, as(), journeys.c2p, 'paused');
  });

  it('sends real Razorpay links when Razorpay is connected, and moves on when Razorpay says paid', async () => {
    const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
    const made: CreatePaymentLinkInput[] = [];
    let status: GatewayLink['status'] = 'created';
    let refuse = false;
    const gw: PaymentGatewayProvider = {
      provider: 'razorpay',
      verifyKeys: async (k) => {
        if (k.keySecret !== 'goodsecret1') throw new ProviderError('auth_expired', false, 'razorpay_401');
      },
      createLink: async (_k, input) => {
        made.push(input);
        return { id: 'plink_T1', url: 'https://rzp.io/i/t1', status: 'created', amountPaid: 0 };
      },
      findByReference: async () => null,
      fetchLink: async () => {
        if (refuse) throw new ProviderError('auth_expired', false, 'razorpay_401');
        return { id: 'plink_T1', url: 'https://rzp.io/i/t1', status, amountPaid: status === 'paid' ? 1 : 0 };
      },
    };
    await expect(connectRazorpay(pool, vault, gw, as(), { keyId: 'sk_live_x', keySecret: 'goodsecret1' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(connectRazorpay(pool, vault, gw, as(), { keyId: 'rzp_test_AbCdEf123456', keySecret: 'badsecret1' })).rejects.toMatchObject({ code: 'rejected' });
    await expect(connectRazorpay(pool, vault, gw, as('marketer'), { keyId: 'rzp_test_AbCdEf123456', keySecret: 'goodsecret1' })).rejects.toThrow();
    const g = await connectRazorpay(pool, vault, gw, as(), { keyId: 'rzp_test_AbCdEf123456', keySecret: 'goodsecret1' });
    expect(g).toMatchObject({ mode: 'test', keyId: 'rzp_test_AbCdEf123456', status: 'active' });
    expect(await getPaymentGateway(pool, as('analyst'))).toMatchObject({ id: g.id, mode: 'test' });

    await setJourneyStatus(pool, as(), journeys.c2p!, 'active');
    const ravi = (await upsertContact(pool, hasher, as(), { firstName: 'Ravi', phone: '9876543270', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), ravi, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543270', firstName: 'Ravi', amount: 1500 });
    await tick();
    const order = await latestOrder();
    await shift(0.3);
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toContain('cod_to_prepaid_link');
    const [run] = (await enrollmentsOf('c2p')).filter((x) => x.trigger_ref_id === order.id);
    const [link] = await q<{ id: string; provider: string; provider_link_id: string; gateway_id: string; test_mode: boolean; url: string }>(
      `select id, provider::text, provider_link_id, gateway_id, test_mode, url from payment_links where workspace_id = $1 and journey_enrollment_id = $2`,
      [run!.id],
    );
    // Our own short URL goes out at once; the Razorpay link follows.
    expect(link).toMatchObject({ provider: 'razorpay', gateway_id: g.id, test_mode: true, url: `https://go.nudgely.app/pay/${link!.provider_link_id}` });
    const page = async () => (await pool.query<{ i: Record<string, unknown> }>('select app.payment_link_page($1) as i', [link!.provider_link_id])).rows[0]!.i;
    expect(await page()).toMatchObject({ provider: 'razorpay', test: true, redirect: null, status: 'open', shop: 'Chai Co' });
    expect(await hasGatewayLinksToCreate(pool, ws.workspaceId)).toBe(true);
    expect(await workspacesWithPaymentWork(pool, 1000)).toContain(ws.workspaceId);
    // The test page cannot settle a real link.
    expect((await pool.query<{ r: string }>('select app.pay_test_payment_link($1) as r', [link!.provider_link_id])).rows[0]!.r).toBe('not_found');

    const opts = { linkBase: 'https://go.nudgely.app' };
    expect(await runPaymentLinkWork(pool, vault, gw, ws.workspaceId, opts)).toMatchObject({ created: 1, paid: 0 });
    expect(made[0]).toMatchObject({ referenceId: link!.id, amount: 1500, callbackUrl: link!.url, customer: { name: 'Ravi', phone: '+919876543270' } });
    expect(await page()).toMatchObject({ redirect: 'https://rzp.io/i/t1', status: 'open' });
    // Not due yet: nothing to do. The customer comes back from Razorpay: checked at once.
    expect(await runPaymentLinkWork(pool, vault, gw, ws.workspaceId, opts)).toMatchObject({ created: 0, paid: 0, closed: 0, failed: 0 });
    status = 'paid';
    expect((await pool.query<{ r: boolean }>('select app.request_payment_link_check($1) as r', [link!.provider_link_id])).rows[0]!.r).toBe(true);
    sentTemplates.length = 0;
    expect(await runPaymentLinkWork(pool, vault, gw, ws.workspaceId, opts)).toMatchObject({ paid: 1 });
    expect(await page()).toMatchObject({ status: 'paid' });
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['cod_to_prepaid_paid']);
    expect((await enrollmentsOf('c2p')).find((x) => x.id === run!.id)).toMatchObject({ status: 'completed', exit_reason: 'converted' });
    const [paidOrder] = await q<{ cod_status: string; financial_status: string }>(`select cod_status::text, financial_status from orders where workspace_id = $1 and id = $2`, [order.id]);
    expect(paidOrder).toMatchObject({ cod_status: 'converted_to_prepaid', financial_status: 'paid' });
    const recent = await recentPaymentLinks(pool, as());
    expect(recent[0]).toMatchObject({ id: link!.id, provider: 'razorpay', testMode: true, status: 'paid', ready: true });

    // Keys regenerated at Razorpay: the gateway shows the problem until reconnected.
    status = 'created';
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone: '9876543270', firstName: 'Ravi', amount: 900 });
    await tick();
    await shift(0.3);
    await tick();
    await runPaymentLinkWork(pool, vault, gw, ws.workspaceId, opts);
    await pool.query(`update payment_links set check_requested_at = now() where workspace_id = $1 and provider_ref is not null and status = 'created'`, [ws.workspaceId]);
    refuse = true;
    expect(await runPaymentLinkWork(pool, vault, gw, ws.workspaceId, opts)).toMatchObject({ failed: 1 });
    expect(await getPaymentGateway(pool, as())).toMatchObject({ status: 'error', lastError: expect.stringContaining('Connect Razorpay again') });

    // Disconnected: new links are test links again.
    expect(await disconnectPaymentGateway(pool, vault, as())).toBe(true);
    expect(await getPaymentGateway(pool, as())).toBeNull();
    const [audit] = await q<{ n: number }>(`select count(*)::int as n from audit_logs where workspace_id = $1 and target_type = 'payment_gateways'`);
    expect(audit!.n).toBe(2);
    await setJourneyStatus(pool, as(), journeys.c2p!, 'paused');
  });

  it('reminds a recognised shopper about a product they viewed, once a week, unless they start buying', async () => {
    journeys.browse = await installPlaybook(pool, as(), 'browse_abandonment', { templates });
    const j = (await getJourney(pool, as(), journeys.browse))!;
    expect(j.problems).toEqual([]);
    expect(j.goals).toEqual(['They add to cart or start checkout', 'An order is placed']);
    expect(j.notes.join(' ')).toContain('storefront tracking');
    await setJourneyStatus(pool, as(), journeys.browse, 'active');

    const shopper = async (name: string, phone: string) => {
      const id = (await upsertContact(pool, hasher, as(), { firstName: name, phone, source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
      return id;
    };
    const pooja = await shopper('Pooja', '9876543250');
    // The store does not know her as a customer yet: no logged-in views to simulate.
    await expect(sendTestStoreEvent(pool, as(), { kind: 'product_view', phone: '9876543250' })).rejects.toMatchObject({ code: 'not_found' });
    await sendTestStoreEvent(pool, as(), { kind: 'customer', phone: '9876543250', firstName: 'Pooja' });
    await tick();
    sentTemplates.length = 0;
    await sendTestStoreEvent(pool, as(), { kind: 'product_view', phone: '9876543250' });
    // An unknown visitor and one who declined tracking are left out.
    const raw = (topic: string, body: Record<string, unknown>) =>
      pool.query(`select app.ingest_inbound_event('storefront_pixel', $1, $2, $3, true, '{}', $4)`, [ws.workspaceId, topic, randomUUID(), { id: randomUUID(), name: topic, occurred_at: new Date().toISOString(), ...body }]);
    await raw('product_viewed', { customer_id: 'gid://shopify/Customer/999999999999', product_id: 'gid://shopify/Product/7000000001' });
    await raw('product_viewed', { click_token: 'Zz9Yy8Xx7W', product_id: 'gid://shopify/Product/7000000001' });
    const [known] = await q<{ value: string }>(`select value from contact_identities where workspace_id = $1 and contact_id = $2 and type = 'shopify_customer_id'`, [pooja]);
    await raw('product_viewed', { customer_id: known!.value, product_id: '7000000001', consent: { analytics: false } });
    const contactsBefore = (await q<{ n: number }>(`select count(*)::int as n from contacts where workspace_id = $1`))[0]!.n;
    await tick();
    expect((await q<{ n: number }>(`select count(*)::int as n from contacts where workspace_id = $1`))[0]!.n).toBe(contactsBefore);
    const notes = await q<{ status: string; last_error: string | null }>(
      `select status::text, last_error from inbound_events where workspace_id = $1 and provider = 'storefront_pixel' order by received_at`,
    );
    expect(notes.map((x) => `${x.status}:${x.last_error ?? ''}`)).toEqual([
      'processed:',
      'ignored:unidentified visitor',
      'ignored:unidentified visitor',
      'ignored:visitor declined tracking',
    ]);
    let runs = (await enrollmentsOf('browse')).filter((x) => x.contact_id === pooja);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'active', current_node_id: 'n_wait' });

    // A second look while waiting does not start another reminder.
    await sendTestStoreEvent(pool, as(), { kind: 'product_view', phone: '9876543250' });
    await tick();
    expect((await enrollmentsOf('browse')).filter((x) => x.contact_id === pooja)).toHaveLength(1);
    expect(sentTemplates).toHaveLength(0);

    await shift(1.1);
    await tick();
    expect(sentTemplates.map((x) => x.templateName)).toEqual(['browse_reminder']);
    expect(JSON.stringify(sentTemplates[0]!.components)).toContain('Masala chai, 250 g');
    const [link] = await q<{ code: string; destination_url: string }>(
      `select l.code, l.destination_url from short_links l join messages m on m.id = l.message_id where l.workspace_id = $1 and m.journey_id = $2`,
      [journeys.browse],
    );
    expect(link!.destination_url).toMatch(/^https:\/\/[^/]+\/products\/masala-chai\?/);
    expect((await enrollmentsOf('browse')).find((x) => x.id === runs[0]!.id)!.status).toBe('completed');

    // Within the week: another look (here by the message's click token) starts nothing.
    await raw('product_viewed', { click_token: link!.code, product_id: '7000000001' });
    await tick();
    const [last] = await q<{ status: string }>(`select status::text from inbound_events where workspace_id = $1 and provider = 'storefront_pixel' order by received_at desc limit 1`);
    expect(last!.status).toBe('processed');
    expect((await enrollmentsOf('browse')).filter((x) => x.contact_id === pooja)).toHaveLength(1);

    // Adding to cart ends it before the reminder; so does a product taken off sale.
    const ravi = await shopper('Ravi', '9876543251');
    const sita = await shopper('Sita', '9876543252');
    for (const phone of ['9876543251', '9876543252']) await sendTestStoreEvent(pool, as(), { kind: 'customer', phone });
    await tick();
    for (const phone of ['9876543251', '9876543252']) await sendTestStoreEvent(pool, as(), { kind: 'product_view', phone });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'add_to_cart', phone: '9876543251' });
    await tick();
    runs = await enrollmentsOf('browse');
    expect(runs.find((x) => x.contact_id === ravi)).toMatchObject({ status: 'exited', exit_reason: 'goal:g_cart' });
    await pool.query(`update products set status = 'archived' where workspace_id = $1`, [ws.workspaceId]);
    await shift(1.1);
    await tick();
    expect(sentTemplates).toHaveLength(1);
    const [skip] = await q<{ outcome: string }>(
      `select s.outcome from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id where s.workspace_id = $1 and e.contact_id = $2 and s.node_id = 'n_send'`,
      [sita],
    );
    expect(skip!.outcome).toBe('skipped_product_unavailable');
    await setJourneyStatus(pool, as(), journeys.browse, 'paused');
  });

  it('offers a newer playbook version with what it changes, and applies it only when asked', async () => {
    const def = async (id: string) =>
      (await q<{ id: string; version: number; definition: JourneyDefinition; published_at: Date | null }>(
        `select id, version, definition, published_at from journey_versions where workspace_id = $1 and journey_id = $2 order by version desc limit 1`,
        [id],
      ))[0]!;
    const bump = () => pool.query(`update playbooks set version = version + 1 where key = 'browse_abandonment' returning version`);
    const restore = await pool.query<{ version: number }>(`select version from playbooks where key = 'browse_abandonment'`);
    try {
      await pool.query(`update journeys set status = 'archived' where id = $1`, [journeys.browse]);
      const id = await installPlaybook(pool, as(), 'browse_abandonment', { templates });
      expect((await getJourney(pool, as(), id))!.update).toBeNull();

      // Pretend the journey came from an older playbook: a 2-hour wait and no message step.
      const v1 = await def(id);
      const old = structuredClone(v1.definition);
      old.nodes = old.nodes.filter((n) => n.id !== 'n_send');
      old.nodes.find((n) => n.id === 'n_wait')!.config.duration = 'PT2H';
      old.edges = old.edges.filter((e) => e.from !== 'n_send' && e.to !== 'n_send').concat({ from: 'n_wait', to: 'n_exit' });
      await pool.query(`update journey_versions set definition = $2 where id = $1`, [v1.id, JSON.stringify(old)]);
      expect((await getJourney(pool, as(), id))!.update).toBeNull(); // same playbook version: nothing offered
      const { rows } = await bump();

      const offer = (await getJourney(pool, as(), id))!.update!;
      expect(offer).toMatchObject({ fromVersion: rows[0]!.version - 1, toVersion: rows[0]!.version });
      expect(offer.changes).toEqual([
        '“Wait” waits 1 hour instead of 2 hours.',
        'Adds a step: “Still thinking about it?” (Send WhatsApp).',
      ]);
      expect(offer.needs).toEqual([{ key: 'browse_reminder', label: 'Still thinking about it?', suggestedTemplateId: templates.browse_reminder }]);
      expect((await getJourney(pool, as('analyst'), id))!.update).toBeNull();
      expect((await listJourneys(pool, as())).find((j) => j.id === id)!.updateAvailable).toBe(true);

      // Nothing changes until someone applies it, and a new message needs its template.
      expect((await def(id)).version).toBe(1);
      await expect(applyPlaybookUpdate(pool, as('analyst'), id, {})).rejects.toThrow();
      await expect(applyPlaybookUpdate(pool, as(), id, {})).rejects.toMatchObject({ code: 'invalid' });
      expect(await applyPlaybookUpdate(pool, as('marketer'), id, { browse_reminder: templates.browse_reminder! })).toEqual({ version: 2 });
      const v2 = await def(id);
      expect(v2.definition).toEqual(v1.definition);
      expect(v2.published_at).toBeNull(); // a draft journey stays a draft
      const after = (await getJourney(pool, as(), id))!;
      expect(after.update).toBeNull();
      expect(after.steps.map((x) => x.id)).toEqual(['n_wait', 'n_send', 'n_exit']);
      await expect(applyPlaybookUpdate(pool, as(), id, {})).rejects.toMatchObject({ code: 'not_found' });
      const [audit] = await q<{ after: Record<string, unknown> }>(
        `select after from audit_logs where workspace_id = $1 and action = 'journey.playbook_updated' and target_id = $2`,
        [id],
      );
      expect(audit!.after).toMatchObject({ from_version: offer.fromVersion, to_version: offer.toVersion });

      // A journey that is on goes live with the update at once; people already in it stay on theirs.
      await setJourneyStatus(pool, as(), id, 'active');
      const live = await def(id);
      const older = structuredClone(live.definition);
      older.nodes.find((n) => n.id === 'n_send')!.config.max_delay = 'PT6H';
      await pool.query(`update journey_versions set definition = $2 where id = $1`, [live.id, JSON.stringify(older)]);
      await bump();
      expect((await getJourney(pool, as(), id))!.update!.changes).toEqual(['“Still thinking about it?” is skipped when it would go out more than 12 hours late (was 6 hours).']);
      await applyPlaybookUpdate(pool, as(), id);
      const v3 = await def(id);
      expect(v3.version).toBe(3);
      expect(v3.published_at).not.toBeNull();
      const [j] = await q<{ active_version_id: string; status: string }>(`select active_version_id, status from journeys where workspace_id = $1 and id = $2`, [id]);
      expect(j).toMatchObject({ active_version_id: v3.id, status: 'active' });
      await setJourneyStatus(pool, as(), id, 'paused');
    } finally {
      await pool.query(`update playbooks set version = $1 where key = 'browse_abandonment'`, [restore.rows[0]!.version]);
    }
  });

  it('asks for a review after delivery and wins customers back, stopping when they order again', async () => {
    await pool.query(`update messaging_policies set freq_caps = '{"marketing": {"whatsapp": {"max": 10, "per": "P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
    const phone = '9876543299';
    const dev = (await upsertContact(pool, hasher, as(), { firstName: 'Dev', phone, source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), dev, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    const ids: Record<string, string> = {};
    for (const key of ['review_request', 'win_back']) {
      // These playbooks take their starter template from the template library.
      const { created, drafts } = await createStarterTemplates(pool, as(), key, 'https://go.nudgely.test');
      expect(created).toBe(1);
      for (const id of drafts) await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
      const [t] = await q<{ id: string }>(`select id from templates where workspace_id = $1 and name = $2`, [key === 'review_request' ? 'review_request' : 'win_back']);
      ids[key] = t!.id;
    }
    const setup = await playbookSetup(pool, as(), 'win_back');
    expect(setup.notes.join(' ')).toContain('Stops as soon as the customer places another order');
    journeys.review = await installPlaybook(pool, as(), 'review_request', { templates: { review_request: ids.review_request! } });
    journeys.winback = await installPlaybook(pool, as(), 'win_back', { templates: { win_back: ids.win_back! } });
    await setJourneyStatus(pool, as(), journeys.review!, 'active');
    await setJourneyStatus(pool, as(), journeys.winback!, 'active');
    sentTemplates.length = 0;

    await sendTestStoreEvent(pool, as(), { kind: 'order', phone, firstName: 'Dev', amount: 650 });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone, shipmentStatus: 'shipped' });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone, shipmentStatus: 'delivered' });
    await tick();
    expect((await enrollmentsOf('winback')).map((e) => e.status)).toEqual(['active']);
    expect((await enrollmentsOf('review')).map((e) => e.status)).toEqual(['active']);
    expect(sentTemplates.filter((t) => ['review_request', 'win_back'].includes(t.templateName))).toEqual([]);

    await shift(3 * 24 + 1);
    await tick();
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['review_request']);
    expect(JSON.stringify(sentTemplates[0]!.components)).toContain('Dev');
    await shift(72 * 24);
    await tick();
    expect(sentTemplates.map((t) => t.templateName)).toEqual(['review_request', 'win_back']);
    expect((await enrollmentsOf('winback')).map((e) => e.status)).toEqual(['completed']);

    // Another order ships, then they buy again (cash on delivery): no win-back for that one.
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone, amount: 400 });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'shipment', phone, shipmentStatus: 'shipped' });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'cod_order', phone, amount: 300 });
    await tick();
    const w = await enrollmentsOf('winback');
    expect(w.map((e) => e.status)).toEqual(['completed', 'exited']);
    // A COD order may also raise order.created; either goal ends it.
    expect(w[1]!.exit_reason).toMatch(/^goal:g_reorder(_cod)?$/);
  });
});
