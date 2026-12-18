import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  createPool,
  createWorkspace,
  getHomeSummary,
  getSetupProgress,
  isRawTableChange,
  summarise,
  publishNotice,
  requestErasure,
  saveNoticeDraft,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('home against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `hm-owner-${run}@example.test` };
  let ws: Membership;
  let account = '';
  let store = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sql = (q: string, p: unknown[] = []) => pool.query(q, [ws.workspaceId, ...p]);
  const done = async () => (await getSetupProgress(pool, as())).steps.filter((s) => s.done).map((s) => s.key);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Home Co', slug: `hm-${run}` });
  });
  afterAll(() => pool.end());

  it('tracks setup to armed (M1) and first delivery (M2)', async () => {
    const start = await getSetupProgress(pool, as());
    expect(start).toMatchObject({ armed: false, delivered: false });
    expect(start.steps.map((s) => s.key)).toEqual(['store', 'whatsapp', 'notice', 'journey', 'templates', 'delivered', 'team']);
    expect(await done()).toEqual([]);

    store = (await sql(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'active') returning id`, [`s-${run}`, `${run}.myshopify.com`])).rows[0].id;
    account = (await addSandboxWhatsApp(pool, as())).id;
    const draft = await saveNoticeDraft(pool, as(), { channel: 'whatsapp', purpose: 'marketing', text: 'Get offers from us on WhatsApp. Reply STOP any time.' });
    await publishNotice(pool, as(), draft.id);
    await sql(`insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Abandoned cart', 'active', 'checkout_abandoned')`);
    expect(await done()).toEqual(['store', 'whatsapp', 'notice', 'journey']);
    await sql(`insert into templates (workspace_id, channel_account_id, channel, name, language, category, status) values ($1, $2, 'whatsapp', $3, 'en', 'marketing', 'submitted')`, [account, `cart_${run}`]);
    const armed = await getSetupProgress(pool, as());
    expect(armed).toMatchObject({ armed: true, delivered: false });

    await sql(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, idempotency_key, status, sent_at, delivered_at)
       values ($1, 'whatsapp', $2, '+919876543210', 'marketing', $3, 'delivered', now(), now())`,
      [account, `${run}:m1`],
    );
    expect((await getSetupProgress(pool, as())).delivered).toBe(true);
    expect(await done()).not.toContain('team');
    await sql(`insert into invitations (workspace_id, email, role, token_hash, invited_by) values ($1, 'neha@example.test', 'marketer', $2, $3)`, [randomBytes(16).toString('hex'), owner.id]);
    expect(await done()).toContain('team');
  });

  it('sums today, recovery and what needs attention, by role', async () => {
    await sql(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, idempotency_key, status, sent_at)
       values ($1, 'whatsapp', $2, '+919876543211', 'marketing', $3, 'sent', now()),
              ($1, 'whatsapp', $2, '+919876543212', 'marketing', $4, 'sent', now() - interval '3 days')`,
      [account, `${run}:m2`, `${run}:m3`],
    );
    for (const [k, status] of [['k1', 'recovered'], ['k2', 'abandoned'], ['k3', 'abandoned'], ['k4', 'recovered']] as const)
      await sql(
        `insert into checkouts (workspace_id, store_id, external_id, status, abandoned_at) values ($1, $2, $3, $4, now() - interval ${k === 'k4' ? "'10 days'" : "'1 day'"})`,
        [store, `${run}-${k}`, status],
      );
    const o = await sql(
      `insert into orders (workspace_id, store_id, external_id, total, placed_at, cod_status) values ($1, $2, $3, 1499, now(), 'pending_confirmation') returning id`,
      [store, `${run}-o1`],
    );
    await sql(`insert into conversions (workspace_id, order_id, model, window_hours, revenue, currency, converted_at) values ($1, $2, 'last_click', 24, 1499, 'INR', now())`, [o.rows[0].id]);
    const c = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543299', source: 'manual' })).contactId;
    await requestErasure(pool, as('support'), c, { verification: 'Customer wrote from the email on file', customerAsked: true });

    const s = await getHomeSummary(pool, as());
    expect(Object.fromEntries(s.tiles.map((t) => [t.key, [t.value, t.detail]]))).toEqual({
      revenue: ['₹1,499', '1 order credited'],
      sent: ['2', '50% delivered so far'],
      recovery: ['33%', '1 of 3 abandoned checkouts'],
      journeys: ['1', 'Running for new triggers'],
    });
    expect(s.attention.map((a) => a.key)).toEqual(['erasures', 'cod']);

    // Support can ask for erasures but not approve them, so that item is not theirs.
    const sup = await getHomeSummary(pool, as('support'));
    expect(sup.tiles).toHaveLength(4);
    expect(sup.attention.map((a) => a.key)).toEqual(['cod']);
    // Developers do not work COD orders.
    expect((await getHomeSummary(pool, as('developer'))).attention).toEqual([]);
    // Overdue requests turn red.
    await sql(`update erasure_requests set due_at = now() - interval '1 hour' where workspace_id = $1`);
    expect((await getHomeSummary(pool, as())).attention[0]).toMatchObject({ key: 'erasures', severity: 'danger', detail: '1 past the due date.' });
  });
});

describe('isRawTableChange', () => {
  const entry = (action: string) => ({ action, summary: summarise(action, null, { role: 'admin' }) });
  it('skips trigger rows that have no wording', () => {
    expect(isRawTableChange(entry('channel_accounts.insert'))).toBe(true);
    expect(isRawTableChange(entry('stores.update'))).toBe(true);
  });
  it('keeps worded and named actions', () => {
    expect(isRawTableChange(entry('workspace_members.insert'))).toBe(false);
    expect(isRawTableChange(entry('channel.sandbox_added'))).toBe(false);
  });
});
