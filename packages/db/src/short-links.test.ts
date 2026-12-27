import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addSandboxWhatsApp,
  createEntryPoint,
  createPool,
  createShortLink,
  createWorkspace,
  deleteShortLink,
  followCustomLink,
  getPosterKit,
  getPosterLogo,
  listShortLinks,
  savePosterKit,
  setPosterLogo,
  setShortLinkPaused,
  shortLinkStats,
  updateEntryPoint,
  updateShortLink,
  withWorkspace,
  ShortLinkError,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
// The smallest valid PNG header is enough: the database layer only checks the signature.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

describe.skipIf(!url)('custom short links and poster settings against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sl-owner-${run}@example.test` };
  const other = { id: randomUUID(), email: `sl-other-${run}@example.test` };
  let ws: Membership;
  let ws2: Membership;
  let accountId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const as2 = () => ({ workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' as const });
  const opts = { linkHost: 'go.nudgely.app' };
  const slug = (s: string) => `${s}-${run}`;
  const phoneUa = false; // bot flag for a person

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, other.id, other.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Kesar Kitchen', slug: `sl-${run}` });
    ws2 = await createWorkspace(pool, other.id, { name: 'Other Brand', slug: `sl2-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates links with custom or random endings, stores only the checked destination, and audits', async () => {
    const l = await createShortLink(
      pool,
      as('marketer'),
      { name: 'Diwali poster', kind: 'url', url: 'https://kesar.example/diwali', slug: slug('Diwali'), utm: { source: 'poster', medium: 'print' } },
      opts,
    );
    expect(l).toMatchObject({
      slug: slug('diwali'),
      customSlug: true,
      destination: 'https://kesar.example/diwali?utm_source=poster&utm_medium=print',
      clicks: 0,
    });
    const auto = await createShortLink(pool, as(), { name: 'Bio', kind: 'whatsapp', channelAccountId: accountId, waText: 'Hi there' }, opts);
    expect(auto.slug).toMatch(/^[a-z2-9]{7}$/);
    expect(auto.destination).toMatch(/^https:\/\/wa\.me\/\d+\?text=Hi%20there$/);
    const logs = await pool.query(
      `select action from audit_logs where workspace_id = $1 and target_type = 'custom_links' order by occurred_at`,
      [ws.workspaceId],
    );
    expect(logs.rows.map((r) => r.action)).toEqual(['short_link.created', 'short_link.created']);
  });

  it('refuses bad input, taken endings (also across brands) and read-only roles', async () => {
    const base = { name: 'X', kind: 'url', url: 'https://kesar.example/' };
    await expect(createShortLink(pool, as(), { ...base, slug: 'pay' }, opts)).rejects.toBeInstanceOf(ShortLinkError);
    await expect(createShortLink(pool, as(), { ...base, url: 'http://kesar.example/' }, opts)).rejects.toMatchObject({ code: 'invalid' });
    await expect(createShortLink(pool, as(), { ...base, url: 'https://go.nudgely.app/x' }, opts)).rejects.toMatchObject({ code: 'invalid' });
    await expect(createShortLink(pool, as(), { ...base, url: 'https://wa.me/14155550000' }, opts)).rejects.toMatchObject({ code: 'invalid' });
    await expect(createShortLink(pool, as(), { ...base, slug: slug('diwali') }, opts)).rejects.toMatchObject({ code: 'conflict' });
    // Another brand cannot take it either, though it cannot see the first brand's row.
    await expect(createShortLink(pool, as2(), { ...base, slug: slug('diwali') }, opts)).rejects.toMatchObject({ code: 'conflict' });
    await expect(createShortLink(pool, as('analyst'), base, opts)).rejects.toThrow(/lacks templates.write/);
    const page = await listShortLinks(pool, as('analyst'));
    expect(page.canEdit).toBe(false);
    expect(page.items).toHaveLength(2);
  });

  it('keeps every brand to its own links and clicks (RLS)', async () => {
    expect((await listShortLinks(pool, as2())).items).toHaveLength(0);
    const seen = await withWorkspace(pool, { workspaceId: ws2.workspaceId, userId: other.id, actorType: 'user' }, async (db) => ({
      links: (await db.query('select count(*)::int as n from custom_links')).rows[0].n,
      clicks: (await db.query('select count(*)::int as n from custom_link_clicks')).rows[0].n,
    }));
    expect(seen).toEqual({ links: 0, clicks: 0 });
    // Writing a row for another brand is refused by the policy.
    await expect(
      withWorkspace(pool, { workspaceId: ws2.workspaceId, userId: other.id, actorType: 'user' }, (db) =>
        db.query(
          `insert into custom_links (workspace_id, slug, name, kind, target_url, destination_url)
           values ($1, $2, 'x', 'url', 'https://a.example', 'https://a.example')`,
          [ws.workspaceId, slug('sneaky')],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    // Clicks are written only by the redirect function.
    await expect(
      withWorkspace(pool, { workspaceId: ws.workspaceId, userId: owner.id, actorType: 'user' }, async (db) => {
        const id = (await db.query<{ id: string }>('select id from custom_links limit 1')).rows[0]!.id;
        await db.query(`insert into custom_link_clicks (workspace_id, link_id, bot_suspected) values ($1, $2, false)`, [ws.workspaceId, id]);
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it('follows links through the ingress role, counting people (not bots) by day, visitor and source', async () => {
    const s = slug('diwali');
    const dest = 'https://kesar.example/diwali?utm_source=poster&utm_medium=print';
    expect(await followCustomLink(pool, s, null, phoneUa, 'a'.repeat(16))).toBe(dest);
    expect(await followCustomLink(pool, s, null, phoneUa, 'a'.repeat(16))).toBe(dest);
    expect(await followCustomLink(pool, s, 'poster', phoneUa, 'b'.repeat(16))).toBe(dest);
    expect(await followCustomLink(pool, s, 'poster', true, null)).toBe(dest);
    // Junk labels and visitor keys are dropped, not stored.
    expect(await followCustomLink(pool, s, '<x>', phoneUa, 'not-hex')).toBe(dest);
    expect(await followCustomLink(pool, 'nope-' + run, null, false, null)).toBeNull();
    expect(await followCustomLink(pool, '../etc', null, false, null)).toBeNull();

    const id = (await listShortLinks(pool, as())).items.find((l) => l.slug === s)!.id;
    const st = (await shortLinkStats(pool, as('analyst'), id, 7))!;
    expect(st).toMatchObject({ total: 4, unique: 3, bots: 1 });
    expect(st.byDay).toHaveLength(7);
    expect(st.byDay.at(-1)).toMatchObject({ clicks: 4, unique: 3 });
    expect(st.bySource).toEqual([
      { source: null, clicks: 3 },
      { source: 'poster', clicks: 1 },
    ]);
    expect((await listShortLinks(pool, as())).items.find((l) => l.id === id)!.clicks).toBe(4);
    expect(await shortLinkStats(pool, as2(), id)).toBeNull();
  });

  it('pauses, edits (ending fixed), expires and deletes, keeping deleted endings reserved', async () => {
    const page = await listShortLinks(pool, as());
    const l = page.items.find((x) => x.slug === slug('diwali'))!;
    await setShortLinkPaused(pool, as(), l.id, true);
    expect(await followCustomLink(pool, l.slug, null, false, null)).toBeNull();
    await setShortLinkPaused(pool, as(), l.id, false);
    const edited = await updateShortLink(pool, as(), l.id, { name: 'Diwali poster', kind: 'url', url: 'https://kesar.example/new' }, opts);
    expect(edited).toMatchObject({ slug: l.slug, destination: 'https://kesar.example/new' });
    expect(await followCustomLink(pool, l.slug, null, false, null)).toBe('https://kesar.example/new');
    await pool.query(`update custom_links set expires_at = now() - interval '1 minute' where id = $1`, [l.id]);
    expect(await followCustomLink(pool, l.slug, null, false, null)).toBeNull();
    await pool.query(`update custom_links set expires_at = null where id = $1`, [l.id]);

    await deleteShortLink(pool, as(), l.id);
    expect(await followCustomLink(pool, l.slug, null, false, null)).toBeNull();
    expect((await listShortLinks(pool, as())).items.some((x) => x.id === l.id)).toBe(false);
    await expect(
      createShortLink(pool, as2(), { name: 'Take', kind: 'url', url: 'https://other.example/', slug: l.slug }, opts),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(deleteShortLink(pool, as('analyst'), l.id)).rejects.toThrow();
    const actions = await pool.query(
      `select action from audit_logs where workspace_id = $1 and target_id = $2 order by occurred_at`,
      [ws.workspaceId, l.id],
    );
    expect(actions.rows.map((r) => r.action)).toEqual([
      'short_link.created', 'short_link.paused', 'short_link.resumed', 'short_link.updated', 'short_link.deleted',
    ]);
  });

  it('links to an opt-in link and follows its message when it changes', async () => {
    const ep = await createEntryPoint(pool, as(), {
      name: 'Counter', kind: 'qr', message: 'Hi! Please send me offers on WhatsApp', subscribes: true, channelAccountId: accountId,
    });
    const l = await createShortLink(pool, as(), { name: 'Counter poster', kind: 'optin', entryPointId: ep.id }, opts);
    expect(l.destination).toBe(ep.link);
    await updateEntryPoint(pool, as(), ep.id, {
      name: 'Counter', kind: 'qr', message: 'Hello! Send me offers and updates', subscribes: true,
    });
    const after = (await listShortLinks(pool, as())).items.find((x) => x.id === l.id)!;
    expect(after.destination).toContain(encodeURIComponent('Hello! Send me offers and updates'));
    expect(await followCustomLink(pool, l.slug, 'poster', false, null)).toBe(after.destination);
  });

  it('stores the poster look and logo per brand', async () => {
    expect(await getPosterKit(pool, as())).toMatchObject({ color: '#1f9d55', hasLogo: false, brand: 'Kesar Kitchen' });
    await savePosterKit(pool, as(), { color: '#7B2CBF', headline: 'Diwali offers', subtext: 'Scan me' });
    await setPosterLogo(pool, as(), { png: PNG, width: 64, height: 32 });
    expect(await getPosterKit(pool, as())).toMatchObject({ color: '#7b2cbf', headline: 'Diwali offers', hasLogo: true });
    expect((await getPosterLogo(pool, as()))!.width).toBe(64);
    expect(await getPosterLogo(pool, as2())).toBeNull();
    await expect(setPosterLogo(pool, as(), { png: new Uint8Array([0xff, 0xd8, 0xff, 0]), width: 1, height: 1 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(savePosterKit(pool, as(), { color: 'red', headline: 'x', subtext: '' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(savePosterKit(pool, as(), { color: '#000000', headline: 'दिवाली', subtext: '' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(savePosterKit(pool, as('analyst'), { color: '#000000', headline: 'x', subtext: '' })).rejects.toThrow();
    await setPosterLogo(pool, as(), null);
    expect((await getPosterKit(pool, as())).hasLogo).toBe(false);
  });
});
