import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  changeConsentManually,
  checkSendable,
  createPool,
  createWorkspace,
  decideErasure,
  getContact,
  listContacts,
  listErasureRequests,
  processInboundMessage,
  requestErasure,
  runPendingErasures,
  upsertContact,
  withWorkspace,
  workspacesWithPendingErasures,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('erasure requests against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `er-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  let asha = '';
  let accountId = '';
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Erase Co', slug: `er-${run}` });
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', lastName: 'Rao', phone: '9876543210', email: 'asha@example.com', tags: ['vip'], source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up at the store counter' });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    // A sent message, a queued one, a reply, an order with Shopify's raw payload and a checkout.
    for (const [key, status] of [['m1', 'sent'], ['m2', 'queued']] as const)
      await pool.query(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, rendered)
         values ($1, 'whatsapp', $2, $3, '+919876543210', 'marketing', $4, $5, '{"body.1": "Asha"}')`,
        [ws.workspaceId, accountId, asha, `${run}:${key}`, status],
      );
    await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543210', type: 'text', text: 'My flat is 4B, Indiranagar', receivedAt: new Date(),
    });
    const store = (await q<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [ws.workspaceId, `s-${run}`, `${run}.myshopify.com`]))[0]!.id;
    await pool.query(
      `insert into orders (workspace_id, store_id, external_id, contact_id, email, phone_e164, total, placed_at, raw, status_url)
       values ($1, $2, $3, $4, 'asha@example.com', '+919876543210', 1299, now(), '{"shipping_address": {"address1": "4B"}}', 'https://x.test/status')`,
      [ws.workspaceId, store, `${run}-o1`, asha],
    );
    await pool.query(
      `insert into checkouts (workspace_id, store_id, external_id, contact_id, email, phone_e164, total, recovery_url, status)
       values ($1, $2, $3, $4, 'asha@example.com', '+919876543210', 1299, 'https://x.test/recover', 'abandoned')`,
      [ws.workspaceId, store, `${run}-k1`, asha],
    );
  });
  afterAll(() => pool.end());

  it('records a request with how the customer was verified', async () => {
    await expect(requestErasure(pool, as('marketer'), asha, { verification: 'Customer emailed from their address', customerAsked: true })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(requestErasure(pool, as('support'), asha, { verification: 'yes', customerAsked: true })).rejects.toMatchObject({ code: 'invalid' });
    await expect(requestErasure(pool, as('support'), randomUUID(), { verification: 'Customer emailed from their address', customerAsked: true })).rejects.toMatchObject({ code: 'not_found' });
    const r = await requestErasure(pool, as('support'), asha, { verification: 'Customer wrote from the email on file', customerAsked: true });
    expect(r.dueAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    await expect(requestErasure(pool, as(), asha, { verification: 'Customer wrote from the email on file', customerAsked: true })).rejects.toMatchObject({ code: 'already_requested' });

    const [req] = await listErasureRequests(pool, as('support'));
    expect(req).toMatchObject({ contact: 'Asha · +919876543210', origin: 'contact_request', status: 'received', requestedBy: owner.email, overdue: false });
    expect(req!.steps[0]).toMatchObject({ step: 'received', note: 'Customer wrote from the email on file' });
    // Support can ask but not approve; rejecting needs a reason.
    await expect(decideErasure(pool, as('support'), req!.id, { approve: true })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(decideErasure(pool, as(), req!.id, { approve: false })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('erases on approval, keeping evidence and totals and blocking re-marketing', async () => {
    const [req] = await listErasureRequests(pool, as());
    expect(await decideErasure(pool, as('admin'), req!.id, { approve: true })).toBe('completed');
    await expect(decideErasure(pool, as(), req!.id, { approve: true })).rejects.toMatchObject({ code: 'locked' });

    const [done] = await listErasureRequests(pool, as());
    expect(done).toMatchObject({ status: 'completed', contact: 'Erased contact', processedBy: owner.email });
    expect(done!.steps.map((s) => s.step)).toEqual(['received', 'approved', 'completed']);
    expect(done!.steps[2]!.counts).toMatchObject({ identities: 2, messages: 2, replies: 1, orders: 1, checkouts: 1, messagesCancelled: 1, suppressed: 3 });

    const [c] = await q(`select first_name, last_name, phone_e164, email, tags, attributes, pseudonymised_at, deleted_at from contacts where id = $1`, [asha]);
    expect(c).toMatchObject({ first_name: null, last_name: null, phone_e164: null, email: null, tags: [], attributes: {} });
    expect(c!.pseudonymised_at).not.toBeNull();
    expect(await getContact(pool, as(), asha)).toBeNull();
    expect((await listContacts(pool, as(), {})).contacts).toHaveLength(0);
    expect(await q(`select 1 from contact_identities where contact_id = $1`, [asha])).toHaveLength(0);
    expect(await q(`select status::text, to_address, rendered from messages where contact_id = $1 order by status::text desc`, [asha])).toEqual([
      { status: 'sent', to_address: null, rendered: null },
      { status: 'cancelled', to_address: null, rendered: null },
    ]);
    expect(await q(`select body, from_address from inbound_messages where contact_id = $1`, [asha])).toEqual([{ body: null, from_address: null }]);
    expect(await q(`select email, phone_e164, raw, status_url, total::text from orders where contact_id = $1`, [asha])).toEqual([
      { email: null, phone_e164: null, raw: null, status_url: null, total: '1299.00' },
    ]);
    expect(await q(`select email, phone_e164, recovery_url from checkouts where contact_id = $1`, [asha])).toEqual([{ email: null, phone_e164: null, recovery_url: null }]);
    // Consent evidence stays (append-only); the merchant's systems hear about it.
    expect((await q(`select 1 from consent_events where contact_id = $1`, [asha])).length).toBeGreaterThan(0);
    expect(await q(`select event_type from domain_events where contact_id = $1 and event_type = 'contact.erased'`, [asha])).toHaveLength(1);
    expect(await q(`select channel::text, address, reason from suppression_list where workspace_id = $1 order by channel::text`, [ws.workspaceId])).toEqual([
      { channel: 'email', address: null, reason: 'erasure' },
      { channel: 'sms', address: null, reason: 'erasure' },
      { channel: 'whatsapp', address: null, reason: 'erasure' },
    ]);
    // The audit trail has the request's life, without the person.
    const audit = await q<{ after: unknown }>(`select after from audit_logs where workspace_id = $1 and target_type = 'erasure_requests'`, [ws.workspaceId]);
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toMatch(/9876543210|asha@example|Asha/);

    // Coming back with a new order or import creates a fresh contact that cannot get offers,
    // even after a new consent: the suppression list wins until someone removes it.
    const again = (await upsertContact(pool, hasher, as(), { phone: '9876543210', source: 'manual' })).contactId;
    expect(again).not.toBe(asha);
    await changeConsentManually(pool, as(), again, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up again at the counter' });
    const send = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      checkSendable(db, hasher, ws.workspaceId, again, 'whatsapp', 'marketing'),
    );
    expect(send).toEqual({ allowed: false, reason: 'suppressed' });
  });

  it('rejects with a reason, and runs Shopify redact requests from the sweep', async () => {
    const bharat = (await upsertContact(pool, hasher, as(), { firstName: 'Bharat', phone: '9876543211', source: 'manual' })).contactId;
    const r = await requestErasure(pool, as(), bharat, { verification: 'Phoned in, could not confirm identity', customerAsked: true });
    expect(await decideErasure(pool, as(), r.id, { approve: false, reason: 'Could not verify the caller' })).toBe('rejected');
    const [rej] = (await listErasureRequests(pool, as())).filter((x) => x.id === r.id);
    expect(rej).toMatchObject({ status: 'rejected', rejectionReason: 'Could not verify the caller', contact: 'Bharat · +919876543211' });
    expect((await getContact(pool, as(), bharat))!.firstName).toBe('Bharat');

    // A Shopify customers/redact request arrives approved; the worker runs it.
    await pool.query(
      `insert into erasure_requests (workspace_id, contact_id, subject_hmac, origin, status, due_at)
       values ($1, $2, '\\x00', 'shopify_customers_redact', 'received', now() + interval '30 days')`,
      [ws.workspaceId, bharat],
    );
    expect(await workspacesWithPendingErasures(pool)).toContain(ws.workspaceId);
    expect(await runPendingErasures(pool, ws.workspaceId)).toBe(1);
    expect(await getContact(pool, as(), bharat)).toBeNull();
    expect(await runPendingErasures(pool, ws.workspaceId)).toBe(0);
    expect(await workspacesWithPendingErasures(pool)).not.toContain(ws.workspaceId);
  });
});
