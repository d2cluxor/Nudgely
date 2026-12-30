import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { DEFAULT_REVIEW_SETTINGS, parseReviewPayload } from '@nudgely/core';
import { ProviderError, type ReviewsPublisher } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  connectJudgeMeToken,
  createPool,
  createWorkspace,
  getReviewSetup,
  listReviews,
  markReviewFollowedUp,
  processInboundMessage,
  resendReview,
  reviewsReport,
  runReviewWork,
  saveReviewSettings,
  upsertContact,
  workspacesWithReviewWork,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** Like the adapters' sandbox Judge.me (the db package cannot import adapters). */
class FakeJudgeMe implements ReviewsPublisher {
  readonly provider = 'judgeme_sandbox' as const;
  readonly sent: Array<Record<string, unknown>> = [];
  async verifyToken(input: { shopDomain: string; apiToken: string }) {
    if (/^bad/.test(input.apiToken)) throw new ProviderError('auth_expired', false, 'judgeme_401');
  }
  async createReview(input: { apiToken: string; payload: Record<string, unknown> }) {
    this.sent.push(input.payload);
    return { id: `sbx-review-${this.sent.length}` };
  }
}

describe.skipIf(!url)('reviews in WhatsApp (G8) against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const judgeme = new FakeJudgeMe();
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `rv-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let storeId = '';
  let productId = '';
  const people: Record<string, { phone: string; contactId: string }> = {};
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const inbound = (who: string, m: { type?: string; text?: string; payload?: string; media?: { kind: string; id: string; mime?: string } }) =>
    processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: people[who]!.phone,
      type: m.type ?? 'text', text: m.text ?? null, payload: m.payload ?? null, receivedAt: new Date(), media: m.media ?? null,
    });
  const queuedFor = async (who: string) =>
    (
      await pool.query<{ text: string | null; interactive: { kind: string; sections?: Array<{ rows: Array<{ id: string; title: string }> }> } | null; key: string }>(
        `select rendered->>'text' as text, rendered->'interactive' as interactive, idempotency_key as key
           from messages where workspace_id = $1 and contact_id = $2 and status = 'queued' order by created_at`,
        [ws.workspaceId, people[who]!.contactId],
      )
    ).rows;
  const deliveredOrder = async (who: string, n: number, daysAgo: number) => {
    const o = await pool.query<{ id: string }>(
      `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, total, currency, placed_at)
       values ($1, $2, $3, $4, $5, 799, 'INR', now() - interval '12 days') returning id`,
      [ws.workspaceId, storeId, `o-${run}-${n}`, `#${1000 + n}`, people[who]!.contactId],
    );
    const id = o.rows[0]!.id;
    await pool.query(
      `insert into order_items (workspace_id, order_id, product_id, external_line_id, title, quantity, unit_price) values ($1, $2, $3, $4, 'Neem soap', 1, 799)`,
      [ws.workspaceId, id, productId, `line-${run}-${n}`],
    );
    await pool.query(
      `insert into fulfillments (workspace_id, order_id, external_id, status, shipment_status, delivered_at) values ($1, $2, $3, 'success', 'delivered', now() - make_interval(days => $4))`,
      [ws.workspaceId, id, `f-${run}-${n}`, daysAgo],
    );
    return id;
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Asha Organics', slug: `rv-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    storeId = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain, status) values ($1, 'shopify', $2, $3, 'active') returning id`, [
        ws.workspaceId, `s-${run}`, `rv-${run}.myshopify.com`,
      ])
    ).rows[0]!.id;
    productId = (
      await pool.query<{ id: string }>(`insert into products (workspace_id, store_id, external_id, title) values ($1, $2, '777001', 'Neem soap') returning id`, [ws.workspaceId, storeId])
    ).rows[0]!.id;
    for (const [i, who] of ['asha', 'ravi', 'meena'].entries()) {
      const phone = `+9196${String(Date.now() + i).slice(-8)}`;
      const contactId = (await upsertContact(pool, hasher, as(), { firstName: who, lastName: 'K', phone, email: who === 'meena' ? undefined : `${who}-${run}@example.test`, source: 'manual' })).contactId;
      people[who] = { phone, contactId };
    }
    // Open each chat (a message from them) so the star list can be sent as a session message.
    for (const who of Object.keys(people)) await inbound(who, { text: 'hello' });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('refuses bad settings and connects Judge.me with a per-brand token', async () => {
    expect((await saveReviewSettings(pool, as(), { ...DEFAULT_REVIEW_SETTINGS, enabled: true, delayDays: 99 })).problems.length).toBeGreaterThan(0);
    await expect(saveReviewSettings(pool, as('marketer'), { ...DEFAULT_REVIEW_SETTINGS })).rejects.toThrow();
    await expect(connectJudgeMeToken(pool, vault, judgeme, as(), { apiToken: 'bad-token-123456' })).rejects.toThrow();
    const st = await connectJudgeMeToken(pool, vault, judgeme, as(), { apiToken: 'jm-private-token-123456' });
    expect(st.connected).toBe(true);
    const r = await saveReviewSettings(pool, as(), { ...DEFAULT_REVIEW_SETTINGS, enabled: true, delayDays: 7, publishToJudgeme: true, rewardMode: 'static', rewardCode: 'THANKS10' });
    expect(r.problems).toEqual([]);
    // Orders delivered before the switch-on are not asked; move the switch-on back for the test.
    await pool.query(`update review_settings set enabled_at = now() - interval '30 days' where workspace_id = $1`, [ws.workspaceId]);
    expect((await getReviewSetup(pool, as())).settings.enabled).toBe(true);
  });

  it('asks N days after delivery with a 5-star list, once per order', async () => {
    const early = await deliveredOrder('asha', 0, 2); // too early
    await deliveredOrder('asha', 1, 10);
    await deliveredOrder('ravi', 2, 10);
    await deliveredOrder('meena', 3, 10);
    expect(await workspacesWithReviewWork(pool, 5000)).toContain(ws.workspaceId);
    const r = await runReviewWork(pool, vault, judgeme, ws.workspaceId, { linkBase: 'https://go.test' });
    expect(r.asked).toBe(3);
    const again = await runReviewWork(pool, vault, judgeme, ws.workspaceId, { linkBase: 'https://go.test' });
    expect(again.asked).toBe(0);
    expect((await pool.query(`select 1 from review_requests where order_id = $1`, [early])).rowCount).toBe(0);
    const m = (await queuedFor('asha')).find((x) => x.key.startsWith('auto:review:'))!;
    expect(m.interactive?.kind).toBe('list');
    const rows = m.interactive!.sections![0]!.rows;
    expect(rows).toHaveLength(5);
    expect(rows.every((x) => parseReviewPayload(x.id))).toBe(true);
  });

  it('a star tap, words and a photo become one verified review; dedupe by order line', async () => {
    const rows = (await queuedFor('asha')).find((x) => x.key.startsWith('auto:review:'))!.interactive!.sections![0]!.rows;
    const five = rows.find((x) => parseReviewPayload(x.id)!.rating === 5)!;
    expect((await inbound('asha', { type: 'interactive', payload: five.id, text: five.title })).menu).toBeNull();
    // A forged payload is ignored (wrong mac).
    const forged = five.id.replace(/\.[0-9a-f]{6}$/, '.000000');
    await inbound('asha', { type: 'interactive', payload: forged, text: '⭐' });
    await inbound('asha', { type: 'image', media: { kind: 'image', id: `media-${run}`, mime: 'image/jpeg' } });
    await inbound('asha', { text: 'Lovely soap, smells great' });
    const list = await listReviews(pool, as());
    const mine = list.filter((x) => x.contactId === people.asha!.contactId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ rating: 5, body: 'Lovely soap, smells great', verifiedBuyer: true, status: 'submitted', rewardCode: 'THANKS10' });
    expect(mine[0]!.photoFileIds).toHaveLength(1);
    // A second tap on the same list cannot create a second review for the line.
    await inbound('asha', { type: 'interactive', payload: rows[4]!.id, text: rows[4]!.title });
    expect((await listReviews(pool, as())).filter((x) => x.contactId === people.asha!.contactId)).toHaveLength(1);
    const thanks = (await queuedFor('asha')).find((x) => x.key.startsWith('auto:review-thanks:'))!;
    expect(thanks.text).toContain('THANKS10');
  });

  it('a 1-2 star review opens an inbox follow-up (and is still published)', async () => {
    const rows = (await queuedFor('ravi')).find((x) => x.key.startsWith('auto:review:'))!.interactive!.sections![0]!.rows;
    const one = rows.find((x) => parseReviewPayload(x.id)!.rating === 1)!;
    await inbound('ravi', { type: 'interactive', payload: one.id, text: one.title });
    await inbound('ravi', { text: 'Arrived broken' });
    const rv = (await listReviews(pool, as(), { followup: true })).find((x) => x.contactId === people.ravi!.contactId)!;
    expect(rv).toMatchObject({ rating: 1, followupStatus: 'open', pushStatus: 'pending' });
    const note = await pool.query<{ body: string }>(`select body from conversation_notes where contact_id = $1`, [people.ravi!.contactId]);
    expect(note.rows[0]!.body).toContain('1★');
    expect(note.rows[0]!.body).toContain('Arrived broken');
    await markReviewFollowedUp(pool, as(), rv.id);
    await expect(markReviewFollowedUp(pool, as(), rv.id)).rejects.toThrow();
  });

  it('a typed rating counts; SKIP ends the details step', async () => {
    await inbound('meena', { text: '4' });
    await inbound('meena', { text: 'skip' });
    const rv = (await listReviews(pool, as())).find((x) => x.contactId === people.meena!.contactId)!;
    expect(rv).toMatchObject({ rating: 4, body: null, status: 'submitted' });
  });

  it('publishes every review to Judge.me (no rating filter), skipping only those it cannot take', async () => {
    await pool.query(`update reviews set push_after = now() - interval '1 minute' where workspace_id = $1`, [ws.workspaceId]);
    await pool.query(`update media_files set status = 'stored', bytes = '\\xffd8ff' where workspace_id = $1`, [ws.workspaceId]);
    const r = await runReviewWork(pool, vault, judgeme, ws.workspaceId, { linkBase: 'https://go.test', photoSecret: 'k'.repeat(32) });
    expect(r.pushed).toBe(2); // the 5★ and the 1★
    expect(r.pushSkipped).toBe(1); // meena has no email (Judge.me requires one)
    const ratings = judgeme.sent.map((x) => x.rating).sort();
    expect(ratings).toEqual([1, 5]);
    const five = judgeme.sent.find((x) => x.rating === 5)!;
    expect(five).toMatchObject({ shop_domain: `rv-${run}.myshopify.com`, platform: 'shopify', id: 777001, body: 'Lovely soap, smells great' });
    expect((five.picture_urls as string[])[0]).toMatch(/^https:\/\/go\.test\/m\/[0-9a-f-]{36}\.\d+\.[0-9a-f]{32}$/);
    // Nothing is sent twice.
    const again = await runReviewWork(pool, vault, judgeme, ws.workspaceId, { linkBase: 'https://go.test' });
    expect(again.pushed).toBe(0);
    expect(judgeme.sent).toHaveLength(2);
    const skipped = (await listReviews(pool, as())).find((x) => x.contactId === people.meena!.contactId)!;
    expect(skipped.pushStatus).toBe('skipped');
    await expect(resendReview(pool, as(), skipped.id)).rejects.toThrow();
  });

  it('reports ratings, photos and follow-ups', async () => {
    const rep = await reviewsReport(pool, as());
    expect(rep).toMatchObject({ requested: 3, answered: 3, withPhotos: 1, pushed: 2, lowOpen: 0 });
    expect(rep.distribution[5]).toBe(1);
    expect(rep.distribution[1]).toBe(1);
    expect(rep.average).toBeCloseTo(10 / 3, 1);
  });
});
