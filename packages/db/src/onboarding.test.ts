import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addSandboxWhatsApp,
  applyTemplateStatuses,
  armJourney,
  connectTestStore,
  createPool,
  createStarterTemplates,
  createWorkspace,
  enableOrderUpdatesFromOrders,
  getOnboarding,
  installPlaybook,
  playbookSetup,
  publishStarterNotice,
  submitTemplate,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('guided setup against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `setup-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Point', slug: `setup-${run}` });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('starts at the store step with nothing done, and follows the merchant’s choice of step', async () => {
    const o = await getOnboarding(pool, as());
    expect(o).toMatchObject({ current: 'store', doneCount: 0, brand: 'Chai Point', journey: null, notice: null });
    expect(o.starters.map((s) => s.key)).toEqual(['cod_confirmation', 'abandoned_cart_3_step', 'order_confirmation', 'welcome_series']);
    expect(o.starterNotice).toMatch(/^By sharing your WhatsApp number with Chai Point/);
    expect((await getOnboarding(pool, as(), 'notice')).current).toBe('notice');
    expect((await getOnboarding(pool, as(), 'nonsense')).current).toBe('store');
    expect((await getOnboarding(pool, as('analyst'))).can).toEqual({ store: false, channels: false, notice: false, journeys: false });
  });

  it('publishes the starter notice once, and only for roles that may', async () => {
    await expect(publishStarterNotice(pool, as('support'))).rejects.toThrow();
    const first = await publishStarterNotice(pool, as());
    expect(first).toEqual({ version: 1, created: true });
    expect(await publishStarterNotice(pool, as(), 'Some other text that is long enough')).toEqual({ version: 1, created: false });
    const o = await getOnboarding(pool, as());
    expect(o.notice).toMatchObject({ version: 1, text: expect.stringContaining('Reply STOP') });
  });

  it('sets up a first journey that switches on by itself when Meta approves its templates', async () => {
    await connectTestStore(pool, as());
    const account = await addSandboxWhatsApp(pool, as());
    let o = await getOnboarding(pool, as());
    expect(o).toMatchObject({ current: 'journey', facts: { store: true, whatsapp: true, notice: true, journey: false } });

    // What the wizard does: create and submit the templates (Meta says PENDING), install, arm.
    const r = await createStarterTemplates(pool, as(), 'cod_confirmation', 'https://go.example.test');
    expect(r.drafts.length).toBeGreaterThan(0);
    for (const id of r.drafts) await submitTemplate(pool, as(), id, account.id, async () => ({ externalTemplateId: `ext_${id}`, status: 'PENDING' }));
    const setup = await playbookSetup(pool, as(), 'cod_confirmation');
    const templates = Object.fromEntries(setup.slots.filter((s) => s.kind === 'template').map((s) => [s.key, s.suggestedTemplateId!]));
    const journeyId = await installPlaybook(pool, as(), 'cod_confirmation', { templates });
    await expect(armJourney(pool, as('analyst'), journeyId)).rejects.toThrow();
    expect(await armJourney(pool, as(), journeyId)).toEqual({ live: false });

    o = await getOnboarding(pool, as());
    expect(o.current).toBe('approval');
    expect(o.journey).toMatchObject({ id: journeyId, status: 'draft', autoActivate: true });
    expect(o.journey!.templates.every((t) => t.status === 'submitted')).toBe(true);

    // Meta approves (template sync / webhook): the journey goes live, the team is told.
    const names = await pool.query<{ name: string; external_template_id: string }>(
      `select name, external_template_id from templates where id = any($1::uuid[])`, [o.journey!.templates.map((t) => t.id)],
    );
    await applyTemplateStatuses(
      pool, ws.workspaceId, account.id,
      names.rows.map((t) => ({ externalTemplateId: t.external_template_id, name: t.name, language: 'en', status: 'APPROVED' })),
    );
    o = await getOnboarding(pool, as());
    expect(o.journey).toMatchObject({ status: 'active', autoActivate: false });
    expect(o).toMatchObject({ current: 'live', doneCount: 5, facts: { live: true, delivered: false } });
    const notes = await pool.query(`select payload from notifications where workspace_id = $1 and type = 'journey_live'`, [ws.workspaceId]);
    expect(notes.rows).toEqual([{ payload: { journey_id: journeyId, name: expect.any(String) } }]);
    const audit = await pool.query(`select actor_type::text from audit_logs where workspace_id = $1 and action = 'journey.activated'`, [ws.workspaceId]);
    expect(audit.rows).toEqual([{ actor_type: 'system' }]);
    // Arming a live journey again changes nothing.
    expect(await armJourney(pool, as(), journeyId)).toEqual({ live: true });
  });

  it('counts an order as agreement to order updates only when the merchant turns it on', async () => {
    expect((await getOnboarding(pool, as())).orderUpdatesFromOrders).toBe(false);
    await expect(enableOrderUpdatesFromOrders(pool, as('marketer'))).rejects.toThrow();
    await enableOrderUpdatesFromOrders(pool, as());
    expect((await getOnboarding(pool, as())).orderUpdatesFromOrders).toBe(true);
    const n = await pool.query(`select text from consent_notices where workspace_id = $1 and purpose = 'transactional' and published_at is not null`, [ws.workspaceId]);
    expect(n.rows).toEqual([{ text: expect.stringMatching(/^When you order from Chai Point .* Reply STOP ALL/) }]);
    await enableOrderUpdatesFromOrders(pool, as()); // again: no second notice
    expect((await pool.query(`select 1 from consent_notices where workspace_id = $1 and purpose = 'transactional'`, [ws.workspaceId])).rowCount).toBe(1);
  });
});
