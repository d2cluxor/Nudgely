import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  changeConsentManually,
  connectNector,
  contactLoyalty,
  createPool,
  createTemplate,
  createWorkspace,
  disconnectLoyalty,
  dispatchDomainEvents,
  installPlaybook,
  loyaltyConnection,
  playbookSetup,
  processLoyaltyEvents,
  recentLoyaltyEvents,
  saveTemplate,
  setJourneyStatus,
  starterTemplates,
  submitTemplate,
  upsertContact,
  withRole,
  workspacesWithPendingLoyaltyEvents,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

describe.skipIf(!url)('Nector loyalty against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `loy-owner-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `loy-mkt-${run}@example.test` };
  let ws: Membership;
  let key = '';
  let secret = '';
  let asha = '';
  const sent: SendRequest[] = [];
  const sender: JourneySender = {
    template: async (_p, req) => {
      sent.push(req);
      return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'utility' };
    },
    session: async (_p, req) => ({ ok: true, providerMessageId: `test.${req.messageId}` }),
  };
  const as = (who = owner, role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: who.id, role });
  let n = 0;
  const post = (body: unknown, opts: { key?: string; secret?: string | null; topic?: string } = {}) =>
    withRole(pool, 'app_ingress', (db) =>
      db.query<{ outcome: string }>(`select outcome from app.ingest_inbound_event('nector', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [
        opts.key ?? key,
        'webhook',
        `nector:${run}:${n++}`,
        JSON.stringify({ provider: 'nector', key: opts.key ?? key, body, topic_header: opts.topic ?? null, secret_sha256: opts.secret === null ? null : sha(opts.secret ?? secret) }),
      ]),
    ).then((r) => r.rows[0]!.outcome);
  const who = { user_mobile_with_country_code: '+919876543210', user_email: 'asha@example.test', user_name: 'Asha', user_customer_id: 'shopify-1', user_new_referral_link: 'https://chai.example/r/ASHA', business_coin_name: 'Chai Points' };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, marketer.id, marketer.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `loy-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'marketer')`, [ws.workspaceId, marketer.id]);
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    for (const k of ['loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued', 'loyalty_tier_up', 'loyalty_referral_reward']) {
      const draft = starterTemplates('https://go.nudgely.test')[k]!;
      const { id } = await createTemplate(pool, as(), { name: k, category: draft.category, language: 'en' });
      await saveTemplate(pool, as(), id, draft);
      await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects Nector once per brand; only managers can, and reconnecting changes the address', async () => {
    await expect(connectNector(pool, as(marketer, 'marketer'))).rejects.toBeTruthy();
    const first = await connectNector(pool, as());
    const again = await connectNector(pool, as());
    expect(again.connection.webhookKey).not.toBe(first.connection.webhookKey);
    expect(again.secret).toMatch(/^nls_/);
    key = again.connection.webhookKey;
    secret = again.secret;
    expect((await loyaltyConnection(pool, as()))?.status).toBe('active');
  });

  it('routes webhooks by key; rejects a wrong secret and an old address', async () => {
    expect(await post({ topic: 'coupon_create', ...who, value: 'X1' }, { secret: 'nls_wrong' })).toBe('accepted');
    expect(await post({ topic: 'coupon_create', ...who, value: 'X1' }, { key: 'A'.repeat(32) })).toBe('unrouted');
    expect(await workspacesWithPendingLoyaltyEvents(pool, 1000)).toContain(ws.workspaceId);
    const r = await processLoyaltyEvents(pool, ws.workspaceId);
    expect(r).toMatchObject({ rejected: 1, applied: 0 });
    expect((await recentLoyaltyEvents(pool, as()))[0]).toMatchObject({ status: 'rejected', reason: 'wrong_or_missing_secret_header' });
  });

  it('starts the loyalty journeys with the right values, once per event, and keeps points on the contact', async () => {
    const ids: Record<string, string> = {};
    for (const k of ['loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon', 'loyalty_tier_up', 'loyalty_referral_reward']) {
      const setup = await playbookSetup(pool, as(), k);
      ids[k] = await installPlaybook(pool, as(), k, { templates: Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? ''])) });
      await setJourneyStatus(pool, as(), ids[k]!, 'active');
    }
    const earned = { topic: 'nector.walletreward_create', ...who, amount: 50, operation: 'cr', type: 'reward', closing_balance: 1250, transacted_at: '2026-12-01T10:00:00Z' };
    await post(earned);
    await post(earned); // the same event twice
    await post({ ...who, wallet_expiry_amount: 200, wallet_expiry_estimated_on: '2026-12-31T00:00:00Z' }, { topic: 'coinexpirynotify_create' });
    await post({ topic: 'coupon_create', ...who, value: 'TWOOFF' });
    await post({ topic: 'viptier_update', ...who, formatted_tier: 'Gold', direction: 'up' });
    await post({ topic: 'viptier_update', ...who, formatted_tier: 'Silver', direction: 'down', tier_changed_at: 'later' });
    await post({ topic: 'referrernotify_create', ...who, coupon_value: 'NECREF1', referred_to_name: 'Bina' });
    await post({ topic: 'walletreward_create', ...who, amount: 10, operation: 'dr', type: 'redeem' });
    await post({ topic: 'coupon_create', user_mobile_with_country_code: '+919811111111', value: 'NOBODY' });
    const r = await processLoyaltyEvents(pool, ws.workspaceId);
    expect(r).toMatchObject({ applied: 6, duplicate: 1, ignored: 1, no_contact: 1, rejected: 0, failed: 0 });
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
    type Comp = { type: string; parameters?: Array<{ text?: string }> };
    const body = (name: string) =>
      ((sent.find((s) => s.templateName === name)?.components ?? []) as Comp[]).find((c) => c.type === 'body')?.parameters?.map((p) => p.text ?? '');
    expect(sent.map((s) => s.templateName).sort()).toEqual(['loyalty_coupon_issued', 'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_referral_reward', 'loyalty_tier_up']);
    expect(body('loyalty_points_earned')).toEqual(['Asha', '50', 'Chai Co', '1,250']);
    expect(body('loyalty_points_expiring')).toEqual(['Asha', '200', 'Chai Co', '31 Dec 2026']);
    expect(body('loyalty_coupon_issued')).toEqual(['Asha', 'Chai Co', 'TWOOFF']);
    expect(body('loyalty_tier_up')).toEqual(['Asha', 'Gold', 'Chai Co']);
    expect(body('loyalty_referral_reward')).toEqual(['Asha', 'Chai Co', 'NECREF1', 'https://chai.example/r/ASHA']);
    expect(await contactLoyalty(pool, as(), asha)).toMatchObject({ points: 1250, tier: 'Silver', referralLink: 'https://chai.example/r/ASHA', pointsName: 'Chai Points' });
    const conn = await loyaltyConnection(pool, as());
    expect(conn?.eventsReceived).toBe(9);
    expect(conn?.lastEventAt).toBeTruthy();
  });

  it('stops taking events after disconnecting', async () => {
    await disconnectLoyalty(pool, as());
    expect(await post({ topic: 'coupon_create', ...who, value: 'LATE' })).toBe('unrouted');
  });
});
