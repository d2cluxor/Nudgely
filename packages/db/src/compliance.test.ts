import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  createPool,
  createWorkspace,
  getCompliance,
  liveNotices,
  publishNotice,
  runImport,
  saveNoticeDraft,
  setDeriveTransactional,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('compliance settings against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `cp-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const v1 = 'Get offers and new launches from Chai Co on WhatsApp. Reply STOP any time.';
  const v2 = 'Get offers, new launches and restock alerts from Chai Co on WhatsApp. Reply STOP any time.';
  const wa = { channel: 'whatsapp', purpose: 'marketing' };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `cp-${run}` });
  });
  afterAll(() => pool.end());

  it('drafts and publishes notices in fixed versions', async () => {
    const empty = await getCompliance(pool, as('analyst'));
    expect(empty.notices.map((n) => n.label)).toEqual(['WhatsApp offers', 'WhatsApp order updates', 'Email offers', 'Email order updates']);
    expect(empty.notices.every((n) => !n.live && !n.draft)).toBe(true);
    expect(empty).toMatchObject({ deriveTransactionalConsent: false, autoRepliesOn: true, keywords: { custom: 0 } });

    await expect(saveNoticeDraft(pool, as('marketer'), { ...wa, text: v1 })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(saveNoticeDraft(pool, as(), { ...wa, text: 'Too short' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveNoticeDraft(pool, as(), { ...wa, text: v1, url: 'http://chai.co/privacy' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveNoticeDraft(pool, as(), { channel: 'sms', purpose: 'marketing', text: v1 })).rejects.toMatchObject({ code: 'invalid' });

    // Saving twice edits the same draft.
    const d1 = await saveNoticeDraft(pool, as(), { ...wa, text: 'Offers on WhatsApp. Reply STOP to stop.' });
    const d1b = await saveNoticeDraft(pool, as('admin'), { ...wa, text: v1, url: 'https://chai.co/privacy' });
    expect([d1.version, d1b.version, d1b.id]).toEqual([1, 1, d1.id]);
    expect(await publishNotice(pool, as(), d1.id)).toEqual({ version: 1 });
    await expect(publishNotice(pool, as(), d1.id)).rejects.toMatchObject({ code: 'not_found' });

    // The published text is fixed, even for a direct update.
    await expect(
      pool.query(`update consent_notices set text = 'Something else entirely, quietly.' where id = $1`, [d1.id]),
    ).rejects.toThrow(/cannot be changed/);

    const d2 = await saveNoticeDraft(pool, as(), { ...wa, text: v2 });
    expect(d2.version).toBe(2);
    let c = await getCompliance(pool, as());
    let g = c.notices[0]!;
    expect(g.live).toMatchObject({ version: 1, text: v1, url: 'https://chai.co/privacy' });
    expect(g.draft).toMatchObject({ version: 2, text: v2 });

    await publishNotice(pool, as(), d2.id);
    c = await getCompliance(pool, as());
    g = c.notices[0]!;
    expect(g.live).toMatchObject({ version: 2, text: v2 });
    expect(g.draft).toBeNull();
    expect(g.past.map((p) => p.version)).toEqual([1]);
    expect(g.past[0]!.retiredAt).not.toBeNull();
    // A retired version stays retired.
    await expect(pool.query(`update consent_notices set retired_at = null where id = $1`, [d1.id])).rejects.toThrow(/cannot be changed/);
    expect(await liveNotices(pool, as())).toEqual({ 'whatsapp:marketing': { version: 2, text: v2 } });
  });

  it('records the notice version when an import quotes the live notice word for word', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const decl = { channel: 'whatsapp' as const, method: 'in_store' as const, collectedOn: today, attested: true };
    const csv = (name: string, phone: string) => `Name,Phone\n${name},${phone}`;
    await runImport(pool, hasher, as(), { fileName: 'a.csv', csvText: csv('Asha', '9876543210'), mapping: { full_name: 0, phone: 1 }, declarations: [{ ...decl, noticeText: `  ${v2}  ` }] });
    await runImport(pool, hasher, as(), { fileName: 'b.csv', csvText: csv('Bharat', '9876543211'), mapping: { full_name: 0, phone: 1 }, declarations: [{ ...decl, noticeText: 'Told them about offers at the store counter.' }] });
    const r = await pool.query<{ notice_version: string }>(
      `select e.notice_version from consent_events e join contacts c on c.id = e.contact_id where e.workspace_id = $1 order by c.first_name`,
      [ws.workspaceId],
    );
    expect(r.rows.map((x) => x.notice_version)).toEqual(['2', 'import']);
    expect((await getCompliance(pool, as())).notices[0]!.grantsRecorded).toBe(1);
  });

  it('turns on order-derived consent only with a live order-updates notice', async () => {
    await expect(setDeriveTransactional(pool, as(), true)).rejects.toMatchObject({ code: 'needs_notice' });
    const d = await saveNoticeDraft(pool, as(), { channel: 'whatsapp', purpose: 'transactional', text: 'We send order and delivery updates on WhatsApp to the number you order with.' });
    await publishNotice(pool, as(), d.id);
    await expect(setDeriveTransactional(pool, as('marketer'), true)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await setDeriveTransactional(pool, as(), true);
    expect((await getCompliance(pool, as())).deriveTransactionalConsent).toBe(true);
    await setDeriveTransactional(pool, as(), false);
    expect((await getCompliance(pool, as())).deriveTransactionalConsent).toBe(false);
  });
});
