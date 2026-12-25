import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { localDate } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  TEST_PRODUCT_ID,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  apiCreateProductAlert,
  apiRecordEvents,
  apiUpdateContact,
  authenticateApiKey,
  changeConsentManually,
  connectTestStore,
  createApiKey,
  createPool,
  createTemplate,
  createWorkspace,
  dispatchDomainEvents,
  installPlaybook,
  playbookSetup,
  processShopifyEvents,
  raiseBirthdayEvents,
  saveTemplate,
  sendTestStoreEvent,
  setContactBirthday,
  setJourneyStatus,
  starterTemplates,
  submitTemplate,
  upsertContact,
  withWorkspace,
  workspacesWithBirthdayJourneys,
  type ApiPrincipal,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('product, birthday and custom-event journeys against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const pepper = randomBytes(32);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `pj-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let live: ApiPrincipal;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const journeys: Record<string, string> = {};
  const contacts: Record<string, string> = {};
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'marketing' };
    },
    session: async (_p, req) => ({ ok: true, providerMessageId: `test.${req.messageId}` }),
  };
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  const tick = async () => {
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    const d = await dispatchDomainEvents(pool, ws.workspaceId);
    const a = await advanceDueEnrollments(pool, ws.workspaceId, sender);
    return { ...d, ...a };
  };
  const enrolled = (journey: string) =>
    q<{ contact_id: string; status: string; exit_reason: string | null }>(
      `select contact_id, status, exit_reason from journey_enrollments where workspace_id = $1 and journey_id = $2 order by entered_at`,
      [journeys[journey]],
    );
  const product = (variant: { price: string; stock: number }, status = 'active') =>
    withWorkspace(pool, { workspaceId: ws.workspaceId, userId: owner.id, actorType: 'user' }, (db) =>
      db.query(`select app.ingest_test_store_event('products/update', $1)`, [
        {
          id: TEST_PRODUCT_ID,
          title: 'Masala chai, 250 g',
          handle: 'masala-chai',
          status,
          product_type: 'Tea',
          tags: 'test',
          variants: [{ id: TEST_PRODUCT_ID + 1, sku: 'CHAI-250', title: 'Default Title', price: variant.price, inventory_quantity: variant.stock }],
          updated_at: new Date().toISOString(),
        },
      ]),
    );
  const picks = (setup: { slots: Array<{ key: string; suggestedTemplateId: string | null }> }) =>
    Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? '']));
  const sentNames = () => sent.map((s) => s.templateName);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `pj-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    await connectTestStore(pool, as());
    for (const [name, phone] of [
      ['Asha', '9876543210'],
      ['Bina', '9876543211'],
      ['Chitra', '9876543212'],
    ] as const) {
      contacts[name] = (await upsertContact(pool, hasher, as(), { firstName: name, phone, source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), contacts[name]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    for (const key of ['back_in_stock_alert', 'price_drop_alert', 'birthday_wish', 'custom_event_message']) {
      const draft = starterTemplates('https://go.nudgely.test')[key]!;
      const { id } = await createTemplate(pool, as(), { name: key, category: draft.category, language: 'en' });
      await saveTemplate(pool, as(), id, draft);
      await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
    }
    const all = ['contacts:read', 'contacts:write', 'events:write'] as const;
    const k = await createApiKey(pool, as(), pepper, { name: 'Backend', scopes: [...all], environment: 'live', expiresInDays: null });
    live = await authenticateApiKey(pool, pepper, `Bearer ${k.key}`, null);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('sets up the new playbooks; the custom event one once per event name', async () => {
    for (const key of ['back_in_stock', 'price_drop', 'birthday']) {
      const setup = await playbookSetup(pool, as(), key);
      expect(setup.asksEventName).toBe(false);
      journeys[key] = await installPlaybook(pool, as(), key, { templates: picks(setup) });
      await setJourneyStatus(pool, as(), journeys[key]!, 'active');
    }
    const apiSetup = await playbookSetup(pool, as(), 'api_event');
    expect(apiSetup.asksEventName).toBe(true);
    const templates = picks(apiSetup);
    await expect(installPlaybook(pool, as(), 'api_event', { templates })).rejects.toMatchObject({ code: 'invalid' });
    await expect(installPlaybook(pool, as(), 'api_event', { templates, eventName: 'Not Valid!' })).rejects.toMatchObject({ code: 'invalid' });
    journeys.api = await installPlaybook(pool, as(), 'api_event', { templates, eventName: 'loyalty.tier_upgraded' });
    await expect(installPlaybook(pool, as(), 'api_event', { templates, eventName: 'loyalty.tier_upgraded' })).rejects.toMatchObject({ code: 'exists' });
    journeys.api2 = await installPlaybook(pool, as(), 'api_event', { templates, eventName: 'subscription.renewed' });
    await setJourneyStatus(pool, as(), journeys.api!, 'active');
    const names = await q<{ name: string }>(`select name from journeys where workspace_id = $1 and id = any($2) order by name`, [[journeys.api, journeys.api2]]);
    expect(names.map((n) => n.name)).toEqual(['Custom event: loyalty.tier_upgraded', 'Custom event: subscription.renewed']);
  });

  it('messages viewers and people who asked once a sold-out product is back, and never twice', async () => {
    // Asha looked at the product (logged in, so the store knows her); Bina asked to be told.
    await sendTestStoreEvent(pool, as(), { kind: 'customer', phone: '9876543210', firstName: 'Asha' });
    await tick();
    await sendTestStoreEvent(pool, as(), { kind: 'product_view', phone: '9876543210' });
    await tick();
    const productId = (await q<{ id: string }>(`select id from products where workspace_id = $1 and external_id = $2`, [String(TEST_PRODUCT_ID)]))[0]!.id;
    const created = await apiCreateProductAlert(pool, hasher, live, 'rid', { contact: { phone: '+919876543211' }, shopify_product_id: TEST_PRODUCT_ID });
    expect(created).toMatchObject({ status: 201, body: { object: 'product_alert', product_id: productId, created: true } });
    expect((await apiCreateProductAlert(pool, hasher, live, 'rid', { contact: { id: contacts.Bina }, product_id: productId })).status).toBe(200);
    await expect(apiCreateProductAlert(pool, hasher, live, 'rid', { contact: { phone: '+919000000000' }, product_id: productId })).rejects.toMatchObject({ status: 404 });
    await expect(apiCreateProductAlert(pool, hasher, live, 'rid', { contact: { id: contacts.Bina }, shopify_product_id: '123' })).rejects.toMatchObject({ status: 404 });
    await expect(apiCreateProductAlert(pool, hasher, live, 'rid', { contact: { id: contacts.Bina }, product_id: productId, kind: 'other' })).rejects.toMatchObject({ status: 400 });

    await product({ price: '349.00', stock: 0 }); // sells out: nothing to say
    await tick();
    expect(await enrolled('back_in_stock')).toEqual([]);
    await product({ price: '349.00', stock: 12 }); // back
    await tick();
    const e = await enrolled('back_in_stock');
    expect(e.map((x) => x.contact_id).sort()).toEqual([contacts.Asha, contacts.Bina].sort());
    expect(sentNames().filter((n) => n === 'back_in_stock_alert')).toHaveLength(2);
    expect(JSON.stringify(sent.at(-1)!.components)).toContain('Masala chai');
    const alerts = await q<{ notified_at: Date | null }>(`select notified_at from product_alerts where workspace_id = $1`);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.notified_at).not.toBeNull();

    // Sold out and back again within the week: the cooldown stops a second message.
    await product({ price: '349.00', stock: 0 });
    await tick();
    await product({ price: '349.00', stock: 5 });
    await tick();
    expect(sentNames().filter((n) => n === 'back_in_stock_alert')).toHaveLength(2);
  });

  it('tells interested people about a real price drop, with the old and new price', async () => {
    await product({ price: '339.00', stock: 5 }); // under 5%: not a drop
    await tick();
    expect(await enrolled('price_drop')).toEqual([]);
    await product({ price: '299.00', stock: 5 }); // 12% off 339
    await tick();
    expect((await enrolled('price_drop')).map((x) => x.contact_id)).toEqual([contacts.Asha]);
    const msg = sent.find((s) => s.templateName === 'price_drop_alert')!;
    expect(JSON.stringify(msg.components)).toContain('299');
    expect(JSON.stringify(msg.components)).toContain('339');
    // Archived products raise nothing.
    await product({ price: '199.00', stock: 5 }, 'archived');
    await tick();
    expect(sent.filter((s) => s.templateName === 'price_drop_alert')).toHaveLength(1);
  });

  it('wishes a happy birthday once on the day, in the workspace time zone', async () => {
    const today = localDate(new Date(), 'Asia/Kolkata');
    const mmdd = `${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
    await expect(setContactBirthday(pool, as(), contacts.Asha!, '1994-13-01')).rejects.toMatchObject({ code: 'invalid' });
    await expect(setContactBirthday(pool, as('analyst'), contacts.Asha!, `1994-${mmdd}`)).rejects.toThrow();
    expect(await setContactBirthday(pool, as(), contacts.Asha!, `1994-${mmdd}`)).toBe(`1994-${mmdd}`);
    // Through the API: the year is optional.
    const viaApi = await apiUpdateContact(pool, live, 'rid', contacts.Bina!, { birthday: `--${mmdd}` });
    expect(viaApi).toMatchObject({ birthday: `--${mmdd}` });
    await expect(apiUpdateContact(pool, live, 'rid', contacts.Chitra!, { birthday: '31/12/1990' })).rejects.toMatchObject({ status: 400 });

    expect((await workspacesWithBirthdayJourneys(pool)).map((w) => w.workspaceId)).toContain(ws.workspaceId);
    expect(await raiseBirthdayEvents(pool, ws.workspaceId, 'Asia/Kolkata')).toBe(2);
    expect(await raiseBirthdayEvents(pool, ws.workspaceId, 'Asia/Kolkata')).toBe(0);
    await tick();
    expect((await enrolled('birthday')).map((x) => x.contact_id).sort()).toEqual([contacts.Asha, contacts.Bina].sort());
    // Asha already had two marketing messages today (back in stock, price drop): the daily cap holds her wish back.
    const runs = await q<{ contact_id: string; outcome: string }>(
      `select e.contact_id, r.outcome from journey_step_runs r join journey_enrollments e on e.id = r.enrollment_id
        where r.workspace_id = $1 and e.journey_id = $2 and r.node_type = 'send_whatsapp'`,
      [journeys.birthday],
    );
    expect(Object.fromEntries(runs.map((r) => [r.contact_id, r.outcome]))).toEqual({ [contacts.Asha!]: 'skipped_frequency_cap', [contacts.Bina!]: 'sent' });
    expect(sentNames().filter((n) => n === 'birthday_wish')).toHaveLength(1);
    expect(await setContactBirthday(pool, as(), contacts.Bina!, '')).toBeNull();
  });

  it('starts the custom event journey from POST /v1/events and fills the message from its variables', async () => {
    const r = await apiRecordEvents(pool, hasher, live, 'rid', {
      events: [
        { name: 'loyalty.tier_upgraded', contact: { phone: '+919876543212' }, properties: { tier: 'gold' }, variables: { 'body.3': 'you are now a Gold member.', 'evil.1': 'x' } },
        { name: 'subscription.renewed', contact: { phone: '+919876543212' } }, // its journey is a draft
        { name: 'something.else', contact: { phone: '+919876543212' } },
      ],
    });
    expect(r.accepted).toBe(3);
    await tick();
    expect((await enrolled('api')).map((x) => x.contact_id)).toEqual([contacts.Chitra]);
    expect(await enrolled('api2')).toEqual([]);
    const msg = sent.find((s) => s.templateName === 'custom_event_message')!;
    expect(JSON.stringify(msg.components)).toContain('you are now a Gold member.');
    expect(JSON.stringify(msg.components)).not.toContain('evil');
    // Each event is a new journey run.
    await apiRecordEvents(pool, hasher, live, 'rid', { name: 'loyalty.tier_upgraded', contact: { id: contacts.Chitra } });
    await tick();
    expect(await enrolled('api')).toHaveLength(2);
    expect(JSON.stringify(sent.filter((s) => s.templateName === 'custom_event_message')[1]!.components)).toContain('please check your account.');
  });
});
