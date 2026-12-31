import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { REORDER_SLOT_SKIP, reorderSlotNote, sampleOrderPayload } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  apiListJourneys,
  authenticateApiKey,
  changeConsentManually,
  connectTestStore,
  createApiKey,
  createPool,
  createStarterTemplates,
  createWorkspace,
  dispatchDomainEvents,
  exitLabel,
  getJourney,
  installPlaybook,
  listJourneys,
  listPlaybooks,
  playbookSetup,
  processShopifyEvents,
  runReorderSweep,
  saveReplenishmentSettings,
  setJourneyStatus,
  submitTemplate,
  upsertContact,
  withWorkspace,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const DAY = 86_400_000;
const OIL = 8_200_000_001;
const VARIANT = OIL * 10 + 1;

/**
 * One reorder slot: "Running low? (predicted)" (order_due) and "Time to reorder" (reorder_due)
 * never both nudge the same customer within the window; the first to trigger wins.
 */
describe.skipIf(!url)('shared reorder slot against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `rs-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const journeys = { due: '', reorder: '' };
  const contacts: Record<string, string> = {};
  const phones: Record<string, string> = {};
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'marketing' };
    },
    session: async (_p, req) => ({ ok: true, providerMessageId: `test.${req.messageId}` }),
  };
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  const ingest = (topic: string, payload: Record<string, unknown>) =>
    withWorkspace(pool, { workspaceId: ws.workspaceId, userId: owner.id, actorType: 'user' }, (db) =>
      db.query(`select app.ingest_test_store_event($1, $2)`, [topic, payload]),
    );
  let orderSeq = Number(String(Date.now()).slice(-7)) * 100 + 7;
  /** An order of the hair oil 25 days ago: with a 28-day interval and 5 days' lead the reminder is due. */
  const order = async (who: string) => {
    const id = ++orderSeq;
    const base = sampleOrderPayload({ id, phone: phones[who]!, total: 499, createdAt: new Date(Date.now() - 25 * DAY) });
    await ingest('orders/create', {
      ...base,
      line_items: [{ id: id * 10, product_id: OIL, variant_id: VARIANT, title: 'Rosemary Hair Oil', sku: null, quantity: 1, price: '499.00', total_discount: '0.00' }],
    });
  };
  /** The nightly predictions found this customer's next order date today. */
  const orderDue = (who: string, dueOn: string, ago = '1 minute') =>
    q(
      `insert into domain_events (workspace_id, occurred_at, event_type, aggregate_type, aggregate_id, contact_id, payload)
       values ($1, now() - $3::interval, 'prediction.order_due', 'prediction', $2, $2, $4)`,
      [contacts[who], ago, { churn_risk: 'low', p_alive: 0.9, predicted_value: 1200, due_on: dueOn }],
    );
  const tick = async () => {
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
  };
  const enrollment = async (journey: string, who: string) =>
    q<{ status: string; exit_reason: string | null }>(
      `select status, exit_reason from journey_enrollments where workspace_id = $1 and journey_id = $2 and contact_id = $3 order by entered_at`,
      [journey, contacts[who]],
    );
  const messagesTo = async (who: string) =>
    q<{ journey_id: string; status: string }>(
      `select journey_id, status::text from messages where workspace_id = $1 and contact_id = $2 and journey_id is not null order by created_at`,
      [contacts[who]],
    );
  /** A reorder message the predicted journey sent `days` ago (made directly: no clock games). */
  const sentBefore = (who: string, days: number) =>
    q(
      `insert into messages (workspace_id, created_at, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, journey_id, sent_at)
       values ($1, now() - make_interval(days => $2), 'whatsapp', $3, $4, $5, 'marketing', $6, 'sent', $7, now() - make_interval(days => $2))`,
      [days, accountId, contacts[who], `+91${phones[who]}`, `rs:${run}:${who}`, journeys.due],
    );

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Glow Oils', slug: `rs-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    await connectTestStore(pool, as());
    let n = 0;
    for (const name of ['Asha', 'Bina', 'Chitra', 'Devi', 'Esha', 'Farah', 'Gita']) {
      phones[name] = `98766${String(43210 + n++)}`;
      contacts[name] = (await upsertContact(pool, hasher, as(), { firstName: name, phone: phones[name]!, source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), contacts[name]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    await ingest('products/update', {
      id: OIL,
      title: 'Rosemary Hair Oil',
      handle: 'rosemary-hair-oil',
      status: 'active',
      product_type: 'Hair Oil',
      tags: '',
      image: { src: `https://cdn.example.test/${OIL}.jpg` },
      variants: [{ id: VARIANT, sku: 'SKU-OIL', title: 'Default Title', price: '499.00', inventory_quantity: 50 }],
      updated_at: new Date().toISOString(),
    });
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await saveReplenishmentSettings(pool, as(), { enabled: true, defaultIntervalDays: 28, typeIntervals: '', leadDays: 5, minPairs: 5, discountPoolId: null });
    for (const key of ['order_due_reminder', 'product_reorder']) {
      const { drafts } = await createStarterTemplates(pool, as(), key, 'https://go.nudgely.test');
      for (const id of drafts) await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
    }
    for (const [slot, key] of [['due', 'order_due_reminder'], ['reorder', 'product_reorder']] as const) {
      const setup = await playbookSetup(pool, as(), key);
      const templates = Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? '']));
      journeys[slot] = await installPlaybook(pool, as(), key, { templates });
      await setJourneyStatus(pool, as(), journeys[slot], 'active');
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  it('names the two journeys plainly and says on each card that they share one slot', async () => {
    const list = await listPlaybooks(pool, as());
    const due = list.find((p) => p.key === 'order_due_reminder')!;
    const reorder = list.find((p) => p.key === 'product_reorder')!;
    expect(due.name).toBe('Running low? (predicted)');
    expect(due.description).toContain('own predicted next order date');
    expect(reorder.name).toBe('Time to reorder');
    expect(reorder.description).toContain('Running low? (predicted)');
    expect(reorderSlotNote('order_due_reminder')).toContain('first');
    const mine = await listJourneys(pool, as());
    expect(mine.map((j) => j.triggerType).sort()).toEqual(['order_due', 'reorder_due']);
    expect((await getJourney(pool, as(), journeys.due))!.notes.join(' ')).toContain('Shares one reorder slot with “Time to reorder”');
  });

  it('both on, predicted date first: only the predicted reminder goes, the per-product one is skipped', async () => {
    await order('Asha');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await tick(); // the order's own events first (an order is the journeys' goal)
    await orderDue('Asha', new Date().toISOString().slice(0, 10), '2 seconds');
    expect((await runReorderSweep(pool, ws.workspaceId)).raised).toBe(1);
    await tick(); // the predicted event is older: it enrolls first, then the reorder event finds the slot taken
    await tick();
    expect((await enrollment(journeys.reorder, 'Asha')).map((e) => [e.status, e.exit_reason])).toEqual([['exited', REORDER_SLOT_SKIP]]);
    expect(exitLabel(REORDER_SLOT_SKIP)).toContain('other reorder journey');
    const msgs = await messagesTo('Asha');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ journey_id: journeys.due, status: 'sent' });
    const rem = await q<{ status: string; skip_reason: string | null }>(
      `select status, skip_reason from replenishment_reminders where workspace_id = $1 and contact_id = $2`,
      [contacts.Asha],
    );
    expect(rem).toEqual([{ status: 'skipped', skip_reason: REORDER_SLOT_SKIP }]);
  });

  it('both on, product reminder first: the predicted reminder is skipped', async () => {
    await order('Bina');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await runReorderSweep(pool, ws.workspaceId);
    await tick();
    expect((await messagesTo('Bina')).map((m) => m.journey_id)).toEqual([journeys.reorder]);
    await orderDue('Bina', new Date().toISOString().slice(0, 10), '0 seconds');
    await tick();
    expect((await enrollment(journeys.due, 'Bina')).map((e) => [e.status, e.exit_reason])).toEqual([['exited', REORDER_SLOT_SKIP]]);
    expect(await messagesTo('Bina')).toHaveLength(1);
  });

  it('with one of them off, the other works as before', async () => {
    await setJourneyStatus(pool, as(), journeys.reorder, 'paused');
    await order('Chitra');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await runReorderSweep(pool, ws.workspaceId);
    await orderDue('Chitra', new Date().toISOString().slice(0, 10), '0 seconds');
    await tick();
    expect((await messagesTo('Chitra')).map((m) => m.journey_id)).toEqual([journeys.due]);
    expect(await enrollment(journeys.reorder, 'Chitra')).toEqual([]);

    await setJourneyStatus(pool, as(), journeys.reorder, 'active');
    await setJourneyStatus(pool, as(), journeys.due, 'paused');
    await order('Devi');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await runReorderSweep(pool, ws.workspaceId);
    await orderDue('Devi', new Date().toISOString().slice(0, 10));
    await tick();
    expect((await messagesTo('Devi')).map((m) => m.journey_id)).toEqual([journeys.reorder]);
    expect(sent.some((s) => s.templateName === 'product_reorder' && s.to.endsWith(phones.Devi!))).toBe(true);
    await setJourneyStatus(pool, as(), journeys.due, 'active');
  });

  it('frees the slot once the window (21 days by default, or the larger journey setting) has passed', async () => {
    await sentBefore('Esha', 22); // past the 21-day window
    await sentBefore('Farah', 20); // still inside it
    await order('Esha');
    await order('Farah');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await runReorderSweep(pool, ws.workspaceId);
    await tick();
    expect((await enrollment(journeys.reorder, 'Esha')).map((e) => e.exit_reason)).not.toContain(REORDER_SLOT_SKIP);
    expect((await messagesTo('Esha')).filter((m) => m.journey_id === journeys.reorder)).toHaveLength(1);
    expect((await enrollment(journeys.reorder, 'Farah')).map((e) => e.exit_reason)).toEqual([REORDER_SLOT_SKIP]);

    // The predicted journey asks for 30 days: the larger window wins, so 22 days ago still counts.
    await pool.query(
      `update journey_versions v set definition = jsonb_set(definition, '{reentry,shared_slot_days}', '30')
         from journeys j where j.id = $1 and v.id = j.active_version_id`,
      [journeys.due],
    );
    await sentBefore('Gita', 22);
    await order('Gita');
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await runReorderSweep(pool, ws.workspaceId);
    await tick();
    expect((await enrollment(journeys.reorder, 'Gita')).map((e) => e.exit_reason)).toEqual([REORDER_SLOT_SKIP]);
  });

  it('skipped enrollments are not "Started": a separate count on the list, the journey page, the API and MCP', async () => {
    const counts = async (journeyId: string) =>
      (await q<{ all: number; skipped: number }>(
        `select count(*)::int as all, count(*) filter (where exit_reason = $3)::int as skipped from journey_enrollments
          where workspace_id = $1 and journey_id = $2`,
        [journeyId, REORDER_SLOT_SKIP],
      ))[0]!;
    const reorder = await counts(journeys.reorder);
    const due = await counts(journeys.due);
    expect(reorder.skipped).toBeGreaterThanOrEqual(3); // Asha, Farah, Gita
    expect(due.skipped).toBeGreaterThanOrEqual(1); // Bina

    const list = await listJourneys(pool, as());
    for (const [id, c] of [[journeys.reorder, reorder], [journeys.due, due]] as const) {
      const row = list.find((j) => j.id === id)!;
      expect(row.entered).toBe(c.all - c.skipped);
      expect(row.skippedReorderSlot).toBe(c.skipped);
      const page = (await getJourney(pool, as(), id))!;
      expect(page.totals.entered).toBe(c.all - c.skipped);
      expect(page.totals.skippedReorderSlot).toBe(c.skipped);
      // Skipped ones are not "left early" either, and the parts add up to the started total.
      expect(page.totals.inProgress + page.totals.completed + page.totals.goalMet + page.totals.exited).toBeLessThanOrEqual(page.totals.entered);
    }

    // API /v1/journeys (and MCP list_journeys, which calls it).
    const pepper = randomBytes(32);
    const key = await createApiKey(pool, as(), pepper, { name: `rs-${run}`, scopes: ['journeys:read'], environment: 'live' });
    const principal = await authenticateApiKey(pool, pepper, `Bearer ${key.key}`, null);
    const api = (await apiListJourneys(pool, principal, `req_${run}`, { limit: 50 })) as { data: Array<Record<string, unknown>> };
    const r = api.data.find((j) => j.id === journeys.reorder)!;
    expect(r).toMatchObject({ started_enrollments: reorder.all - reorder.skipped, skipped_other_reorder_journey: reorder.skipped });
  });
});
