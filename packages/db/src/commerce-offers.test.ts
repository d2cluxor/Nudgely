import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { sampleOrderPayload, type BulkJobStatus, type DiscountCodeProvider } from '@nudgely/core';
import { libraryDraft } from '@nudgely/core/template-library';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  assignDiscountCode,
  changeConsentManually,
  commerceValues,
  connectTestStore,
  createDiscountPool,
  createPool,
  createTemplate,
  createWorkspace,
  dispatchDomainEvents,
  getDiscountPool,
  installPlaybook,
  learnReplenishmentIntervals,
  listReplenishmentProducts,
  playbookSetup,
  previewRecommendations,
  processShopifyEvents,
  rebuildProductPairs,
  runReorderSweep,
  saveReplenishmentSettings,
  saveTemplate,
  setDiscountPoolStatus,
  setJourneyStatus,
  setProductInterval,
  submitTemplate,
  syncDiscountPools,
  upsertContact,
  withWorkspace,
  workspacesWithDuePools,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** Codes made locally, like the adapters' SandboxDiscountProvider (db does not depend on adapters). */
class FakeDiscounts implements DiscountCodeProvider {
  readonly sandbox = true;
  readonly calls: Array<{ op: string; n?: number }> = [];
  readonly #jobs = new Map<string, string[]>();
  #seq = 0;
  /** Refuse the first code of each batch (like a code already used elsewhere in the shop). */
  refuseFirst = false;
  constructor(readonly refuse: Set<string> = new Set()) {}
  async createDiscount() {
    this.calls.push({ op: 'create' });
    return { discountId: `gid://shopify/DiscountCodeNode/t-${++this.#seq}` };
  }
  async addCodes(_id: string, codes: string[]) {
    this.calls.push({ op: 'add', n: codes.length });
    if (this.refuseFirst && codes[0]) this.refuse.add(codes[0]);
    const id = `job-${++this.#seq}`;
    this.#jobs.set(id, codes);
    return { jobId: id };
  }
  async jobStatus(jobId: string): Promise<BulkJobStatus> {
    const codes = this.#jobs.get(jobId) ?? [];
    const failedCodes = codes.filter((c) => this.refuse.has(c));
    return { done: true, imported: codes.length - failedCodes.length, failed: failedCodes.length, failedCodes };
  }
  async deactivate() {
    this.calls.push({ op: 'deactivate' });
  }
}

const DAY = 86_400_000;
const P = { oil: 8_100_000_001, comb: 8_100_000_002, serum: 8_100_000_003, mask: 8_100_000_004 };
const V = (p: number) => p * 10 + 1;

describe.skipIf(!url)('G2 code pools, G3 reorder reminders, G4 recommendations against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `co-owner-${run}@example.test` };
  let ws: Membership;
  let poolId = '';
  const contacts: Record<string, string> = {};
  const phones: Record<string, string> = {};
  const provider = new FakeDiscounts();
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'marketing' };
    },
    session: async (_p, req) => ({ ok: true, providerMessageId: `test.${req.messageId}` }),
  };
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sysCtx = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  const ingest = (topic: string, payload: Record<string, unknown>) =>
    withWorkspace(pool, { workspaceId: ws.workspaceId, userId: owner.id, actorType: 'user' }, (db) =>
      db.query(`select app.ingest_test_store_event($1, $2)`, [topic, payload]),
    );
  const product = (id: number, title: string, type: string, stock: number, price = '499.00') =>
    ingest('products/update', {
      id,
      title,
      handle: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      status: 'active',
      product_type: type,
      tags: '',
      image: { src: `https://cdn.example.test/${id}.jpg` },
      variants: [{ id: V(id), sku: `SKU-${id}`, title: 'Default Title', price, inventory_quantity: stock }],
      updated_at: new Date().toISOString(),
    });
  let orderSeq = Number(String(Date.now()).slice(-7)) * 100;
  const order = async (
    who: string,
    items: Array<{ p: number; qty?: number }>,
    daysAgo: number,
    extra: Record<string, unknown> = {},
  ) => {
    const id = ++orderSeq;
    const base = sampleOrderPayload({ id, phone: phones[who]!, total: 499 * items.length, createdAt: new Date(Date.now() - daysAgo * DAY) });
    await ingest('orders/create', {
      ...base,
      line_items: items.map((it, i) => ({
        id: id * 10 + i,
        product_id: it.p,
        variant_id: V(it.p),
        title: `Product ${it.p}`,
        sku: null,
        quantity: it.qty ?? 1,
        price: '499.00',
        total_discount: '0.00',
      })),
      ...extra,
    });
    return id;
  };
  const sync = () => processShopifyEvents(pool, hasher, ws.workspaceId);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Glow Oils', slug: `co-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    await connectTestStore(pool, as());
    let n = 0;
    for (const name of ['Asha', 'Bina', 'Chitra', 'Devi', 'Esha', 'Farah']) {
      phones[name] = `98765${String(43210 + n++)}`;
      contacts[name] = (await upsertContact(pool, hasher, as(), { firstName: name, phone: phones[name]!, source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), contacts[name]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    await product(P.oil, 'Rosemary Hair Oil', 'Hair Oil', 50);
    await product(P.comb, 'Neem Comb', 'Accessories', 50);
    await product(P.serum, 'Hair Serum', 'Hair Oil', 0); // out of stock
    await product(P.mask, 'Hair Mask', 'Hair Oil', 20);
    await sync();
    const draft = libraryDraft('product_reorder', 'https://go.nudgely.test')!;
    const { id } = await createTemplate(pool, as(), { name: 'product_reorder', category: draft.category, language: 'en' });
    await saveTemplate(pool, as(), id, draft);
    await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates a pool and fills it through the (sandbox) provider', async () => {
    await expect(createDiscountPool(pool, as(), { name: 'x', prefix: 'TOOLONGX', value: 10 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(createDiscountPool(pool, as('support'), { name: 'x', prefix: 'GLOW', value: 10 })).rejects.toThrow();
    poolId = (await createDiscountPool(pool, as(), { name: 'Glow 15', prefix: 'glow', valueType: 'percentage', value: 15, targetSize: 100 })).id;
    expect(await workspacesWithDuePools(pool)).toContain(ws.workspaceId);
    const s = await syncDiscountPools(pool, ws.workspaceId, async ({ sandbox }) => (sandbox ? provider : null));
    expect(s).toMatchObject({ created: 1, errors: 0 });
    const p = await getDiscountPool(pool, as(), poolId);
    expect(p.status).toBe('active');
    expect(p.sandbox).toBe(true);
    expect(p.codes.free).toBe(100);
    expect(provider.calls.filter((c) => c.op === 'add').every((c) => (c.n ?? 0) <= 100)).toBe(true);
    const codes = await q<{ code: string }>(`select code from discount_codes where workspace_id = $1 and pool_id = $2`, [poolId]);
    expect(codes.every((c) => /^GLOW-[A-Z0-9]{8}$/.test(c.code) && c.code.length <= 15)).toBe(true);
    const audit = await q(`select 1 from audit_logs where workspace_id = $1 and action = 'discount_pool.created'`);
    expect(audit).toHaveLength(1);
  });

  it('gives a contact one code, the same one every time, even for two sends at once', async () => {
    const assign = (contact: string) =>
      withWorkspace(pool, sysCtx(), (db) => assignDiscountCode(db, poolId, contacts[contact]!, { type: 'campaign' }));
    const [a1, a2] = await Promise.all([assign('Asha'), assign('Asha')]);
    expect(a1.ok && a2.ok).toBe(true);
    if (!a1.ok || !a2.ok) return;
    expect(a1.code).toBe(a2.code);
    expect([a1.fresh, a2.fresh].sort()).toEqual([false, true]);
    const again = await assign('Asha');
    expect(again).toMatchObject({ ok: true, code: a1.code, fresh: false });
    const [b, c] = await Promise.all([assign('Bina'), assign('Chitra')]);
    expect(b.ok && c.ok).toBe(true);
    if (b.ok && c.ok) expect(new Set([a1.code, b.code, c.code]).size).toBe(3);
    const mine = await q<{ n: number }>(`select count(*)::int as n from discount_codes where workspace_id = $1 and contact_id = $2`, [contacts.Asha]);
    expect(mine[0]!.n).toBe(1);

    await setDiscountPoolStatus(pool, as(), poolId, 'paused');
    expect(await assign('Devi')).toEqual({ ok: false, reason: 'pool_not_active' });
    expect(await assign('Asha')).toMatchObject({ ok: true, code: a1.code }); // already theirs
    await setDiscountPoolStatus(pool, as(), poolId, 'active');
  });

  it('tops the pool up when it runs low, skipping codes Shopify refuses', async () => {
    // Use up most free codes.
    await pool.query(
      `update discount_codes set status = 'failed' where id in (
         select id from discount_codes where pool_id = $1 and contact_id is null and status = 'available' order by id limit 90)`,
      [poolId],
    );
    const before = (await getDiscountPool(pool, as(), poolId)).codes.free;
    expect(before).toBeLessThan(20);
    await withWorkspace(pool, sysCtx(), (db) => assignDiscountCode(db, poolId, contacts.Devi!, { type: 'journey' }));
    const due = await q<{ due: boolean }>(`select next_sync_at <= now() as due from discount_pools where workspace_id = $1 and id = $2`, [poolId]);
    expect(due[0]!.due).toBe(true);
    provider.refuseFirst = true;
    const s = await syncDiscountPools(pool, ws.workspaceId, async () => provider);
    provider.refuseFirst = false;
    expect(s.codesQueued).toBeGreaterThan(80);
    expect(s.codesFailed).toBe(1);
    const p = await getDiscountPool(pool, as(), poolId);
    expect(p.codes.free).toBe(99);
    expect(p.codes.pending).toBe(0);
    // Above the top-up level: the next pass adds nothing.
    await pool.query(`update discount_pools set next_sync_at = now() where id = $1`, [poolId]);
    expect((await syncDiscountPools(pool, ws.workspaceId, async () => provider)).codesQueued).toBe(0);
  });

  it('marks a code redeemed from the order webhook and reports revenue', async () => {
    const code = (await q<{ code: string }>(`select code from discount_codes where workspace_id = $1 and contact_id = $2`, [contacts.Asha]))[0]!.code;
    await order('Asha', [{ p: P.comb }], 0, { discount_codes: [{ code: code.toLowerCase(), amount: '75.00', type: 'percentage' }, { code: 'SOMEONE-ELSE', amount: '1.00' }], total_price: '424.00' });
    await sync();
    const p = await getDiscountPool(pool, as(), poolId);
    expect(p.codes.redeemed).toBe(1);
    expect(p.revenue).toBe(424);
    expect(p.bySource[0]).toMatchObject({ sourceType: 'campaign', issued: 3, redeemed: 1 });
    expect(p.recent.find((r) => r.code === code)?.redeemedAt).toBeTruthy();
  });

  it('learns reorder intervals and schedules, raises and skips reminders', async () => {
    // Esha buys the oil every ~30 days (3 orders); Farah twice 30 days apart: 3 gaps ≥ min 2.
    await saveReplenishmentSettings(pool, as(), { enabled: true, defaultIntervalDays: null, typeIntervals: 'Accessories: 300', leadDays: 5, minPairs: 2, discountPoolId: poolId });
    await order('Esha', [{ p: P.oil }], 90);
    await order('Esha', [{ p: P.oil }], 60);
    await order('Farah', [{ p: P.oil }], 80);
    await order('Farah', [{ p: P.oil }], 50);
    await sync();
    const learned = await learnReplenishmentIntervals(pool, ws.workspaceId);
    expect(learned.products).toBeGreaterThanOrEqual(1);
    const list = await listReplenishmentProducts(pool, as());
    const oil = list.find((x) => x.title === 'Rosemary Hair Oil')!;
    expect(oil.learnedDays).toBe(30);
    expect(oil.effective).toEqual({ days: 30, source: 'learned' });
    expect(list.find((x) => x.title === 'Neem Comb')?.effective).toEqual({ days: 300, source: 'type' });

    // The brand's own value wins.
    await setProductInterval(pool, as(), oil.productId, 28);
    // Bina: bought 25 days ago → runs out in 3 days → remind 2 days ago (due).
    // Chitra: bought 25 days ago and reordered 3 days ago → skipped.
    await order('Bina', [{ p: P.oil }], 25);
    await order('Chitra', [{ p: P.oil }], 25);
    await order('Chitra', [{ p: P.oil }], 3);
    await sync();
    const first = await runReorderSweep(pool, ws.workspaceId);
    expect(first.raised).toBeGreaterThanOrEqual(1);
    const rows = await q<{ contact_id: string; status: string; skip_reason: string | null; interval_source: string; interval_days: number }>(
      `select r.contact_id, r.status, r.skip_reason, r.interval_source, r.interval_days from replenishment_reminders r
        join orders o on o.id = r.order_id where r.workspace_id = $1 and o.placed_at < now() - interval '20 days' and o.placed_at > now() - interval '30 days'`,
    );
    const bina = rows.find((r) => r.contact_id === contacts.Bina)!;
    expect(bina).toMatchObject({ status: 'raised', interval_source: 'product', interval_days: 28 });
    expect(rows.find((r) => r.contact_id === contacts.Chitra)).toMatchObject({ status: 'skipped', skip_reason: 'reordered' });
    // Once per line: a second sweep raises nothing new for Bina.
    const second = await runReorderSweep(pool, ws.workspaceId);
    expect(second.raised).toBe(0);
    const ev = await q<{ payload: Record<string, unknown> }>(
      `select payload from domain_events where workspace_id = $1 and event_type = 'product.reorder_due' and contact_id = $2`,
      [contacts.Bina],
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ product_title: 'Rosemary Hair Oil', variant_external_id: String(V(P.oil)), quantity: 1 });
  });

  it('runs the "Time to reorder" playbook: a cart link with their code behind a short link', async () => {
    const setup = await playbookSetup(pool, as(), 'product_reorder');
    const templates = Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? '']));
    const journeyId = await installPlaybook(pool, as(), 'product_reorder', { templates });
    await setJourneyStatus(pool, as(), journeyId, 'active');
    // The reminder raised above has not been dispatched yet: the journey picks it up now.
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    const msg = sent.find((s) => s.templateName === 'product_reorder');
    expect(msg).toBeTruthy();
    const json = JSON.stringify(msg!.components);
    expect(json).toContain('Rosemary Hair Oil');
    const button = (msg!.components as Array<{ type: string; parameters?: Array<{ text?: string }> }>).find((c) => c.type === 'button');
    const linkCode = button?.parameters?.[0]?.text ?? '';
    expect(linkCode).toMatch(/^[A-Za-z0-9]{10}$/);
    const link = await q<{ destination_url: string }>(`select destination_url from short_links where workspace_id = $1 and code = $2`, [linkCode]);
    const code = (await q<{ code: string }>(`select code from discount_codes where workspace_id = $1 and contact_id = $2`, [contacts.Bina]))[0]!.code;
    expect(link[0]!.destination_url).toContain(`/cart/${V(P.oil)}:1?`);
    expect(link[0]!.destination_url).toContain(`discount=${code}`);
    expect(link[0]!.destination_url).toContain('utm_source=whatsapp');
  });

  it('builds bought-together pairs and recommends in-stock products they have not bought', async () => {
    // Oil + mask bought together 3 times; serum (out of stock) with oil 3 times.
    for (const who of ['Devi', 'Esha', 'Farah']) await order(who, [{ p: P.oil }, { p: P.mask }, { p: P.serum }], 10);
    await sync();
    const r = await rebuildProductPairs(pool, ws.workspaceId);
    expect(r.pairs).toBeGreaterThan(0);
    const ids = Object.fromEntries(
      (await q<{ external_id: string; id: string }>(`select external_id, id from products where workspace_id = $1`)).map((x) => [x.external_id, x.id]),
    );
    const pairs = await q<{ other: string; co: number }>(
      `select other_product_id as other, co_orders as co from product_pairs where workspace_id = $1 and product_id = $2`,
      [ids[String(P.oil)]],
    );
    expect(pairs.find((x) => x.other === ids[String(P.mask)])?.co).toBe(3);

    // Bina bought only the oil: the mask comes first (bought together); the serum is out of
    // stock; the oil itself is already bought.
    const preview = await previewRecommendations(pool, as(), contacts.Bina!, 'bought_together', 3);
    // Falls back to bestsellers when there are no more pairs (the comb).
    expect(preview.items.map((x) => [x.title, x.source])).toEqual([
      ['Hair Mask', 'bought_together'],
      ['Neem Comb', 'bestseller'],
    ]);
    const auto = await previewRecommendations(pool, as(), contacts.Bina!, 'auto', 3);
    const titles = auto.items.map((x) => x.title);
    expect(titles[0]).toBe('Hair Mask');
    expect(titles).not.toContain('Hair Serum');
    expect(titles).not.toContain('Rosemary Hair Oil');
    // Devi bought the mask: never recommended back to her.
    const devi = await previewRecommendations(pool, as(), contacts.Devi!, 'auto', 3);
    expect(devi.items.map((x) => x.title)).not.toContain('Hair Mask');

    // Values for a template / email: titles and tracked URLs.
    const values = await withWorkspace(pool, sysCtx(), (db) =>
      commerceValues(db, {
        workspaceId: ws.workspaceId,
        contactId: contacts.Bina!,
        message: { id: randomUUID() },
        needs: { discount: false, recs: 2, reorder: false },
        source: { type: 'campaign', id: randomUUID() },
        utm: { source: 'email', medium: 'nudgely_campaign', campaign: 'test', id: 'x' },
        channel: 'email',
      }),
    );
    expect(values.values.recs?.[0]?.title).toBe('Hair Mask');
    expect(values.values.recs?.[0]?.url).toMatch(/^https:\/\/.+\/products\/hair-mask/);
  });
});
