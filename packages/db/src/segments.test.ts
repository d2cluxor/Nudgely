import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  archiveSegment,
  changeConsentManually,
  createPool,
  createSegment,
  createWorkspace,
  getSegment,
  listAuditLogs,
  listSegments,
  previewSegment,
  refreshSegment,
  updateSegment,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('segments against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `s-owner-${run}@example.test` };
  const other = { id: randomUUID(), email: `s-other-${run}@example.test` };
  let ws: Membership;
  let ws2: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const ids: Record<string, string> = {};
  const waOptIn = { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' } as const;

  beforeAll(async () => {
    for (const u of [owner, other]) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Segments', slug: `seg-${run}` });
    ws2 = await createWorkspace(pool, other.id, { name: 'Other', slug: `seg2-${run}` });
    const add = async (key: string, input: Parameters<typeof upsertContact>[3]) => (ids[key] = (await upsertContact(pool, hasher, as(), input)).contactId);
    await add('asha', { firstName: 'Asha', phone: '9876543210', email: 'asha@example.com', tags: ['vip'], source: 'manual' });
    await add('bharat', { firstName: 'Bharat', phone: '9876543211', tags: ['vip'], source: 'import' });
    await add('chitra', { firstName: 'Chitra', email: 'chitra@example.com', source: 'import' });
    await add('dev', { firstName: 'Dev', phone: '9876543212', source: 'manual' });
    await upsertContact(pool, hasher, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' }, { firstName: 'Elsewhere', phone: '9876543210', tags: ['vip'], source: 'manual' });

    for (const k of ['asha', 'bharat', 'dev']) {
      await changeConsentManually(pool, as(), ids[k]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up at the store counter' });
    }
    await changeConsentManually(pool, as(), ids.dev!, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Asked to stop' });
    await changeConsentManually(pool, as(), ids.chitra!, { channel: 'email', purpose: 'marketing', action: 'grant', note: 'Website newsletter form' });
    // Bharat's number is suppressed (e.g. reported as invalid by the provider).
    await pool.query(`insert into suppression_list (workspace_id, channel, address_hmac, reason) values ($1, 'whatsapp', $2, 'invalid_number')`, [
      ws.workspaceId,
      await hasher.hash(ws.workspaceId, 'phone', '+919876543211'),
    ]);
    // Orders: Asha 3 orders (2 COD, one cancelled), last 10 days ago; Dev one prepaid order 400 days ago.
    const store = await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [
      ws.workspaceId, `shop-${run}`, `${run}.myshopify.com`,
    ]);
    const order = (contact: string, n: number, method: string, cod: string, daysAgo: number, total: number) =>
      pool.query(
        `insert into orders (workspace_id, store_id, external_id, contact_id, total, payment_method, cod_status, placed_at)
         values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8))`,
        [ws.workspaceId, store.rows[0]!.id, `${run}-${n}`, contact, total, method, cod, daysAgo],
      );
    await order(ids.asha!, 1, 'cod', 'confirmed', 40, 900);
    await order(ids.asha!, 2, 'cod', 'cancelled', 20, 1200);
    await order(ids.asha!, 3, 'prepaid', 'not_applicable', 10, 2500);
    await order(ids.dev!, 4, 'prepaid', 'not_applicable', 400, 700);
    await pool.query(`update contacts set total_orders = 3, total_spent = 4600, first_order_at = now() - interval '40 days', last_order_at = now() - interval '10 days' where id = $1`, [ids.asha]);
    await pool.query(`update contacts set total_orders = 1, total_spent = 700, first_order_at = now() - interval '400 days', last_order_at = now() - interval '400 days' where id = $1`, [ids.dev]);
  });
  afterAll(() => pool.end());

  const names = async (definition: unknown) =>
    (await previewSegment(pool, as(), definition)).sample.map((s) => s.name).sort();

  it('evaluates each kind of rule', async () => {
    const one = (rule: object) => names({ match: 'all', rules: [rule] });
    expect(await one(waOptIn)).toEqual(['Asha', 'Bharat']);
    expect(await one({ ...waOptIn, value: 'unknown' })).toEqual(['Chitra']);
    expect(await one({ ...waOptIn, op: 'is_not', value: 'granted' })).toEqual(['Chitra', 'Dev']);
    expect(await one({ field: 'tag', op: 'has', value: 'vip' })).toEqual(['Asha', 'Bharat']);
    expect(await one({ field: 'tag', op: 'not_has', value: 'vip' })).toEqual(['Chitra', 'Dev']);
    expect(await one({ field: 'source', op: 'is', value: 'import' })).toEqual(['Bharat', 'Chitra']);
    expect(await one({ field: 'has_email', op: 'is', value: false })).toEqual(['Bharat', 'Dev']);
    expect(await one({ field: 'total_orders', op: 'gte', value: 1 })).toEqual(['Asha', 'Dev']);
    expect(await one({ field: 'total_spent', op: 'gt', value: 1000 })).toEqual(['Asha']);
    expect(await one({ field: 'last_order_at', op: 'within_days', value: 30 })).toEqual(['Asha']);
    expect(await one({ field: 'last_order_at', op: 'more_than_days_ago', value: 365 })).toEqual(['Dev']);
    expect(await one({ field: 'last_order_at', op: 'never' })).toEqual(['Bharat', 'Chitra']);
    expect(await one({ field: 'cod_orders', op: 'gte', value: 2 })).toEqual(['Asha']);
    expect(await one({ field: 'cod_cancelled', op: 'gte', value: 1 })).toEqual(['Asha']);
    expect(await one({ field: 'prepaid_orders', op: 'eq', value: 0 })).toEqual(['Bharat', 'Chitra']);
    expect(await one({ field: 'created_at', op: 'within_days', value: 1 })).toEqual(['Asha', 'Bharat', 'Chitra', 'Dev']);
  });

  it('combines AND/OR groups and rejects bad input', async () => {
    const def = { match: 'any', rules: [{ field: 'tag', op: 'has', value: 'vip' }, { match: 'all', rules: [{ field: 'has_phone', op: 'is', value: false }, { field: 'source', op: 'is', value: 'import' }] }] };
    expect(await names(def)).toEqual(['Asha', 'Bharat', 'Chitra']);
    await expect(previewSegment(pool, as(), { match: 'all', rules: [{ field: 'tag', op: 'has', value: "x'); drop table contacts; --" }] })).resolves.toBeTruthy();
    await expect(previewSegment(pool, as(), { match: 'all', rules: [{ field: 'nope' }] })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('counts who can actually be messaged, with reasons', async () => {
    const { counts } = await previewSegment(pool, as(), { match: 'all', rules: [] });
    expect(counts).toEqual({
      total: 4,
      whatsapp: { sendable: 1, noAddress: 1, notOptedIn: 1, suppressed: 1 }, // Asha / Chitra / Dev / Bharat
      email: { sendable: 1, noAddress: 2, notOptedIn: 1, suppressed: 0 }, // Chitra / Bharat+Dev / Asha
    });
  });

  let vipId: string;
  it('stores dynamic membership, refreshes it, and snapshots static segments', async () => {
    const vip = await createSegment(pool, as(), { name: 'VIPs', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    vipId = vip.id;
    expect(vip.memberCount).toBe(2);
    const snap = await createSegment(pool, as(), { name: 'VIP snapshot', kind: 'static', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } });

    await upsertContact(pool, hasher, as(), { firstName: 'Farah', phone: '9876543299', tags: ['vip'], source: 'manual' });
    expect(await refreshSegment(pool, as(), vipId)).toBe(3);
    expect((await getSegment(pool, as(), snap.id))!.memberCount).toBe(2);
    await expect(refreshSegment(pool, as(), snap.id)).rejects.toMatchObject({ code: 'static_frozen' });
    await expect(updateSegment(pool, as(), snap.id, { name: 'VIP snapshot', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'new' }] } })).rejects.toMatchObject({ code: 'static_frozen' });

    const upd = await updateSegment(pool, as(), vipId, { name: 'VIPs with WhatsApp', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }, waOptIn] } });
    expect(upd.memberCount).toBe(2);
    const log = await pool.query(`select after from audit_logs where target_id = $1 and action = 'segment.updated'`, [vipId]);
    expect(log.rows[0].after).toMatchObject({ name: 'VIPs with WhatsApp', rules_changed: true, members: 2 });
    expect(JSON.stringify(log.rows[0].after)).not.toMatch(/vip"|\+91|@/); // rule values and PII stay out of the log
    const d = await getSegment(pool, as('analyst'), vipId);
    expect(d).toMatchObject({ name: 'VIPs with WhatsApp', kind: 'dynamic', memberCount: 2 });
    expect(d!.counts.whatsapp).toEqual({ sendable: 1, noAddress: 0, notOptedIn: 0, suppressed: 1 });
    expect(d!.members.map((m) => m.phone)).toEqual(['•••• 3211', '•••• 3210']); // masked for analysts

    await expect(createSegment(pool, as(), { name: 'VIP snapshot', kind: 'dynamic', definition: { match: 'all', rules: [waOptIn] } })).rejects.toMatchObject({ code: 'name_taken' });
    await expect(createSegment(pool, as(), { name: ' vip SNAPSHOT ', kind: 'dynamic', definition: { match: 'all', rules: [waOptIn] } })).rejects.toMatchObject({ code: 'name_taken' });
    await expect(createSegment(pool, as(), { name: 'Empty', kind: 'dynamic', definition: { match: 'all', rules: [] } })).rejects.toMatchObject({ code: 'invalid' });
    await expect(createSegment(pool, as('analyst'), { name: 'X', kind: 'dynamic', definition: { match: 'all', rules: [waOptIn] } })).rejects.toThrow(/lacks segments.write/);
  });

  it('blocks deleting a segment an active campaign uses, then archives', async () => {
    const acct = await pool.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, whatsapp_billing_mode) values ($1, 'whatsapp', 'meta_cloud', 'Test', 'merchant_direct_meta') returning id`,
      [ws.workspaceId],
    );
    await pool.query(`insert into campaigns (workspace_id, name, channel, channel_account_id, segment_id, status) values ($1, 'Diwali blast', 'whatsapp', $2, $3, 'scheduled')`, [
      ws.workspaceId, acct.rows[0]!.id, vipId,
    ]);
    await expect(archiveSegment(pool, as(), vipId)).rejects.toMatchObject({ code: 'in_use', message: expect.stringContaining('Diwali blast') });
    expect((await getSegment(pool, as(), vipId))!.usedBy).toEqual([expect.objectContaining({ name: 'Diwali blast', status: 'scheduled' })]);
    await pool.query(`update campaigns set status = 'completed' where segment_id = $1`, [vipId]);
    await archiveSegment(pool, as(), vipId);
    expect(await getSegment(pool, as(), vipId)).toBeNull();
    await expect(createSegment(pool, as(), { name: 'VIPs with WhatsApp', kind: 'dynamic', definition: { match: 'all', rules: [waOptIn] } })).resolves.toBeTruthy(); // name free again
    const audit = await listAuditLogs(pool, as());
    expect(audit.entries.some((e) => e.summary === 'Segment “VIPs with WhatsApp” deleted')).toBe(true);
  });

  it('never crosses workspaces', async () => {
    const otherActor = { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' as const };
    const p = await previewSegment(pool, otherActor, { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] });
    expect(p.sample.map((s) => s.name)).toEqual(['Elsewhere']);
    expect(await listSegments(pool, otherActor)).toEqual([]);
  });
});
