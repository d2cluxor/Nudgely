import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EntryPointError,
  IdentityHasher,
  addSandboxWhatsApp,
  createEntryPoint,
  createPool,
  createWorkspace,
  getWidget,
  listEntryPoints,
  processInboundMessage,
  saveWidget,
  simulateSandboxReply,
  updateEntryPoint,
  upsertContact,
  widgetConfig,
  withRole,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('links, QR codes and the website button against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `grow-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const phone = () => `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Kesar Kitchen', slug: `grow-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates links with a code made from the name, and checks who may', async () => {
    const ig = await createEntryPoint(pool, as(), {
      name: 'Instagram bio', kind: 'link', message: 'Hi! Please send me offers on WhatsApp', subscribes: true, tag: 'instagram', channelAccountId: accountId,
    });
    expect(ig).toMatchObject({ code: 'INSBIO', subscribes: true, prefill: 'Hi! Please send me offers on WhatsApp (ref: INSBIO)' });
    await expect(
      createEntryPoint(pool, as(), { name: 'Again', code: 'insbio', kind: 'qr', message: 'Hi', subscribes: false, channelAccountId: accountId }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      createEntryPoint(pool, as(), { name: 'Box', kind: 'qr', message: 'Hello there', subscribes: true, channelAccountId: accountId }),
    ).rejects.toBeInstanceOf(EntryPointError);
    await expect(
      createEntryPoint(pool, as('analyst'), { name: 'X', kind: 'qr', message: 'Hello', subscribes: false, channelAccountId: accountId }),
    ).rejects.toThrow();
    await expect(
      createEntryPoint(pool, as(), { name: 'X', kind: 'qr', message: 'Hello', subscribes: false, channelAccountId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'no_number' });
    const page = await listEntryPoints(pool, as('analyst'));
    expect(page).toMatchObject({ canEdit: false, brand: 'Kesar Kitchen' });
    expect(page.items.map((i) => i.code)).toContain('INSBIO');
  });

  it('a new customer who sends the message becomes a subscribed, tagged contact with their words as proof', async () => {
    const from = phone();
    const r = await processInboundMessage(
      pool,
      ws.workspaceId,
      {
        channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from, profileName: 'Asha Rao',
        type: 'text', text: 'Hi! Please send me offers on WhatsApp (ref: insbio)', receivedAt: new Date(),
      },
      { hasher },
    );
    expect(r.entryPoint).toMatchObject({ code: 'INSBIO', created: true, optedIn: true });
    expect(r).toMatchObject({ consentChanged: true, confirmationQueued: true, aiQueued: false });
    const [c] = await q<{ first_name: string; last_name: string; tags: string[]; source: string }>(
      `select first_name, last_name, tags, source from contacts where id = $1`, [r.entryPoint!.contactId],
    );
    expect(c).toEqual({ first_name: 'Asha', last_name: 'Rao', tags: ['instagram'], source: 'whatsapp_entry_point' });
    const [ev] = await q<{ source: string; evidence: Record<string, unknown>; actor_type: string }>(
      `select source, evidence, actor_type::text from consent_events where contact_id = $1`, [r.entryPoint!.contactId],
    );
    expect(ev).toMatchObject({ source: 'optin_entry_point', actor_type: 'contact', evidence: { entry_point: 'INSBIO', text: expect.stringContaining('send me offers') } });
    const [ident] = await q<{ n: number }>(`select count(*)::int as n from contact_identities where contact_id = $1`, [r.entryPoint!.contactId]);
    expect(ident!.n).toBe(1);
    const stats = (await listEntryPoints(pool, as())).items.find((i) => i.code === 'INSBIO')!.stats;
    expect(stats).toEqual({ chats: 1, newContacts: 1, optIns: 1 });
  });

  it('does not subscribe someone whose edited message does not ask for offers, or who already opted out', async () => {
    const from = phone();
    const r = await processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from,
      type: 'text', text: 'Where is my order? (ref: INSBIO)', receivedAt: new Date(),
    }, { hasher });
    expect(r.entryPoint).toMatchObject({ created: true, optedIn: false });
    expect(r.consentChanged).toBe(false);

    // Known contact who said STOP earlier: an explicit new request re-subscribes them (their choice).
    const known = (await upsertContact(pool, hasher, as(), { phone: phone(), source: 'manual', tags: ['vip'] })).contactId;
    const [k] = await q<{ phone_e164: string }>(`select phone_e164 from contacts where id = $1`, [known]);
    const r2 = await simulateSandboxReply(pool, as(), { phone: k!.phone_e164, text: 'Please send me offers (ref: INSBIO)', button: false }, { hasher });
    expect(r2.entryPoint).toMatchObject({ contactId: known, created: false, optedIn: true });
    const [tags] = await q<{ tags: string[] }>(`select tags from contacts where id = $1`, [known]);
    expect(tags!.tags.sort()).toEqual(['instagram', 'vip']);
    // Sending it again changes nothing.
    const r3 = await simulateSandboxReply(pool, as(), { phone: k!.phone_e164, text: 'Please send me offers (ref: INSBIO)', button: false }, { hasher });
    expect(r3.entryPoint).toMatchObject({ optedIn: false });
  });

  it('ignores codes for archived links, other numbers and unknown codes, and needs the hasher to add new people', async () => {
    const box = await createEntryPoint(pool, as(), { name: 'Box insert', kind: 'qr', message: 'Hi, a question', subscribes: false, channelAccountId: accountId });
    const send = (text: string, h = true) =>
      processInboundMessage(pool, ws.workspaceId, {
        channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone(), type: 'text', text, receivedAt: new Date(),
      }, h ? { hasher } : {});
    expect((await send('Hi (ref: NOPE)')).entryPoint).toBeNull();
    const noHasher = await send(`Hi (ref: ${box.code})`, false);
    expect(noHasher.entryPoint).toMatchObject({ code: box.code, contactId: null, created: false });
    await updateEntryPoint(pool, as(), box.id, { name: box.name, kind: 'qr', message: box.message, subscribes: false, archived: true });
    expect((await send(`Hi (ref: ${box.code})`)).entryPoint).toBeNull();
  });

  it('serves the website button settings by token only when switched on, with no personal data', async () => {
    expect((await getWidget(pool, as())).token).toBeNull();
    const ig = (await listEntryPoints(pool, as())).items.find((i) => i.code === 'INSBIO')!;
    const qa = await createEntryPoint(pool, as(), { name: 'Questions', kind: 'widget', message: 'Hi, I have a question', subscribes: false, channelAccountId: accountId });
    await expect(saveWidget(pool, as(), { enabled: 'on', entryPointId: qa.id, popupEnabled: 'on', popupTitle: 'Offers' })).rejects.toMatchObject({
      message: expect.stringMatching(/subscribes/),
    });
    const w = await saveWidget(pool, as(), { enabled: false, entryPointId: ig.id, popupEnabled: 'on', popupTitle: 'Get offers', popupText: 'Early access' });
    expect(w.token).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(await widgetConfig(pool, w.token!)).toBeNull(); // off
    // The sandbox number has a phone once set; the button needs one.
    await pool.query(`update channel_accounts set phone_e164 = '+15550001111' where id = $1`, [accountId]);
    await saveWidget(pool, as(), { enabled: 'on', entryPointId: ig.id, popupEnabled: 'on', popupTitle: 'Get offers', popupText: 'Early access' });
    const again = await getWidget(pool, as());
    expect(again.token).toBe(w.token); // token stays the same across saves
    // Read as the ingress role, the way the public script route does.
    const cfg = await withRole(pool, 'app_ingress', async (db) => (await db.query<{ c: unknown }>(`select app.widget_config($1) as c`, [w.token])).rows[0]!.c);
    expect(cfg).toEqual({
      brand: 'Kesar Kitchen', phone: '15550001111', text: 'Hi! Please send me offers on WhatsApp (ref: INSBIO)', greeting: expect.any(String),
      label: 'Chat with us', color: '#1f9d55', position: 'right', popup: { delay: 8, title: 'Get offers', text: 'Early access' },
    });
    expect(await widgetConfig(pool, 'x'.repeat(24))).toBeNull();
    // Archiving the link switches the button off.
    await updateEntryPoint(pool, as(), ig.id, { name: ig.name, kind: ig.kind, message: ig.message, subscribes: true, archived: true });
    expect((await getWidget(pool, as())).enabled).toBe(false);
    const audits = await q<{ action: string }>(`select action from audit_logs where workspace_id = $1 and target_type = 'entry_points' order by occurred_at`, [ws.workspaceId]);
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(['entry_point.created', 'entry_point.archived', 'website_widget.updated']));
  });
});
