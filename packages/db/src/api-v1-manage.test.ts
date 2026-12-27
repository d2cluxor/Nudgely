import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { ApiError, type ApiScope } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  apiAnalyticsSummary,
  apiCampaignAnalytics,
  apiCancelCampaign,
  apiCreateCampaign,
  apiCreateJourney,
  apiCreateSegment,
  apiCreateTemplate,
  apiGetCampaign,
  apiScheduleCampaign,
  apiSegmentCount,
  apiSetJourneyStatus,
  apiSubmitTemplate,
  approveCampaign,
  authenticateApiKey,
  changeConsentManually,
  createApiKey,
  createPool,
  createWorkspace,
  saveApprovalSettings,
  upsertContact,
  type ApiPrincipal,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Public API v1: marketing writes and analytics', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const pepper = randomBytes(32);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `apim-owner-${run}@example.test` };
  let ws: Membership;
  let live: ApiPrincipal;
  let test: ApiPrincipal;
  let readOnly: ApiPrincipal;
  let accountId = '';
  let templateId = '';
  let segmentId = '';
  let campaignId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const err = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof ApiError) return e;
      throw e;
    }
    throw new Error('expected an ApiError');
  };
  const key = async (scopes: ApiScope[], environment: 'live' | 'test' = 'live') => {
    const k = await createApiKey(pool, as(), pepper, { name: `k-${scopes.length}-${environment}`, scopes, environment, expiresInDays: null });
    return authenticateApiKey(pool, pepper, `Bearer ${k.key}`, null);
  };
  const ALL: ApiScope[] = [
    'templates:read', 'templates:write', 'campaigns:read', 'campaigns:write', 'campaigns:send',
    'segments:read', 'segments:write', 'journeys:read', 'journeys:write', 'journeys:publish', 'analytics:read',
  ];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'API Write Co', slug: `apim-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    for (const [i, name] of ['asha', 'bharat'].entries()) {
      const c = await upsertContact(pool, hasher, as(), { firstName: name, phone: `98765111${i}0`, tags: ['vip'], source: 'manual' });
      await changeConsentManually(pool, as(), c.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    live = await key(ALL);
    test = await key(ALL, 'test');
    readOnly = await key(['campaigns:read', 'campaigns:write', 'segments:read', 'templates:read', 'journeys:read', 'journeys:write']);
  });
  afterAll(() => pool.end());

  it('keeps the new scopes within the creating member’s role', async () => {
    await expect(createApiKey(pool, as('marketer'), pepper, { name: 'm', scopes: ['campaigns:send', 'journeys:publish'], environment: 'live', expiresInDays: null })).rejects.toThrow(); // marketers cannot manage keys at all
    await expect(createApiKey(pool, as('developer'), pepper, { name: 'd', scopes: ['campaigns:send'], environment: 'live', expiresInDays: null })).rejects.toMatchObject({ code: 'scope_not_allowed' });
    await expect(createApiKey(pool, as('developer'), pepper, { name: 'd', scopes: ['campaigns:read', 'analytics:read'], environment: 'live', expiresInDays: null })).resolves.toBeTruthy();
  });

  it('creates a template draft with lint results and submits it to Meta', async () => {
    const bad = await err(apiCreateTemplate(pool, live, 'r', { name: 'x', category: 'promo', body: 'Hi' }));
    expect(bad.status).toBe(400);
    const body = {
      name: 'Diwali Offer',
      category: 'marketing',
      language: 'en',
      header: { type: 'text', text: 'Diwali sale' },
      body: 'Hi {{1}}, 20% off everything today. Reply STOP to opt out.',
      footer: 'Chai Co',
      buttons: [{ type: 'quick_reply', text: 'Show me' }],
      variables: { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' } },
    };
    const sim = await apiCreateTemplate(pool, test, 'r', body);
    expect(sim.body).toMatchObject({ livemode: false, simulated: true, name: 'diwali_offer' });
    const n = await pool.query(`select count(*)::int as n from templates where workspace_id = $1`, [ws.workspaceId]);
    expect(n.rows[0].n).toBe(0); // the test key stored nothing
    const t = await apiCreateTemplate(pool, live, 'r', body);
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ object: 'template', name: 'diwali_offer', status: 'draft', problems: [] });
    templateId = (t.body as { id: string }).id;
    expect((await err(apiCreateTemplate(pool, live, 'r', body))).status).toBe(409);

    let sent: { name: string; category: string } | null = null;
    const res = await apiSubmitTemplate(pool, live, 'r', templateId, { channel_account_id: accountId }, (acc) => async (input) => {
      expect(acc.id).toBe(accountId);
      sent = { name: input.name, category: input.category };
      return { externalTemplateId: 'sbx_api_write', status: 'APPROVED' };
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'approved', channel_account_id: accountId });
    expect(sent).toEqual({ name: 'diwali_offer', category: 'marketing' });
    expect((await err(apiSubmitTemplate(pool, live, 'r', templateId, {}, () => async () => ({ externalTemplateId: 'x', status: 'APPROVED' })))).code).toBe('already_submitted');
    const audit = await pool.query(`select actor_type::text from audit_logs where target_id = $1 and action = 'template.submitted'`, [templateId]);
    expect(audit.rows[0]).toEqual({ actor_type: 'api_key' });
  });

  it('creates a segment from rules and counts it', async () => {
    const bad = await err(apiCreateSegment(pool, live, 'r', { name: 'Bad', definition: { match: 'all', rules: [{ field: 'nope', op: 'is', value: 1 }] } }));
    expect(bad).toMatchObject({ status: 400, extra: { param: 'definition' } });
    const s = await apiCreateSegment(pool, live, 'r', { name: 'VIP', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } });
    expect(s).toMatchObject({ status: 201, body: { object: 'segment', kind: 'dynamic', member_count: 2 } });
    segmentId = (s.body as { id: string }).id;
    expect((await err(apiCreateSegment(pool, live, 'r', { name: 'VIP', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'x' }] } }))).status).toBe(409);
    const count = await apiSegmentCount(pool, readOnly, 'r', segmentId);
    expect(count).toMatchObject({ total: 2, whatsapp: { reachable: 2 } });
    expect((await err(apiSegmentCount(pool, readOnly, 'r', randomUUID()))).status).toBe(404);
    expect((await err(apiCreateSegment(pool, readOnly, 'r', { name: 'x', definition: {} }))).status).toBe(403);
  });

  it('creates, reads, schedules and cancels campaigns; schedule needs campaigns:send', async () => {
    const missing = await err(apiCreateCampaign(pool, live, 'r', { name: 'No segment' }));
    expect(missing).toMatchObject({ status: 400, extra: { param: 'segment_id' } });
    const c = await apiCreateCampaign(pool, readOnly, 'r', { name: 'API Diwali', segment_id: segmentId, template_id: templateId, channel_account_id: accountId });
    expect(c).toMatchObject({ status: 201, body: { object: 'campaign', status: 'draft', channel: 'whatsapp' } });
    campaignId = (c.body as { id: string }).id;
    expect((await err(apiScheduleCampaign(pool, readOnly, 'r', campaignId, {}))).status).toBe(403);

    const sim = await apiScheduleCampaign(pool, test, 'r', campaignId, { send_at: 'now' });
    expect(sim.body).toMatchObject({ status: 'scheduled', simulated: true, recipients: 2 });
    expect((await apiGetCampaign(pool, live, 'r', campaignId)).status).toBe('draft'); // rolled back

    const later = new Date(Date.now() + 3 * 3600_000).toISOString();
    const s = await apiScheduleCampaign(pool, live, 'r', campaignId, { send_at: later });
    expect(s.body).toMatchObject({ status: 'scheduled', approval_required: false, recipients: 2 });
    expect((s.body as { scheduled_at: string }).scheduled_at).toBe(later);
    expect((await err(apiScheduleCampaign(pool, live, 'r', campaignId, {}))).code).toBe('campaign_locked');
    const got = await apiGetCampaign(pool, live, 'r', campaignId);
    expect(got).toMatchObject({ status: 'scheduled', estimated_recipients: 2, stats: { sent: 0 }, results: { orders: 0 } });
    const cancelled = await apiCancelCampaign(pool, live, 'r', campaignId);
    expect(cancelled.body).toMatchObject({ status: 'cancelled' });
    expect((await err(apiCancelCampaign(pool, live, 'r', campaignId))).status).toBe(409);
    expect((await err(apiScheduleCampaign(pool, live, 'r', campaignId, { send_at: '2001-01-01T00:00:00Z' }))).extra.param).toBe('send_at');
  });

  it('goes through approval when the brand requires it', async () => {
    await saveApprovalSettings(pool, as(), { required: true, minRecipients: null });
    const c = await apiCreateCampaign(pool, live, 'r', { name: 'Needs OK', segment_id: segmentId, template_id: templateId });
    const id = (c.body as { id: string }).id;
    const s = await apiScheduleCampaign(pool, live, 'r', id, {});
    expect(s.body).toMatchObject({ status: 'pending_approval', approval_required: true, approval: { status: 'waiting' } });
    const n = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'campaign_approval_requested'`, [ws.workspaceId]);
    expect(n.rows[0].n).toBe(1);
    // The owner can approve a key's request.
    expect(await approveCampaign(pool, as(), id)).toMatchObject({ status: 'scheduled' });
    await saveApprovalSettings(pool, as(), { required: false, minRecipients: null });
  });

  it('creates journeys from a playbook or a graph and turns them on and off', async () => {
    const pb = await apiCreateJourney(pool, live, 'r', { playbook: 'api_event', event_name: 'loyalty.tier_upgraded', templates: { custom_event_message: templateId } });
    expect(pb).toMatchObject({ status: 201, body: { object: 'journey', status: 'draft', playbook: 'api_event', trigger: 'api_event' } });
    const pbId = (pb.body as { id: string }).id;
    expect((await err(apiCreateJourney(pool, live, 'r', { playbook: 'nope' }))).status).toBe(400);
    expect((await err(apiCreateJourney(pool, live, 'r', { playbook: 'api_event', event_name: 'loyalty.tier_upgraded', templates: { custom_event_message: templateId } }))).status).toBe(409);

    const graph = {
      name: 'Thank you',
      definition: { trigger: { type: 'order_created' }, nodes: [{ id: 'finish', type: 'exit', label: 'Finish', config: {} }], edges: [{ from: 'trigger', to: 'finish' }] },
    };
    const g = await apiCreateJourney(pool, readOnly, 'r', graph);
    expect(g).toMatchObject({ status: 201, body: { trigger: 'order_created', ready_to_activate: true } });
    const gId = (g.body as { id: string }).id;
    const badGraph = await err(apiCreateJourney(pool, live, 'r', { name: 'Bad', definition: { trigger: { type: 'nope' }, nodes: [], edges: [] } }));
    expect(badGraph.status).toBe(400);
    const loop = await err(apiCreateJourney(pool, live, 'r', { name: 'Loop', definition: { trigger: { type: 'order_created' }, nodes: [{ id: 'x', type: 'teleport', config: {} }], edges: [] } }));
    expect(loop.status).toBe(400);

    expect((await err(apiSetJourneyStatus(pool, readOnly, 'r', gId, 'active'))).status).toBe(403);
    const on = await apiSetJourneyStatus(pool, live, 'r', gId, 'active');
    expect(on.body).toMatchObject({ status: 'active' });
    const off = await apiSetJourneyStatus(pool, live, 'r', gId, 'paused');
    expect(off.body).toMatchObject({ status: 'paused' });
    const simOn = await apiSetJourneyStatus(pool, test, 'r', pbId, 'active');
    expect(simOn.body).toMatchObject({ status: 'active', simulated: true });
  });

  it('reports analytics for a range and for one campaign', async () => {
    await pool.query(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, campaign_id, idempotency_key, status, sent_at, delivered_at, read_at)
       values ($1, 'whatsapp', $2, '+919876511100', 'marketing', $3, $4, 'read', now(), now(), now()),
              ($1, 'whatsapp', $2, '+919876511110', 'marketing', $3, $5, 'failed', null, null, null)`,
      [ws.workspaceId, accountId, campaignId, `t:${randomUUID()}`, `t:${randomUUID()}`],
    );
    const s = await apiAnalyticsSummary(pool, live, 'r', {});
    expect(s).toMatchObject({ object: 'analytics_summary', messages: { whatsapp: { sent: 1, delivered: 1, read: 1, failed: 1 } }, attributed: { campaigns: { orders: 0 } }, cod: { orders: 0 }, carts: { abandoned: 0 } });
    expect((await err(apiAnalyticsSummary(pool, live, 'r', { from: '2026-02-01', to: '2025-01-01' }))).status).toBe(400);
    expect((await err(apiAnalyticsSummary(pool, live, 'r', { from: 'soon' }))).extra.param).toBe('from');
    const a = await apiCampaignAnalytics(pool, live, 'r', campaignId);
    expect(a).toMatchObject({ object: 'campaign_analytics', messages: { sent: 1, read: 1, failed: 1 }, rates: { read: 1 } });
    expect((await err(apiCampaignAnalytics(pool, readOnly, 'r', campaignId))).status).toBe(403);
  });
});
