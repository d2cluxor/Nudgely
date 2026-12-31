import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { ApiError, emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  apiContactConsents,
  apiGetContact,
  apiGetMessage,
  apiListCampaigns,
  apiListContacts,
  apiListJourneys,
  apiListMessages,
  apiListOrders,
  apiListProducts,
  apiListSegments,
  apiListTemplates,
  apiRecordConsent,
  apiRecordEvents,
  apiSendMessage,
  apiUpdateContact,
  apiUpsertContact,
  apiWorkspace,
  authenticateApiKey,
  consumeRateLimit,
  createApiKey,
  createPool,
  createTemplate,
  createWorkspace,
  listApiKeys,
  requestHash,
  revokeApiKey,
  saveTemplate,
  submitTemplate,
  withIdempotency,
  type ApiPrincipal,
  type JourneySender,
  type SendRequest,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Public API v1 against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const pepper = randomBytes(32);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `api-owner-${run}@example.test` };
  let ws: Membership;
  let live: ApiPrincipal;
  let test: ApiPrincipal;
  let contactId = '';
  const phone = `+9197${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'utility' };
    },
    session: async () => ({ ok: true, providerMessageId: 'x' }),
  };
  const err = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof ApiError) return e;
      throw e;
    }
    throw new Error('expected an ApiError');
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'API Co', slug: `api-${run}` });
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    const t = await createTemplate(pool, as(), { name: 'Order Note', category: 'utility', language: 'en' });
    await saveTemplate(pool, as(), t.id, {
      ...emptyDraft('order_note', 'utility', 'en'),
      body: 'Hi {{1}}, your order {{2}} is packed.',
      variables: { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' }, 'body.2': { sample: '#1001', binding: 'static', fallback: 'your order' } },
    });
    await submitTemplate(pool, as(), t.id, accountId, async () => ({ externalTemplateId: 'sbx_api', status: 'APPROVED' }));
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates keys within the role, authenticates and revokes them', async () => {
    const all = ['contacts:read', 'contacts:write', 'consents:read', 'consents:write', 'messages:send', 'messages:read', 'templates:read', 'events:write', 'orders:read', 'products:read', 'campaigns:read', 'segments:read', 'journeys:read'] as const;
    const k = await createApiKey(pool, as(), pepper, { name: 'Backend', scopes: [...all], environment: 'live', expiresInDays: null });
    expect(k.key).toMatch(/^pk_live_[a-z0-9]{8}\.[A-Za-z0-9]{43}$/);
    const tk = await createApiKey(pool, as(), pepper, { name: 'Staging', scopes: [...all], environment: 'test', expiresInDays: 30 });
    await expect(createApiKey(pool, as('analyst'), pepper, { name: 'x', scopes: ['contacts:read'], environment: 'live', expiresInDays: null })).rejects.toThrow();
    live = await authenticateApiKey(pool, pepper, `Bearer ${k.key}`, '10.0.0.1');
    test = await authenticateApiKey(pool, pepper, `Bearer ${tk.key}`, null);
    expect(live).toMatchObject({ workspaceId: ws.workspaceId, environment: 'live' });
    expect(test.environment).toBe('test');
    expect((await err(authenticateApiKey(pool, pepper, `Bearer ${k.key.slice(0, -1)}${k.key.endsWith('x') ? 'y' : 'x'}`, null))).status).toBe(401);
    expect((await err(authenticateApiKey(pool, pepper, null, null))).status).toBe(401);
    const listed = await listApiKeys(pool, as());
    expect(listed.find((x) => x.prefix === k.prefix)).toMatchObject({ name: 'Backend' });
    // A key that only reads cannot write.
    const ro = await createApiKey(pool, as(), pepper, { name: 'RO', scopes: ['contacts:read'], environment: 'live', expiresInDays: null });
    const rop = await authenticateApiKey(pool, pepper, `Bearer ${ro.key}`, null);
    const forbidden = await err(apiUpsertContact(pool, hasher, rop, 'r', { phone }));
    expect(forbidden.status).toBe(403);
    await revokeApiKey(pool, as(), ro.id);
    expect((await err(authenticateApiKey(pool, pepper, `Bearer ${ro.key}`, null))).status).toBe(401);
  });

  it('limits requests per minute and replays idempotent requests', async () => {
    const r = await consumeRateLimit(pool, live);
    expect(r.limit).toBe(60);
    expect(r.remaining).toBe(59);
    const over = await err(consumeRateLimit(pool, live, 60));
    expect(over.status).toBe(429);
    await pool.query('delete from api_rate_counters where workspace_id = $1', [ws.workspaceId]);

    let calls = 0;
    const h = requestHash('POST', '/events', '{"a":1}');
    const fn = async () => ({ status: 202, body: { n: ++calls } });
    const a = await withIdempotency(pool, live, 'idem-key-0001', h, fn);
    const b = await withIdempotency(pool, live, 'idem-key-0001', h, fn);
    expect(a).toMatchObject({ status: 202, replayed: false });
    expect(b).toMatchObject({ status: 202, body: { n: 1 }, replayed: true });
    expect(calls).toBe(1);
    const reused = await err(withIdempotency(pool, live, 'idem-key-0001', requestHash('POST', '/events', '{"a":2}'), fn));
    expect(reused).toMatchObject({ status: 422, code: 'idempotency_key_reused' });
    // The test key has its own key space.
    expect((await withIdempotency(pool, test, 'idem-key-0001', h, fn)).replayed).toBe(false);
  });

  it('upserts, reads, lists and updates contacts', async () => {
    const bad = await err(apiUpsertContact(pool, hasher, live, 'r', { phone: '12' }));
    expect(bad).toMatchObject({ status: 400, code: 'invalid_phone' });
    const sim = await apiUpsertContact(pool, hasher, test, 'r', { phone });
    expect(sim.body).toMatchObject({ livemode: false, simulated: true });
    const c1 = await apiUpsertContact(pool, hasher, live, 'r', { phone, first_name: 'Asha', tags: ['vip'], attributes: { tier: 'gold' } });
    expect(c1.status).toBe(201);
    const body = c1.body as { id: string; phone: string; consents: unknown };
    contactId = body.id;
    expect(body).toMatchObject({ phone, consents: { whatsapp: { marketing: 'unknown', transactional: 'unknown' } } });
    const c2 = await apiUpsertContact(pool, hasher, live, 'r', { phone, email: `asha-${run}@example.test` });
    expect(c2.status).toBe(200);
    expect((await apiGetContact(pool, live, 'r', contactId)).email).toBe(`asha-${run}@example.test`);
    expect((await err(apiGetContact(pool, live, 'r', randomUUID()))).status).toBe(404);
    const list = await apiListContacts(pool, live, 'r', { limit: 10, phone });
    expect(list.data.map((x) => x.id)).toEqual([contactId]);
    const upd = await apiUpdateContact(pool, live, 'r', contactId, { last_name: 'Rao', add_tags: ['loyal'], remove_tags: ['vip'], attributes: { city: 'Pune' } });
    expect(upd).toMatchObject({ last_name: 'Rao', tags: ['loyal'], attributes: { tier: 'gold', city: 'Pune' } });
    // Pagination: one per page.
    await apiUpsertContact(pool, hasher, live, 'r', { email: `b-${run}@example.test` });
    const p1 = await apiListContacts(pool, live, 'r', { limit: 1 });
    expect(p1.has_more).toBe(true);
    const p2 = await apiListContacts(pool, live, 'r', { limit: 1, cursor: p1.next_cursor });
    expect(p2.data[0]!.id).not.toBe(p1.data[0]!.id);
  });

  it('records consent with evidence', async () => {
    const noEvidence = await err(apiRecordConsent(pool, live, 'r', contactId, { channel: 'whatsapp', purpose: 'transactional', action: 'grant', notice_version: 'v1' }));
    expect(noEvidence).toMatchObject({ status: 400, extra: { param: 'evidence' } });
    const r = await apiRecordConsent(pool, live, 'r', contactId, {
      channel: 'whatsapp', purpose: 'transactional', action: 'grant', notice_version: 'checkout-v3', evidence: { page: 'checkout', checkbox: 'Send me order updates on WhatsApp' },
    });
    expect(r.status).toBe(201);
    const s = await apiContactConsents(pool, live, 'r', contactId);
    expect(s.current.whatsapp.transactional).toBe('granted');
    expect(s.events[0]).toMatchObject({ action: 'grant', notice_version: 'checkout-v3' });
  });

  it('sends a template with caller values, skips without consent, and the worker delivers it', async () => {
    const other = (await apiUpsertContact(pool, hasher, live, 'r', { phone: `+9198${String(Date.now()).slice(-8)}` })).body as { id: string };
    const skipped = await apiSendMessage(pool, hasher, live, 'r', { contact_id: other.id, template: { name: 'order_note', language: 'en' }, variables: { 'body.2': '#2001' } });
    expect(skipped.body).toMatchObject({ status: 'skipped', skip_reason: 'no_consent', source: 'api' });
    const strict = await err(apiSendMessage(pool, hasher, live, 'r', { contact_id: other.id, template: { name: 'order_note' }, variables: { 'body.2': '#2001' }, on_block: 'error' }));
    expect(strict).toMatchObject({ status: 422, code: 'consent_missing' });
    const unknown = await err(apiSendMessage(pool, hasher, live, 'r', { contact_id: contactId, template: { name: 'nope' } }));
    expect(unknown.code).toBe('unknown_template');
    const sim = await apiSendMessage(pool, hasher, test, 'r', { to: phone, template: { name: 'order_note' }, variables: { 'body.2': '#2002' } });
    expect(sim.body).toMatchObject({ simulated: true, status: 'queued' });

    const q = await apiSendMessage(pool, hasher, live, 'r', { to: phone, template: { name: 'order_note', language: 'en' }, variables: { 'body.2': '#2002' } });
    expect(q.status).toBe(202);
    const m = q.body as { id: string; status: string };
    expect(m.status).toBe('queued');
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    const req = sent.find((x) => x.messageId === m.id)!;
    expect(req).toMatchObject({ to: phone, templateName: 'order_note', language: 'en' });
    expect(JSON.stringify(req.components)).toContain('#2002');
    expect(JSON.stringify(req.components)).toContain('Asha');
    const got = await apiGetMessage(pool, live, 'r', m.id);
    expect(got).toMatchObject({ status: 'sent', provider_message_id: `wamid.${m.id}`, template: 'order_note' });
    const listed = await apiListMessages(pool, live, 'r', { limit: 10, contactId });
    expect(listed.data.map((x) => x.id)).toContain(m.id);
  });

  it('accepts custom events for known contacts', async () => {
    const r = await apiRecordEvents(pool, hasher, live, 'r', {
      events: [
        { name: 'loyalty.tier_upgraded', contact: { phone }, properties: { tier: 'gold' } },
        { name: 'loyalty.tier_upgraded', contact: { phone: '+919000000001' } },
      ],
    });
    expect(r).toMatchObject({ accepted: 1, results: [{ status: 'accepted', contact_id: contactId }, { status: 'contact_not_found' }] });
    const ev = await pool.query(`select payload from domain_events where workspace_id = $1 and event_type = 'api.event'`, [ws.workspaceId]);
    expect(ev.rows[0].payload).toMatchObject({ name: 'loyalty.tier_upgraded', properties: { tier: 'gold' } });
    expect((await err(apiRecordEvents(pool, hasher, live, 'r', { name: 'Bad Name' }))).status).toBe(400);
  });

  it('serves the read-only lists', async () => {
    expect(await apiWorkspace(pool, live, 'r')).toMatchObject({ id: ws.workspaceId, livemode: true, limits: { requests_per_minute: 60 } });
    expect((await apiListTemplates(pool, live, 'r', { limit: 10 })).data[0]).toMatchObject({ name: 'order_note', status: 'approved' });
    for (const fn of [apiListOrders, apiListProducts, apiListCampaigns, apiListSegments, apiListJourneys] as const) {
      const r = await fn(pool, live, 'r', { limit: 5 });
      expect(r).toMatchObject({ object: 'list', has_more: false });
    }
  });
});
