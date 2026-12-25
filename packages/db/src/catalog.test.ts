import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { CatalogProduct } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CatalogError,
  IdentityHasher,
  addSandboxWhatsApp,
  catalogsDueForSync,
  contactTimeline,
  createPool,
  createWorkspace,
  listCatalogLinks,
  processInboundMessage,
  saveCatalogLink,
  searchChatProducts,
  sendProductMessage,
  storeCatalogProducts,
  unlinkCatalog,
  upsertContact,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const CATALOG = '100000000000001';

describe.skipIf(!url)('Catalog against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `cat-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let asha = '';
  const phone = `+9196${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const prod = (retailerId: string, name: string, price: string): CatalogProduct => ({
    retailerId, name, priceText: price, currency: 'INR', imageUrl: null, url: null, availability: 'in stock',
  });
  const PRODUCTS = [
    prod('masala-chai-250', 'Masala Chai (250 g)', '₹349.00'),
    prod('kashmiri-kahwa-100', 'Kashmiri Kahwa (100 g)', '₹449.00'),
    prod('darjeeling-first-flush', 'Darjeeling First Flush', '₹599.00'),
    prod('ginger-lemon-green', 'Ginger Lemon Green Tea', '₹299.00'),
    prod('chai-gift-box', 'Chai Gift Box', '₹1,199.00'),
  ];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Catalog Co', slug: `cat-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone, source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('links a catalog, copies its products and drops ones removed later', async () => {
    await expect(
      saveCatalogLink(pool, as(), accountId, { catalogId: 'abc', cartEnabled: true, catalogVisible: true }),
    ).rejects.toBeInstanceOf(CatalogError);
    await expect(
      saveCatalogLink(pool, as('support'), accountId, { catalogId: CATALOG, cartEnabled: true, catalogVisible: true }),
    ).rejects.toThrow();
    await saveCatalogLink(pool, as(), accountId, { catalogId: CATALOG, catalogName: 'Tea shop', cartEnabled: true, catalogVisible: false });
    expect((await catalogsDueForSync(pool, 1000)).some((c) => c.accountId === accountId)).toBe(true);

    const started = new Date();
    const page = { items: PRODUCTS };
    expect(await storeCatalogProducts(pool, ws.workspaceId, accountId, CATALOG, page.items, { complete: true, startedAt: started })).toBe(5);
    // A later full sync without one product removes it.
    await new Promise((r) => setTimeout(r, 5));
    const again = new Date();
    await storeCatalogProducts(pool, ws.workspaceId, accountId, CATALOG, page.items.slice(0, 4), { complete: true, startedAt: again });
    // A sync for a catalog that is no longer linked is ignored.
    expect(await storeCatalogProducts(pool, ws.workspaceId, accountId, '999', page.items, { complete: true, startedAt: again })).toBe(0);

    const [link] = (await listCatalogLinks(pool, as())).filter((l) => l.accountId === accountId);
    expect(link).toMatchObject({ catalogId: CATALOG, catalogName: 'Tea shop', cartEnabled: true, catalogVisible: false, products: 4, syncError: null });
    expect(link!.syncedAt).not.toBeNull();
    expect((await catalogsDueForSync(pool, 1000)).some((c) => c.accountId === accountId)).toBe(false);
  });

  it('searches products and sends a product list only inside the 24-hour window', async () => {
    const found = await searchChatProducts(pool, as('support'), asha, 'chai');
    expect(found.catalogId).toBeNull(); // no chat yet, so no number to send from
    await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'text', text: 'Show me teas', receivedAt: new Date(),
    });
    const r = await searchChatProducts(pool, as('support'), asha, 'CHAI');
    expect(r.catalogId).toBe(CATALOG);
    expect(r.products.map((p) => p.retailerId)).toEqual(['masala-chai-250']);
    expect((await searchChatProducts(pool, as('support'), asha, '%')).products).toEqual([]);

    await expect(sendProductMessage(pool, as('support'), asha, { retailerIds: ['nope'] })).rejects.toMatchObject({ code: 'invalid' });
    const { messageId } = await sendProductMessage(pool, as('support'), asha, {
      retailerIds: ['masala-chai-250', 'kashmiri-kahwa-100'],
      header: 'Winter picks',
      body: 'Our two best sellers',
    });
    const one = await sendProductMessage(pool, as('support'), asha, { retailerIds: ['masala-chai-250'] });
    const all = await sendProductMessage(pool, as('support'), asha, { retailerIds: [], catalog: true });
    const m = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ id: string; purpose: string; text: string; interactive: { kind: string; sections?: unknown } }>(
        `select id, purpose::text, rendered->>'text' as text, rendered->'interactive' as interactive from messages where id = any($1)`,
        [[messageId, one.messageId, all.messageId]],
      ),
    );
    const byId = new Map(m.rows.map((x) => [x.id, x]));
    expect(byId.get(messageId)).toMatchObject({
      purpose: 'service',
      text: '🛍️ Winter picks (2 products)\nOur two best sellers',
      interactive: { kind: 'product_list', sections: [{ title: 'Winter picks', retailerIds: ['masala-chai-250', 'kashmiri-kahwa-100'] }] },
    });
    expect(byId.get(one.messageId)!.text).toBe('🛍️ Masala Chai (250 g)');
    expect(byId.get(all.messageId)!.interactive.kind).toBe('catalog');
    await expect(sendProductMessage(pool, as('analyst'), asha, { retailerIds: ['masala-chai-250'] })).rejects.toThrow();
  });

  it('shows a cart the customer sends, with product names and the total', async () => {
    await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId,
      providerMessageId: `wamid.${randomUUID()}`,
      from: phone,
      type: 'order',
      text: '🛒 Cart: 3 items, ₹1,147.00',
      order: {
        catalogId: CATALOG,
        text: 'Gift wrap please',
        items: [
          { retailerId: 'masala-chai-250', quantity: 2, itemPrice: 349, currency: 'INR' },
          { retailerId: 'kashmiri-kahwa-100', quantity: 1, itemPrice: 449, currency: 'INR' },
        ],
      },
      receivedAt: new Date(),
    });
    const t = await contactTimeline(pool, as(), asha);
    const got = t.items.find((i) => i.kind === 'received' && i.cart);
    expect(got).toMatchObject({
      cart: {
        count: 3,
        note: 'Gift wrap please',
        items: [expect.objectContaining({ retailerId: 'masala-chai-250', quantity: 2 }), expect.objectContaining({ retailerId: 'kashmiri-kahwa-100' })],
      },
    });
    const cart = (got as { cart: { total: string; items: Array<{ name: string | null }> } }).cart;
    expect(cart.total).toContain('1,147');
    expect(cart.items[0]!.name).toContain('Masala Chai');
    const ev = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ total: number; count: number }>(
        `select (payload->'order'->>'total')::numeric as total, (payload->'order'->>'count')::int as count
           from domain_events where event_type = 'inbound.order' and contact_id = $1`,
        [asha],
      ),
    );
    expect(ev.rows.map((x) => [Number(x.total), x.count])).toEqual([[1147, 3]]);
  });

  it('unlinks the catalog and forgets its products', async () => {
    await unlinkCatalog(pool, as(), accountId);
    const [link] = (await listCatalogLinks(pool, as())).filter((l) => l.accountId === accountId);
    expect(link).toMatchObject({ catalogId: null, products: 0 });
    await expect(sendProductMessage(pool, as(), asha, { retailerIds: ['masala-chai-250'] })).rejects.toMatchObject({ code: 'no_catalog' });
  });
});
