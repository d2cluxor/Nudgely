import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider, verifyWebhookSignature } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  changeConsentManually,
  createPool,
  createWebhookEndpoint,
  createWorkspace,
  deliverDueWebhooks,
  fanOutWebhookEvents,
  getWebhookEndpoint,
  listWebhookEndpoints,
  replayWebhookDeliveries,
  rotateWebhookSecret,
  sendWebhookTest,
  setWebhookEndpointStatus,
  simulateSandboxReply,
  upsertContact,
  workspacesWithWebhookWork,
  type Membership,
  type WebhookRequest,
  type WebhookResponse,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('outbound webhooks against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `wh-owner-${run}@example.test` };
  let ws: Membership;
  let contactId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  const received: WebhookRequest[] = [];
  let answer: (req: WebhookRequest) => WebhookResponse = () => ({ status: 200, durationMs: 5 });
  const transport = async (req: WebhookRequest) => {
    received.push(req);
    return answer(req);
  };
  const deliver = () => deliverDueWebhooks(pool, ws.workspaceId, vault, transport, { random: () => 0.5 });
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  /** Make every waiting retry due now. */
  const due = () => pool.query(`update webhook_deliveries set next_attempt_at = now() where workspace_id = $1 and status in ('pending', 'retrying')`, [ws.workspaceId]);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Hook Co', slug: `wh-${run}` });
    await addSandboxWhatsApp(pool, as());
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  let endpointId = '';
  let secret = '';

  it('creates endpoints with checked addresses, a one-time secret and owner-only access', async () => {
    await expect(createWebhookEndpoint(pool, vault, as('marketer'), { url: 'https://hooks.example.com/n', eventTypes: ['consent.granted'] })).rejects.toThrow();
    await expect(createWebhookEndpoint(pool, vault, as(), { url: 'http://hooks.example.com/n', eventTypes: ['consent.granted'] })).rejects.toMatchObject({ code: 'invalid' });
    await expect(createWebhookEndpoint(pool, vault, as(), { url: 'https://127.0.0.1/n', eventTypes: ['consent.granted'] })).rejects.toMatchObject({ code: 'invalid' });
    await expect(createWebhookEndpoint(pool, vault, as(), { url: 'https://hooks.example.com/n', eventTypes: ['nope'] })).rejects.toMatchObject({ code: 'invalid' });

    const created = await createWebhookEndpoint(pool, vault, as('developer'), {
      url: 'https://hooks.example.com/nudgely',
      eventTypes: ['consent.granted', 'consent.withdrawn', 'inbound.text', 'inbound.opt_out', 'bogus'],
      description: 'CRM sync',
    });
    endpointId = created.id;
    secret = created.secret;
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const list = await listWebhookEndpoints(pool, as());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ eventTypes: ['consent.granted', 'consent.withdrawn', 'inbound.text', 'inbound.opt_out'], includePii: false, status: 'active' });
    expect(JSON.stringify(list)).not.toContain(secret);
    const audit = await q<{ action: string }>(`select action from audit_logs where workspace_id = $1 and target_id = $2`, [endpointId]);
    expect(audit.map((a) => a.action)).toContain('webhook.created');
  });

  it('fans out consent changes and delivers them signed, without personal data by default', async () => {
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked in store' });
    expect(await workspacesWithWebhookWork(pool)).toContain(ws.workspaceId);
    const f = await fanOutWebhookEvents(pool, ws.workspaceId);
    expect(f.deliveries).toBe(1);
    expect((await fanOutWebhookEvents(pool, ws.workspaceId)).deliveries).toBe(0); // marked done

    const r = await deliver();
    expect(r).toMatchObject({ attempted: 1, succeeded: 1 });
    const req = received.at(-1)!;
    expect(req.url).toBe('https://hooks.example.com/nudgely');
    const t = Number(req.headers['nudgely-webhook-timestamp']);
    expect(verifyWebhookSignature(secret, req.headers['nudgely-signature']!, req.body, t)).toBe(true);
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({ type: 'consent.granted', workspace_id: ws.workspaceId, livemode: false });
    expect(body.id).toBe(req.headers['nudgely-webhook-id']);
    expect(body.data.object).toMatchObject({ object: 'consent', contact_id: contactId, channel: 'whatsapp', purpose: 'marketing', status: 'granted' });
    expect(req.body).not.toContain('9876543210');

    const d = (await getWebhookEndpoint(pool, as(), endpointId))!;
    expect(d.deliveries[0]).toMatchObject({ status: 'succeeded', attemptCount: 1, eventType: 'consent.granted' });
    expect(d.lastSuccessAt).toBeInstanceOf(Date);
  });

  it('sends customer replies as inbound events', async () => {
    await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'Is my order coming today?', button: false });
    await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'STOP', button: false });
    await fanOutWebhookEvents(pool, ws.workspaceId);
    await deliver();
    const types = received.slice(-3).map((x) => JSON.parse(x.body).type);
    expect(types).toEqual(['inbound.text', 'consent.withdrawn', 'inbound.opt_out']);
    const text = JSON.parse(received.at(-3)!.body).data.object;
    expect(text).toMatchObject({ object: 'inbound_message', intent: 'free_text', text: null });
  });

  it('retries with backoff, then dead-letters, notifies and replays', async () => {
    answer = () => ({ status: 503, durationMs: 12, excerpt: 'busy', retryAfter: '120' });
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked again in store' });
    await fanOutWebhookEvents(pool, ws.workspaceId);
    const first = await deliver();
    expect(first).toMatchObject({ attempted: 1, failed: 1, deadLettered: 0 });
    const [row] = await q<{ id: string; status: string; wait: number; last_response_status: number; attempt_log: unknown[] }>(
      `select id, status, extract(epoch from next_attempt_at - last_attempt_at)::int as wait, last_response_status, attempt_log
         from webhook_deliveries where workspace_id = $1 order by created_at desc limit 1`,
    );
    expect(row).toMatchObject({ status: 'retrying', last_response_status: 503 });
    expect(row!.wait).toBeGreaterThanOrEqual(119); // Retry-After beat the 30 s first step
    expect(await deliver()).toMatchObject({ attempted: 0 }); // not due yet

    for (let i = 2; i <= 12; i++) {
      await due();
      await deliver();
    }
    const [dead] = await q<{ status: string; attempt_count: number }>(`select status, attempt_count from webhook_deliveries where workspace_id = $1 and id = $2`, [row!.id]);
    expect(dead).toEqual({ status: 'dead_lettered', attempt_count: 12 });
    const letters = await q(`select * from webhook_dead_letters where workspace_id = $1 and delivery_id = $2`, [row!.id]);
    expect(letters).toHaveLength(1);
    const notes = await q<{ type: string }>(`select type from notifications where workspace_id = $1`);
    expect(notes.map((n) => n.type)).toContain('webhook_dead_letter');
    // Health counters change on every attempt; the audit log only records settings changes.
    const audits = await q(`select 1 from audit_logs where workspace_id = $1 and target_id = $2 and action = 'webhook_endpoints.update'`, [endpointId]);
    expect(audits).toHaveLength(0);
    let d = (await getWebhookEndpoint(pool, as(), endpointId))!;
    expect(d).toMatchObject({ consecutiveFailures: 12, counts: { deadLetters: 1 } });
    expect(d.deliveries.find((x) => x.id === row!.id)).toMatchObject({ canReplay: true, attemptCount: 12 });
    expect(d.deliveries.find((x) => x.id === row!.id)!.lastError).toBe('HTTP 503');

    await expect(replayWebhookDeliveries(pool, as('analyst'), endpointId, row!.id)).rejects.toThrow();
    answer = () => ({ status: 204, durationMs: 3 });
    expect(await replayWebhookDeliveries(pool, as('developer'), endpointId, row!.id)).toBe(1);
    await expect(replayWebhookDeliveries(pool, as(), endpointId, row!.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await deliver()).toMatchObject({ succeeded: 1 });
    const originalEventId = JSON.parse(received.at(-1)!.body).id;
    d = (await getWebhookEndpoint(pool, as(), endpointId))!;
    expect(d.deliveries[0]).toMatchObject({ isReplay: true, status: 'succeeded', eventId: originalEventId });
    expect(d).toMatchObject({ consecutiveFailures: 0, failingSince: null, counts: { deadLetters: 0 } });
  });

  it('recovers a lost lease and caps concurrency per endpoint', async () => {
    const id = await sendWebhookTest(pool, as(), endpointId);
    await pool.query(`update webhook_deliveries set status = 'in_flight', attempt_count = 1, last_attempt_at = now() - interval '5 minutes' where id = $1`, [id]);
    // max_attempts is 1 for a test ping, so the interrupted ping goes to the dead letters.
    await deliver();
    const [ping] = await q<{ status: string }>(`select status from webhook_deliveries where workspace_id = $1 and id = $2`, [id]);
    expect(ping!.status).toBe('dead_lettered');

    await pool.query(`update webhook_endpoints set max_in_flight = 2 where id = $1`, [endpointId]);
    for (let i = 0; i < 3; i++) await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: i % 2 ? 'grant' : 'withdraw', note: `Change number ${i} in store` });
    await fanOutWebhookEvents(pool, ws.workspaceId);
    expect(await deliver()).toMatchObject({ attempted: 2 });
    expect(await deliver()).toMatchObject({ attempted: 1 });
  });

  it('rotates secrets with a 24 hour overlap, pauses, resumes and disables on 410', async () => {
    const rotated = await rotateWebhookSecret(pool, vault, as(), endpointId);
    expect(rotated.secret).not.toBe(secret);
    const ping = await sendWebhookTest(pool, as(), endpointId);
    await deliver();
    const req = received.at(-1)!;
    const t = Number(req.headers['nudgely-webhook-timestamp']);
    expect(verifyWebhookSignature(rotated.secret, req.headers['nudgely-signature']!, req.body, t)).toBe(true);
    expect(verifyWebhookSignature(secret, req.headers['nudgely-signature']!, req.body, t)).toBe(true);
    expect(JSON.parse(req.body)).toMatchObject({ type: 'ping', data: { object: {} } });
    expect(ping).toBeTruthy();

    await setWebhookEndpointStatus(pool, vault, as(), endpointId, 'pause');
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Granted again by phone' });
    expect((await fanOutWebhookEvents(pool, ws.workspaceId)).deliveries).toBe(1); // collected while paused
    expect(await deliver()).toMatchObject({ attempted: 0 });
    await setWebhookEndpointStatus(pool, vault, as(), endpointId, 'resume');
    answer = () => ({ status: 410, durationMs: 4 });
    expect(await deliver()).toMatchObject({ attempted: 1, deadLettered: 1 });
    const [ep] = await q<{ status: string }>(`select status from webhook_endpoints where workspace_id = $1 and id = $2`, [endpointId]);
    expect(ep!.status).toBe('disabled');
    expect(await listWebhookEndpoints(pool, as())).toHaveLength(0);
    const notes = await q<{ type: string }>(`select type from notifications where workspace_id = $1`);
    expect(notes.map((n) => n.type)).toContain('webhook_disabled');
  });

  it('includes personal data only when asked, and pauses after three failing days', async () => {
    answer = () => ({ status: 500, durationMs: 4 });
    const { id } = await createWebhookEndpoint(pool, vault, as(), { url: 'https://hooks.example.com/pii', eventTypes: ['consent.granted'], includePii: true });
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Withdrawn' });
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up at the counter' });
    expect((await fanOutWebhookEvents(pool, ws.workspaceId)).deliveries).toBe(1);
    const before = received.length;
    await pool.query(`update webhook_endpoints set consecutive_failures = 60, failing_since = now() - interval '4 days' where id = $1`, [id]);
    await deliver();
    expect(received.length).toBe(before + 1);
    expect(JSON.parse(received.at(-1)!.body).data.object).toMatchObject({ phone: '+919876543210' });
    const d = (await getWebhookEndpoint(pool, as(), id))!;
    expect(d).toMatchObject({ status: 'paused_auto', pausedReason: 'No successful delivery for 3 days' });
    await setWebhookEndpointStatus(pool, vault, as(), id, 'remove');
    expect(await getWebhookEndpoint(pool, as(), id)).toBeNull();
  });
});
