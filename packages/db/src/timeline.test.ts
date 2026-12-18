import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  changeConsentManually,
  connectTestStore,
  contactTimeline,
  createPool,
  createTemplate,
  createWorkspace,
  renderedBody,
  saveTemplate,
  simulateSandboxReply,
  starterTemplates,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe('renderedBody', () => {
  it('fills the body variables from the message', () => {
    const components = [{ type: 'BODY', text: 'Hi {{1}}, order {{2}} is {{3}}.' }];
    const rendered = { components: [{ type: 'body', parameters: [{ text: 'Asha' }, { text: '#1001' }] }] };
    expect(renderedBody(components, rendered)).toBe('Hi Asha, order #1001 is {{3}}.');
    expect(renderedBody([], rendered)).toBeNull();
  });
});

describe.skipIf(!url)('contact timeline against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `tl-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Timeline Co', slug: `tl-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in the store' });
    const draft = starterTemplates('https://go.nudgely.test').cod_confirm!;
    const { id: templateId } = await createTemplate(pool, as(), { name: 'cod_confirm', category: draft.category, language: 'en' });
    await saveTemplate(pool, as(), templateId, draft);
    const v = await pool.query<{ id: string }>(`select id from template_versions where template_id = $1 order by version desc limit 1`, [templateId]);
    const insert = (key: string, minutesAgo: number, extra: Record<string, unknown>) =>
      pool.query(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, template_id,
                               template_version_id, status, rendered, created_at, sent_at, delivered_at, read_at, error_message)
         values ($1, 'whatsapp', $2, $3, '+919876543210', 'transactional', $4, $5, $6, $7, $8, now() - make_interval(mins => $9),
                 $10, $11, $12, $13)`,
        [
          ws.workspaceId, accountId, contactId, key, extra.template === false ? null : templateId, extra.template === false ? null : v.rows[0]!.id,
          extra.status ?? 'read', extra.rendered,
          minutesAgo, extra.sent ? new Date(Date.now() - minutesAgo * 60000) : null,
          extra.delivered ?? null, extra.read ?? null, extra.error ?? null,
        ],
      );
    const params = { kind: 'template', components: [{ type: 'body', parameters: [{ text: 'Asha' }, { text: '#1001' }, { text: '₹999' }] }], buttons: [{ text: 'Confirm order' }] };
    await insert(`t1-${run}`, 30, { rendered: params, sent: true, delivered: new Date(), read: new Date() });
    await insert(`t2-${run}`, 20, { rendered: params, status: 'failed', error: 'Number not on WhatsApp' });
    await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'Can you deliver after 6 pm?', button: false });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('lists sent and received messages, newest first, with outcomes', async () => {
    const t = await contactTimeline(pool, as(), contactId);
    expect(t.nextBefore).toBeNull();
    expect(t.items.map((i) => i.kind)).toEqual(['received', 'sent', 'sent']);
    const [reply, failed, first] = t.items;
    expect(reply).toMatchObject({ kind: 'received', intent: 'free_text', text: 'Can you deliver after 6 pm?', hidden: false });
    expect(failed).toMatchObject({ kind: 'sent', status: 'failed', problem: 'Not delivered: Number not on WhatsApp' });
    expect(first).toMatchObject({
      kind: 'sent',
      template: 'cod_confirm',
      buttons: ['Confirm order'],
      problem: null,
      source: { type: 'other' },
    });
    expect(first!.kind === 'sent' && first!.text).toContain('Hi Asha');
    expect(first!.kind === 'sent' && first!.readAt).toBeInstanceOf(Date);
  });

  it('shows orders and COD decisions made by the team', async () => {
    const store = await connectTestStore(pool, as());
    const o = await pool.query<{ id: string }>(
      `insert into orders (workspace_id, store_id, external_id, order_number, total, placed_at, contact_id, payment_method, cod_status)
       values ($1, $2, $3, '#2001', 999, now() - interval '10 minutes', $4, 'cod', 'pending_confirmation') returning id`,
      [ws.workspaceId, store.id, `ext-${run}`, contactId],
    );
    await pool.query(`insert into cod_confirmations (workspace_id, order_id, contact_id, state, actor) values ($1, $2, $3, 'sent', 'system')`, [
      ws.workspaceId, o.rows[0]!.id, contactId,
    ]);
    await pool.query(`update cod_confirmations set state = 'manually_confirmed', actor = 'member', state_changed_at = now() where order_id = $1`, [o.rows[0]!.id]);
    const t = await contactTimeline(pool, as(), contactId);
    expect(t.items.filter((i) => i.kind === 'cod_decision')).toEqual([expect.objectContaining({ number: '#2001', decision: 'confirmed' })]);
    expect(t.items.find((i) => i.kind === 'order')).toMatchObject({ number: '#2001', payment: 'cod' });
    expect((await contactTimeline(pool, as('analyst'), contactId)).items.some((i) => i.kind === 'order')).toBe(true);
  });

  it('hides what the customer typed without the personal-data permission', async () => {
    const t = await contactTimeline(pool, as('analyst'), contactId);
    expect(t.items.find((i) => i.kind === 'received')).toMatchObject({ text: null, hidden: true });
    await expect(contactTimeline(pool, { ...as(), role: 'billing' as never }, contactId)).rejects.toThrow();
  });

  it('pages without losing items', async () => {
    const STOP = await simulateSandboxReply(pool, as(), { phone: '9876543210', text: 'STOP', button: false });
    expect(STOP.consentChanged).toBe(true);
    const all = (await contactTimeline(pool, as(), contactId, { limit: 200 })).items.map((i) => i.id);
    const paged: string[] = [];
    let before: string | null = null;
    for (let n = 0; n < 10; n++) {
      const page = await contactTimeline(pool, as(), contactId, { limit: 2, before });
      paged.push(...page.items.map((i) => i.id));
      before = page.nextBefore;
      if (!before) break;
    }
    expect(paged).toEqual(all);
    const stop = (await contactTimeline(pool, as(), contactId)).items.find((i) => i.kind === 'received' && i.keyword);
    expect(stop).toMatchObject({ text: 'STOP', keyword: 'stop' });
  });
});
