import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  changeConsentManually,
  createPool,
  createWorkspace,
  decideErasure,
  exportContactData,
  processInboundMessage,
  publishNotice,
  requestErasure,
  saveNoticeDraft,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('data access export against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `dx-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  let asha = '';
  let other = '';
  const NOTICE = 'Get offers and new launches from us on WhatsApp. Reply STOP any time.';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Export Co', slug: `dx-${run}` });
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', lastName: 'Rao', phone: '9876543210', email: 'asha@example.com', tags: ['vip'], source: 'manual' })).contactId;
    other = (await upsertContact(pool, hasher, as(), { firstName: 'Bharat', phone: '9876543211', source: 'manual' })).contactId;
    const draft = await saveNoticeDraft(pool, as(), { channel: 'whatsapp', purpose: 'marketing', text: NOTICE });
    await publishNotice(pool, as(), draft.id);
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type)
       values ($1, $2, 'whatsapp', 'marketing', 'grant', '1', 'import', 'system')`,
      [ws.workspaceId, asha],
    );
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Asked at the counter' });
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    await pool.query(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, sent_at, delivered_at, rendered)
       values ($1, 'whatsapp', $2, $3, '+919876543210', 'transactional', $4, 'delivered', now(), now(), '{"body.1": "Asha"}'),
              ($1, 'whatsapp', $2, $3, '+919876543210', 'marketing', $5, 'failed', null, null, null)`,
      [ws.workspaceId, accountId, asha, `${run}:m1`, `${run}:m2`],
    );
    await pool.query(`update messages set error_code = '131026' where idempotency_key = $1`, [`${run}:m2`]);
    await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `in.${randomUUID()}`, from: '+919876543210', type: 'text', text: 'Where is my order?', receivedAt: new Date(),
    });
    const store = (await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [ws.workspaceId, `s-${run}`, `${run}.myshopify.com`])).rows[0]!.id;
    await pool.query(
      `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, total, currency, placed_at, raw)
       values ($1, $2, $3, '#1001', $4, 1299, 'INR', now(), '{"note": "secret raw"}'), ($1, $2, $5, '#1002', $6, 50, 'INR', now(), null)`,
      [ws.workspaceId, store, `${run}-o1`, asha, `${run}-o2`, other],
    );
  });
  afterAll(() => pool.end());

  it('is for owners and admins only', async () => {
    for (const role of ['marketer', 'support', 'analyst', 'developer'] as const)
      await expect(exportContactData(pool, as(role), asha)).rejects.toMatchObject({ name: 'ForbiddenError' });
    expect(await exportContactData(pool, as('admin'), randomUUID())).toBeNull();
    expect(await exportContactData(pool, as('admin'), 'not-an-id')).toBeNull();
  });

  it('collects everything held about one contact, and audits it without the data', async () => {
    const d = (await exportContactData(pool, as('admin'), asha))!;
    expect(d.business).toBe('Export Co');
    expect(d.contact).toMatchObject({ firstName: 'Asha', lastName: 'Rao', phone: '+919876543210', email: 'asha@example.com', tags: ['vip'], addedFrom: 'manual' });
    expect(d.identities.map((i) => i.type).sort()).toEqual(['email', 'phone']);
    expect(d.consents).toEqual([expect.objectContaining({ channel: 'whatsapp', purpose: 'marketing', status: 'withdrawn' })]);
    // The history quotes the notice the customer was shown.
    expect(d.consentHistory.map((e) => [e.action, e.noticeVersion, e.noticeText])).toEqual([
      ['grant', '1', NOTICE],
      ['withdraw', 'manual', null],
    ]);
    expect(d.messages).toHaveLength(2);
    expect(d.messages.find((m) => m.status === 'failed')!.note).toBe('Failed: Not on WhatsApp');
    expect(JSON.stringify(d.messages)).not.toContain('body.1'); // no rendered contents
    expect(d.replies).toEqual([expect.objectContaining({ text: 'Where is my order?' })]);
    expect(d.orders).toEqual([expect.objectContaining({ orderNumber: '#1001', total: '1299.00', currency: 'INR' })]);
    expect(JSON.stringify(d)).not.toMatch(/Bharat|#1002|secret raw/);
    expect(d.sources).toEqual(['Added by the business’s team', 'The business’s Shopify store (customer and order records)', 'WhatsApp messages you sent']);
    expect(d.sharedWith.some((s) => s.startsWith('Meta'))).toBe(true);
    expect(d.counts).toMatchObject({ identities: 2, consentHistory: 2, messages: 2, replies: 1, orders: 1 });

    const audit = (await pool.query(`select actor_label, after from audit_logs where workspace_id = $1 and action = 'contact.data_exported'`, [ws.workspaceId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_label: owner.email, after: { counts: d.counts } });
    expect(JSON.stringify(audit)).not.toMatch(/9876543210|asha@example|Asha/);
  });

  it('has nothing to give once the contact is erased', async () => {
    await requestErasure(pool, as(), asha, { verification: 'Customer wrote from the email on file', customerAsked: true });
    const id = (await pool.query<{ id: string }>(`select id from erasure_requests where contact_id = $1`, [asha])).rows[0]!.id;
    await decideErasure(pool, as(), id, { approve: true });
    expect(await exportContactData(pool, as(), asha)).toBeNull();
  });
});
