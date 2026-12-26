import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  changeConsentManually,
  checkSendable,
  createPool,
  createWorkspace,
  exportContactConsent,
  getContact,
  listAuditLogs,
  listContacts,
  upsertContact,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('contacts and consent against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `c-owner-${run}@example.test` };
  const other = { id: randomUUID(), email: `c-other-${run}@example.test` };
  let ws: Membership;
  let ws2: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  beforeAll(async () => {
    for (const u of [owner, other]) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Contacts', slug: `contacts-${run}` });
    ws2 = await createWorkspace(pool, other.id, { name: 'Other', slug: `other-${run}` });
  });
  afterAll(() => pool.end());

  it('creates a contact with normalised identities', async () => {
    const r = await upsertContact(pool, hasher, as(), {
      firstName: 'Asha', phone: '98765 43210', email: ' Asha@Example.com ', tags: ['vip'], source: 'manual',
    });
    expect(r).toMatchObject({ created: true, phoneInvalid: false, conflicts: [] });
    const p = await getContact(pool, as(), r.contactId);
    expect(p).toMatchObject({ firstName: 'Asha', phone: '+919876543210', email: 'asha@example.com', tags: ['vip'] });
    expect(p!.identities.map((i) => i.type)).toEqual(['email', 'phone']);
  });

  it('matches by phone in any format, fills blanks, and does not duplicate', async () => {
    const r = await upsertContact(pool, hasher, as(), { phone: '+91-98765-43210', lastName: 'Rao', firstName: 'Ignored', tags: ['cod'], source: 'import' });
    expect(r.created).toBe(false);
    const p = await getContact(pool, as(), r.contactId);
    expect(p).toMatchObject({ firstName: 'Asha', lastName: 'Rao', source: 'manual' });
    expect(p!.tags.sort()).toEqual(['cod', 'vip']);
  });

  it('Shopify ID beats phone; a phone owned by another contact is reported, not stolen', async () => {
    const shop = await upsertContact(pool, hasher, as(), { shopifyCustomerId: '7001', email: `bharat-${run}@example.test`, source: 'shopify' });
    const r = await upsertContact(pool, hasher, as(), { shopifyCustomerId: '7001', phone: '9876543210', source: 'shopify' });
    expect(r.contactId).toBe(shop.contactId);
    expect(r.conflicts).toEqual([{ type: 'phone', contactId: expect.any(String) }]);
    expect(r.conflicts[0]!.contactId).not.toBe(shop.contactId);
  });

  it('flags invalid phones and needs at least one identity', async () => {
    const r = await upsertContact(pool, hasher, as(), { phone: '12345', email: `x-${run}@example.test`, source: 'manual' });
    expect(r.phoneInvalid).toBe(true);
    expect((await getContact(pool, as(), r.contactId))!.attributes).toMatchObject({ phone_invalid: '12345' });
    await expect(upsertContact(pool, hasher, as(), { phone: '12345', source: 'manual' })).rejects.toMatchObject({ code: 'no_identity' });
  });

  it('the same phone in another workspace is a different contact', async () => {
    const r = await upsertContact(pool, hasher, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' }, { phone: '9876543210', source: 'manual' });
    expect(r.created).toBe(true);
    const mine = await listContacts(pool, as(), { q: '9876543210' });
    expect(mine.contacts.map((c) => c.id)).not.toContain(r.contactId);
  });

  it('searches by phone, email and name; masks for analysts', async () => {
    expect((await listContacts(pool, as(), { q: '+91 98765 43210' })).contacts.map((c) => c.name)).toEqual(['Asha Rao']);
    expect((await listContacts(pool, as(), { q: 'ASHA@example.com' })).contacts).toHaveLength(1);
    expect((await listContacts(pool, as(), { q: 'sha r' })).contacts.map((c) => c.name)).toEqual(['Asha Rao']);
    expect((await listContacts(pool, as(), { q: '100%' })).contacts).toEqual([]);

    const analyst = await listContacts(pool, as('analyst'), { q: 'asha' });
    expect(analyst.contacts[0]).toMatchObject({ masked: true, phone: '•••• 3210', email: 'a•••@example.com' });
    await expect(upsertContact(pool, hasher, as('analyst'), { phone: '9000000001', source: 'manual' })).rejects.toThrow(/lacks contacts.import/);
  });

  it('records consent in the ledger; withdrawn wins; every change is audited', async () => {
    const asha = (await listContacts(pool, as(), { q: 'asha' })).contacts[0]!;
    expect(asha.whatsappMarketing).toBe('unknown');

    await expect(
      changeConsentManually(pool, as(), asha.id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'ok' }),
    ).rejects.toMatchObject({ code: 'evidence_required' });
    await changeConsentManually(pool, as(), asha.id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Ticked the WhatsApp box at the Diwali pop-up stall' });

    const send = (purpose: 'marketing' | 'transactional') =>
      withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) => checkSendable(db, hasher, ws.workspaceId, asha.id, 'whatsapp', purpose));
    expect(await send('marketing')).toEqual({ allowed: true });
    expect(await send('transactional')).toEqual({ allowed: false, reason: 'consent_unknown' });

    // Support may opt out, but not opt in.
    await expect(
      changeConsentManually(pool, as('support'), asha.id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Customer asked on the phone' }),
    ).rejects.toThrow(/lacks consents.opt_in/);
    await changeConsentManually(pool, as('support'), asha.id, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Asked us to stop on a call' });
    expect(await send('marketing')).toEqual({ allowed: false, reason: 'consent_withdrawn' });

    const p = (await getContact(pool, as(), asha.id))!;
    expect(p.consents.find((c) => c.channel === 'whatsapp' && c.purpose === 'marketing')?.state).toBe('withdrawn');
    expect(p.consents).toHaveLength(9);
    expect(p.history.map((h) => h.action)).toEqual(['withdraw', 'grant']);
    expect(p.history[1]).toMatchObject({ actor: owner.email, note: 'Ticked the WhatsApp box at the Diwali pop-up stall' });

    const audit = await listAuditLogs(pool, { ...as(), userId: owner.id });
    expect(audit.entries.filter((e) => e.action === 'consent.manual_change').map((e) => e.summary)).toEqual([
      'Consent withdrawn by hand: whatsapp marketing',
      'Consent granted by hand: whatsapp marketing',
    ]);

    await expect(
      changeConsentManually(pool, as(), asha.id, { channel: 'whatsapp', purpose: 'service', action: 'grant', note: 'xxxxxxxxxxxx' }),
    ).rejects.toMatchObject({ code: 'invalid_consent' });
  });

  it('suppression blocks sending even with consent', async () => {
    const r = await upsertContact(pool, hasher, as(), { email: `bounce-${run}@example.test`, source: 'manual' });
    await changeConsentManually(pool, as(), r.contactId, { channel: 'email', purpose: 'marketing', action: 'grant', note: 'Signed up on the website form' });
    const hmac = await hasher.hash(ws.workspaceId, 'email', `bounce-${run}@example.test`);
    const decision = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, async (db) => {
      await db.query(`insert into suppression_list (workspace_id, channel, address_hmac, reason) values ($1, 'email', $2, 'hard_bounce')`, [ws.workspaceId, hmac]);
      return checkSendable(db, hasher, ws.workspaceId, r.contactId, 'email', 'marketing');
    });
    expect(decision).toEqual({ allowed: false, reason: 'suppressed' });
  });

  it('exports a contact’s consent record; analysts cannot; another workspace sees nothing', async () => {
    const asha = (await listContacts(pool, as(), { q: 'asha' })).contacts[0]!;
    const exp = await exportContactConsent(pool, as(), asha.id);
    expect(exp?.history).toHaveLength(2);
    await expect(exportContactConsent(pool, as('analyst'), asha.id)).rejects.toThrow(/lacks contacts.read_pii/);
    expect(await getContact(pool, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' }, asha.id)).toBeNull();
  });
});
