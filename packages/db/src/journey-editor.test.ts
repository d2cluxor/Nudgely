import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { addNode, connect, type JourneyDefinition } from '@nudgely/core';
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
  renameJourney,
  restoreJourneyVersion,
  saveJourneyDraft,
  sendTestStoreEvent,
  setJourneyStatus,
  type JourneySender,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('journey editor against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `je-owner-${run}@example.test` };
  let ws: Membership;
  let journeyId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sender: JourneySender = {
    template: async (_p, req) => ({ ok: true, providerMessageId: `t.${req.messageId}`, pricingCategory: 'utility' }),
    session: async (_p, req) => ({ ok: true, providerMessageId: `t.${req.messageId}` }),
  };
  const tick = async () => {
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
  };
  const tagsOf = async (phone: string) =>
    (await pool.query<{ tags: string[] }>(`select tags from contacts where workspace_id = $1 and phone_e164 = $2`, [ws.workspaceId, phone])).rows[0]?.tags ?? [];

  /** Trigger → tag the contact → wait an hour → finish. */
  function tagThenWait(base: JourneyDefinition, tag: string): JourneyDefinition {
    let def = base;
    let r = addNode(def, 'update_contact');
    def = r.def;
    const tagId = r.id;
    r = addNode(def, 'wait_delay');
    def = r.def;
    const waitId = r.id;
    def.nodes.find((n) => n.id === tagId)!.config = { add_tags: [tag] };
    def = connect(def, 'trigger', '', tagId);
    def = connect(def, tagId, '', waitId);
    return connect(def, waitId, '', 'finish');
  }

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Canvas Co', slug: `jed-${run}` });
    await addSandboxWhatsApp(pool, as());
    await connectTestStore(pool, as());
  });
  afterAll(async () => {
    await pool.end();
  });

  it('starts a journey from scratch and shows it on the canvas', async () => {
    await expect(createBlankJourney(pool, as('analyst'), { name: 'Nope', triggerType: 'order_created' })).rejects.toThrow();
    await expect(createBlankJourney(pool, as(), { name: 'Bad', triggerType: 'not_a_trigger' })).rejects.toThrow('Choose what starts');
    journeyId = await createBlankJourney(pool, as(), { name: 'Thank-you tags', triggerType: 'order_created' });
    const e = (await getJourneyEditor(pool, as('analyst'), journeyId))!;
    expect(e).toMatchObject({ name: 'Thank-you tags', status: 'draft', version: 1, draft: null, canEdit: false, canPublish: false, viewing: null });
    expect(e.definition.nodes.map((n) => n.type)).toEqual(['exit']);
    expect(e.layout).toEqual({ trigger: { x: 0, y: 0 }, finish: { x: 300, y: 0 } });
    expect(e.triggers.find((t) => t.value === 'order_created')!.label).toBe('Order placed');
    expect(e.versions).toHaveLength(1);
    await expect(saveJourneyDraft(pool, as('analyst'), journeyId, { definition: e.definition, baseVersion: 1 })).rejects.toThrow();
    await renameJourney(pool, as(), journeyId, '  Thank-you   tagging ');
    expect((await getJourneyEditor(pool, as(), journeyId))!.name).toBe('Thank-you tagging');
  });

  it('saves drafts, keeps positions out of versions and publishes the next version', async () => {
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    // Moving a box only: no draft.
    const moved = await saveJourneyDraft(pool, as(), journeyId, { definition: e.definition, layout: { finish: { x: 420, y: 40 }, ghost: { x: 1, y: 1 } }, baseVersion: 1 });
    expect(moved.hasDraft).toBe(false);
    expect((await getJourneyEditor(pool, as(), journeyId))!.layout.finish).toEqual({ x: 420, y: 40 });

    // A half-built change saves, with its problems listed.
    const half = addNode(e.definition, 'condition').def;
    const s1 = await saveJourneyDraft(pool, as(), journeyId, { definition: half, baseVersion: 1 });
    expect(s1.hasDraft).toBe(true);
    expect(s1.problems.map((p) => p.message)).toEqual(expect.arrayContaining(['"Check" can never be reached.', '"Check" has no path for “Yes”.']));
    await expect(publishJourneyDraft(pool, as(), journeyId)).rejects.toThrow('Fix this first');
    await discardJourneyDraft(pool, as(), journeyId);
    expect((await getJourneyEditor(pool, as(), journeyId))!.draft).toBeNull();

    const def = tagThenWait(e.definition, 'thanked_v2');
    await saveJourneyDraft(pool, as(), journeyId, { definition: def, baseVersion: 1 });
    const d = (await getJourneyEditor(pool, as(), journeyId))!;
    expect(d.draft).toMatchObject({ baseVersion: 1, stale: false });
    expect(d.definition.nodes.map((n) => n.id)).toEqual(['finish', 'contact_1', 'wait_1']);
    await expect(publishJourneyDraft(pool, as('analyst'), journeyId)).rejects.toThrow();
    const p = await publishJourneyDraft(pool, as(), journeyId, { note: 'Tag every order' });
    expect(p).toMatchObject({ version: 2, live: false });
    const after = (await getJourneyEditor(pool, as(), journeyId))!;
    expect(after.draft).toBeNull();
    expect(after.versions.map((v) => [v.version, v.note, v.publishedAt])).toEqual([
      [2, 'Tag every order', null],
      [1, null, null],
    ]);
    // The existing journey page reads the new version too.
    expect((await getJourney(pool, as(), journeyId))!.steps.map((s) => s.id)).toEqual(['contact_1', 'wait_1', 'finish']);
  });

  it('runs people on the version they started on (AC-10-03)', async () => {
    await setJourneyStatus(pool, as(), journeyId, 'active');
    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876500001', firstName: 'Ira', amount: 900 });
    await tick();
    expect(await tagsOf('+919876500001')).toContain('thanked_v2');

    // v3 changes the tag while Ira waits in the hour-long delay.
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    const v3 = JSON.parse(JSON.stringify(e.definition)) as JourneyDefinition;
    v3.nodes.find((n) => n.id === 'contact_1')!.config = { add_tags: ['thanked_v3'] };
    await saveJourneyDraft(pool, as(), journeyId, { definition: v3, baseVersion: 2 });
    const p = await publishJourneyDraft(pool, as(), journeyId);
    expect(p).toMatchObject({ version: 3, live: true });
    expect(p.changes.length).toBeGreaterThan(0);

    await sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876500002', firstName: 'Jai', amount: 900 });
    await tick();
    expect(await tagsOf('+919876500002')).toContain('thanked_v3');
    const pins = (
      await pool.query<{ phone: string; version: number }>(
        `select c.phone_e164 as phone, v.version from journey_enrollments e join contacts c on c.id = e.contact_id
           join journey_versions v on v.id = e.journey_version_id where e.journey_id = $1 order by e.entered_at`,
        [journeyId],
      )
    ).rows;
    expect(pins).toEqual([
      { phone: '+919876500001', version: 2 },
      { phone: '+919876500002', version: 3 },
    ]);
    const ed = (await getJourneyEditor(pool, as(), journeyId))!;
    expect(ed.versions[0]).toMatchObject({ version: 3, live: true });
    expect(ed.versions[0]!.publishedAt).toBeInstanceOf(Date);
    expect(ed.stats.wait_1!.here).toBe(2);
    expect(ed.stats.contact_1!.done).toBe(2);
  });

  it('refuses stale drafts and broken live versions, and restores old versions', async () => {
    const e = (await getJourneyEditor(pool, as(), journeyId))!;
    await expect(saveJourneyDraft(pool, as(), journeyId, { definition: e.definition, baseVersion: 2 })).rejects.toThrow('Version 3 was published');

    // A live journey only takes versions that are ready to send.
    const broken = addNode(e.definition, 'send_whatsapp');
    const def = connect(broken.def, 'wait_1', '', broken.id);
    const withFinish = connect(def, broken.id, '', 'finish');
    const s = await saveJourneyDraft(pool, as(), journeyId, { definition: withFinish, baseVersion: 3 });
    expect(s.problems.map((p) => p.message)).toContain('"Send WhatsApp" has no WhatsApp template.');
    await expect(publishJourneyDraft(pool, as(), journeyId)).rejects.toThrow('must be ready to send');

    // Viewing v2 read-only, then bringing it back as a draft.
    const old = (await getJourneyEditor(pool, as(), journeyId, { version: 2 }))!;
    expect(old.viewing).toBe(2);
    expect(old.definition.nodes.find((n) => n.id === 'contact_1')!.config).toEqual({ add_tags: ['thanked_v2'] });
    await restoreJourneyVersion(pool, as(), journeyId, 2);
    const back = (await getJourneyEditor(pool, as(), journeyId))!;
    expect(back.draft).toMatchObject({ baseVersion: 3 });
    expect(back.definition.nodes.find((n) => n.id === 'contact_1')!.config).toEqual({ add_tags: ['thanked_v2'] });
    expect((await publishJourneyDraft(pool, as(), journeyId)).version).toBe(4);
  });
});
