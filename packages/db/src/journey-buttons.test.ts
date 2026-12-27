import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LocalKeyProvider } from '@nudgely/crypto';
import { addNode, connect, parseInteractive, type JourneyDefinition } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  connectTestStore,
  createBlankJourney,
  createPool,
  createWorkspace,
  discardJourneyDraft,
  dispatchDomainEvents,
  getJourney,
  getJourneyEditor,
  processShopifyEvents,
  publishJourneyDraft,
  saveJourneyDraft,
  sendAgentMedia,
  sendTestStoreEvent,
  setJourneyStatus,
  uploadBrandMedia,
  upsertContact,
  type JourneySender,
  type Membership,
} from './index';
import { processInboundMessage } from './replies';

const url = process.env.DATABASE_URL_TEST;
const sticker = new Uint8Array(
  readFileSync(fileURLToPath(new URL('../../../apps/web/public/stickers/thumbs-up.webp', import.meta.url))),
);
/** A tiny MP4 header: H.264 video and AAC sound. */
function mp4(): Uint8Array {
  const enc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const entry = (code: string) => [0, 0, 0, 32, ...enc('stsd'), 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 16, ...enc(code), 0, 0, 0, 0];
  return Uint8Array.from([0, 0, 0, 16, ...enc('ftypisom'), 0, 0, 0, 0, ...entry('avc1'), ...entry('mp4a'), ...new Array(64).fill(0)]);
}

describe.skipIf(!url)('journeys: buttons and media steps against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `jb-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let journeyId = '';
  let stickerId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sessions: Array<Parameters<JourneySender['session']>[1]> = [];
  const sender: JourneySender = {
    template: async (_p, req) => ({ ok: true, providerMessageId: `t.${req.messageId}`, pricingCategory: 'utility' }),
    session: async (_p, req) => {
      sessions.push(req);
      return { ok: true, providerMessageId: `s.${req.messageId}` };
    },
  };
  const tick = async () => {
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
  };
  const contacts: Record<string, string> = {};
  const say = (phone: string, msg: { text: string; payload?: string }) =>
    processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId,
      providerMessageId: `in.${randomUUID()}`,
      from: phone,
      type: msg.payload ? 'interactive' : 'text',
      text: msg.text,
      ...(msg.payload ? { payload: msg.payload } : {}),
      receivedAt: new Date(),
    });
  const tagsOf = async (id: string) =>
    (await pool.query<{ tags: string[] }>(`select tags from contacts where id = $1`, [id])).rows[0]!.tags;
  const runsOf = async (id: string) =>
    (
      await pool.query<{ node_id: string; outcome: string | null }>(
        `select s.node_id, s.outcome from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id
          where e.contact_id = $1 and e.journey_id = $2 order by s.started_at, s.finished_at nulls last`,
        [id, journeyId],
      )
    ).rows.map((r) => `${r.node_id}:${r.outcome}`);
  const lastSessionTo = (phone: string) => [...sessions].reverse().find((x) => x.to === phone)!;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Buttons Co', slug: `jbt-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    await connectTestStore(pool, as());
    for (const [name, phone] of [['asha', '9876511001'], ['bina', '9876511002'], ['chet', '9876511003'], ['dev', '9876511004']] as const)
      contacts[name] = (await upsertContact(pool, hasher, as(), { firstName: name, phone, source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('keeps brand files for journeys and lists them in the editor', async () => {
    await expect(uploadBrandMedia(pool, as('analyst'), { bytes: sticker, name: 'thumbs' })).rejects.toThrow();
    await expect(uploadBrandMedia(pool, as(), { bytes: new Uint8Array([1, 2, 3]), name: 'x' })).rejects.toThrow('Send a JPG');
    const f = await uploadBrandMedia(pool, as(), { bytes: sticker, name: 'thumbs' });
    expect(f).toMatchObject({ kind: 'sticker', mime: 'image/webp', filename: 'thumbs.webp' });
    stickerId = f.id;
    journeyId = await createBlankJourney(pool, as(), { name: 'Did it arrive?', triggerType: 'order_created' });
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    expect(e.media.map((m) => m.id)).toEqual([stickerId]);
  });

  it('publishes a journey that asks with buttons and branches on the answer', async () => {
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    let def: JourneyDefinition = e.definition;
    const ask = addNode(def, 'send_buttons');
    def = ask.def;
    const media = addNode(def, 'send_media');
    def = media.def;
    const no = addNode(def, 'update_contact');
    def = no.def;
    const quiet = addNode(def, 'update_contact');
    def = quiet.def;
    def.nodes.find((n) => n.id === ask.id)!.config = {
      style: 'buttons',
      body: 'Hi {{contact.first_name}}, did your order arrive?',
      footer: 'Tap one',
      timeout: 'PT2H',
      choices: [
        { id: 'yes', label: 'Yes' },
        { id: 'no', label: 'No' },
      ],
    };
    def.nodes.find((n) => n.id === media.id)!.config = { media: { kind: 'sticker', file_id: stickerId } };
    def.nodes.find((n) => n.id === no.id)!.config = { add_tags: ['said_no'] };
    def.nodes.find((n) => n.id === quiet.id)!.config = { add_tags: ['no_reply'] };
    def = connect(def, 'trigger', '', ask.id);
    def = connect(def, ask.id, 'choice:yes', media.id);
    def = connect(def, ask.id, 'choice:no', no.id);
    def = connect(def, ask.id, 'timeout', quiet.id);
    for (const id of [media.id, no.id, quiet.id]) def = connect(def, id, '', 'finish');
    const saved = await saveJourneyDraft(pool, as(), journeyId, { definition: def, baseVersion: 1 });
    expect(saved.problems).toEqual([]);
    await publishJourneyDraft(pool, as(), journeyId);
    await setJourneyStatus(pool, as(), journeyId, 'active');
    const steps = (await getJourney(pool, as(), journeyId))!.steps;
    expect(steps.find((s) => s.id === ask.id)).toBeTruthy();
  });

  it('a tap on a button moves the journey down that button’s path', async () => {
    await say('+919876511001', { text: 'Hello, any update?' });
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876511001', firstName: 'Asha', amount: 700 });
    await tick();
    const asked = lastSessionTo('+919876511001');
    const msg = parseInteractive(asked.interactive);
    expect(msg).toMatchObject({ kind: 'buttons', body: 'Hi asha, did your order arrive?', footer: 'Tap one' });
    if (msg?.kind !== 'buttons') throw new Error('expected buttons');
    expect(msg.buttons.map((b) => b.title)).toEqual(['Yes', 'No']);
    expect(msg.buttons[0]!.id).toMatch(/^j1\.[0-9a-f]{10}\.buttons_1\.yes\.[0-9a-f]{4}$/);
    const waiting = await pool.query<{ status: string }>(`select status from journey_enrollments where contact_id = $1 and journey_id = $2`, [contacts.asha, journeyId]);
    expect(waiting.rows[0]!.status).toBe('waiting');

    // A forged payload (wrong mac) is ignored; the real tap routes.
    const forged = await say('+919876511001', { text: 'Yes', payload: msg.buttons[0]!.id.replace(/\.[0-9a-f]{4}$/, '.0000') });
    expect(forged.journey).toBeNull();
    const tapped = await say('+919876511001', { text: 'Yes', payload: msg.buttons[0]!.id });
    expect(tapped.journey).toMatchObject({ choice: 'yes' });
    await tick();
    const stickerSend = lastSessionTo('+919876511001');
    expect(stickerSend.media).toMatchObject({ kind: 'sticker', id: stickerId, library: true });
    expect(stickerSend.caption).toBe('');
    expect(await runsOf(contacts.asha!)).toEqual(['buttons_1:choice:yes', 'media_1:sent', 'finish:done']);
    // The chat shows the sticker (the timeline joins the file).
    const m = await pool.query<{ rendered: { media: { id: string } } }>(
      `select rendered from messages where contact_id = $1 and rendered->'media' is not null`,
      [contacts.asha],
    );
    expect(m.rows[0]!.rendered.media.id).toBe(stickerId);
  });

  it('a typed answer that matches a button counts too', async () => {
    await say('+919876511002', { text: 'hi' });
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876511002', firstName: 'Bina', amount: 700 });
    await tick();
    await say('+919876511002', { text: 'no' });
    await tick();
    expect(await tagsOf(contacts.bina!)).toContain('said_no');
    expect(await runsOf(contacts.bina!)).toEqual(['buttons_1:choice:no', 'contact_1:done', 'finish:done']);
  });

  it('no answer in time takes the "No reply" path', async () => {
    await say('+919876511003', { text: 'hello' });
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876511003', firstName: 'Chet', amount: 700 });
    await tick();
    await pool.query(
      `update journey_wait_tokens t set expires_at = now() - interval '1 second' from journey_enrollments e
        where e.id = t.enrollment_id and e.contact_id = $1`,
      [contacts.chet],
    );
    await pool.query(`update journey_enrollments set next_run_at = now() where contact_id = $1`, [contacts.chet]);
    await tick();
    expect(await tagsOf(contacts.chet!)).toContain('no_reply');
    expect(await runsOf(contacts.chet!)).toEqual(['buttons_1:timeout', 'contact_2:done', 'finish:done']);
  });

  it('outside the 24-hour window the buttons are skipped with a reason, down "No reply"', async () => {
    const before = sessions.length;
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876511004', firstName: 'Dev', amount: 700 });
    await tick();
    expect(sessions.length).toBe(before);
    expect(await runsOf(contacts.dev!)).toEqual(['buttons_1:skipped_outside_session_window', 'contact_2:done', 'finish:done']);
    const d = (await getJourney(pool, as(), journeyId))!;
    expect(d.steps.find((s) => s.id === 'buttons_1')!.skipped).toEqual([{ reason: 'outside_session_window', count: 1 }]);
  });

  it('flags a step whose file is gone before the journey can run it', async () => {
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    const def = JSON.parse(JSON.stringify(e.definition)) as JourneyDefinition;
    def.nodes.find((n) => n.id === 'media_1')!.config = { media: { kind: 'sticker', file_id: randomUUID() } };
    const s = await saveJourneyDraft(pool, as(), journeyId, { definition: def, baseVersion: e.version });
    expect(s.problems.map((p) => p.message)).toContain('The file for "Send media" was deleted. Choose another.');
    await discardJourneyDraft(pool, as(), journeyId);
  });

  it('the inbox sends videos and stickers (no caption on stickers)', async () => {
    const v = await sendAgentMedia(pool, as(), contacts.asha!, { bytes: mp4(), name: 'demo', caption: 'How to use it' });
    const s = await sendAgentMedia(pool, as(), contacts.asha!, { bytes: sticker, name: 'thumbs' });
    const rows = await pool.query<{ id: string; rendered: { media: { kind: string }; caption: string } }>(
      `select id, rendered from messages where id = any($1::uuid[]) order by created_at`,
      [[v.messageId, s.messageId]],
    );
    expect(rows.rows.map((r) => [r.rendered.media.kind, r.rendered.caption])).toEqual([
      ['video', 'How to use it'],
      ['sticker', ''],
    ]);
    await expect(sendAgentMedia(pool, as(), contacts.asha!, { bytes: sticker, caption: 'hi' })).rejects.toThrow('Stickers cannot have a caption');
    // Dev never wrote: the window is closed.
    await expect(sendAgentMedia(pool, as(), contacts.dev!, { bytes: mp4() })).rejects.toMatchObject({ code: 'window_closed' });
  });
});
