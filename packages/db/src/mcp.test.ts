import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { ApiError, emptyDraft, type ApiScope } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  apiCreateCampaign,
  apiRequestCampaignApproval,
  apiScheduleCampaign,
  approveCampaign,
  campaignApproval,
  authenticateApiKey,
  changeConsentManually,
  consumeMcpRateLimit,
  createApiKey,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getApprovalSettings,
  mcpContactSummary,
  mcpFindContacts,
  mcpInboxRecent,
  mcpPrincipal,
  pendingApprovals,
  rejectCampaign,
  saveTemplate,
  scheduleCampaign,
  submitTemplate,
  upsertContact,
  type ApiPrincipal,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('MCP server data (A3) against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const pepper = randomBytes(32);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `mcp-owner-${run}@example.test` };
  let ws: Membership;
  let segmentId = '';
  let templateId = '';
  let contactId = '';
  const O = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const key = async (scopes: ApiScope[], environment: 'live' | 'test' = 'live') => {
    const k = await createApiKey(pool, O(), pepper, { name: `mcp-${scopes.length}-${environment}`, scopes, environment, expiresInDays: null });
    return mcpPrincipal(await authenticateApiKey(pool, pepper, `Bearer ${k.key}`, null));
  };
  const status = async (id: string) =>
    (await pool.query<{ status: string; requires_human_approval: boolean }>(`select status, requires_human_approval from campaigns where id = $1`, [id])).rows[0]!;
  const draft = async (p: ApiPrincipal, name: string) =>
    ((await apiCreateCampaign(pool, p, 'r', { name, segment_id: segmentId, template_id: templateId })).body as { id: string }).id;
  const ALL: ApiScope[] = ['contacts:read', 'messages:read', 'orders:read', 'segments:read', 'templates:read', 'campaigns:read', 'campaigns:write', 'campaigns:send', 'analytics:read'];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'MCP Co', slug: `mcp-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    for (const [i, name] of ['asha', 'bharat'].entries()) {
      const c = await upsertContact(pool, hasher, O(), { firstName: name, lastName: 'Rao', phone: `987651200${i}`, email: `${name}@example.test`, tags: ['vip'], source: 'manual' });
      await changeConsentManually(pool, O(), c.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
      if (i === 0) contactId = c.contactId;
    }
    segmentId = (await createSegment(pool, O(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    const accountId = (await addSandboxWhatsApp(pool, O())).id;
    templateId = (await createTemplate(pool, O(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, O(), templateId, { ...emptyDraft('sale', 'marketing', 'en'), body: 'Hi, 20% off today. Reply STOP to opt out.' });
    await submitTemplate(pool, O(), templateId, accountId, async () => ({ externalTemplateId: 'sbx_mcp', status: 'APPROVED' }));
    // A customer wrote in (inbox).
    const acc = await pool.query<{ id: string }>(`select id from channel_accounts where workspace_id = $1 limit 1`, [ws.workspaceId]);
    await pool.query(
      `insert into inbound_messages (workspace_id, channel_account_id, contact_id, provider_message_id, message_type, received_at, body, intent, payload)
       values ($1, $2, $3, $4, 'text', now(), 'Call me on +91 98765 12000, it is about order #1042', 'free_text', '{}')`,
      [ws.workspaceId, acc.rows[0]!.id, contactId, `wamid.mcp.${run}`],
    );
  });
  afterAll(() => pool.end());

  it('MCP drafts are drafts, need a human approval even with approval off, and are labelled via MCP', async () => {
    expect((await getApprovalSettings(pool, O())).required).toBe(false);
    const p = await key(ALL);
    const id = await draft(p, 'Diwali via MCP');
    expect(await status(id)).toEqual({ status: 'draft', requires_human_approval: true });
    const res = await apiRequestCampaignApproval(pool, p, 'r', id, {});
    expect(res.body).toMatchObject({ status: 'pending_approval', approval_required: true });
    expect((await status(id)).status).toBe('pending_approval');
    const audit = await pool.query<{ action: string; actor_label: string }>(`select action, actor_label from audit_logs where target_id = $1 and action like 'campaign.%' order by occurred_at, id`, [id]);
    expect(audit.rows.map((a) => a.action)).toEqual(['campaign.created', 'campaign.approval_requested']);
    for (const a of audit.rows) expect(a.actor_label).toBe(`API key ${p.prefix} via MCP`);
    // Only a person approves it.
    const ok = await approveCampaign(pool, O(), id);
    expect(ok.status).toBe('scheduled');
  });

  it('a key cannot get around it with the REST schedule call; a member scheduling it in the app can', async () => {
    const p = await key(ALL);
    const id = await draft(p, 'Sneaky');
    const rest = { ...p, via: undefined };
    const res = await apiScheduleCampaign(pool, rest, 'r', id, {});
    expect(res.body).toMatchObject({ status: 'pending_approval', approval_required: true });
    const id2 = await draft(p, 'Member sends');
    expect((await scheduleCampaign(pool, O(), id2)).status).toBe('scheduled');
    // A plain REST draft with approval off is scheduled directly, as before.
    const id3 = ((await apiCreateCampaign(pool, rest, 'r', { name: 'Plain REST', segment_id: segmentId, template_id: templateId })).body as { id: string }).id;
    expect((await status(id3)).requires_human_approval).toBe(false);
    expect((await apiScheduleCampaign(pool, rest, 'r', id3, {})).body).toMatchObject({ status: 'scheduled' });
  });

  it('submitting needs campaigns:write only, refuses a second request, and test keys store nothing', async () => {
    const writer = await key(['campaigns:write', 'campaigns:read']);
    const id = await draft(writer, 'Writer');
    await apiRequestCampaignApproval(pool, writer, 'r', id, {});
    await expect(apiRequestCampaignApproval(pool, writer, 'r', id, {})).rejects.toMatchObject({ code: 'campaign_locked' });
    const reader = await key(['campaigns:read']);
    await expect(apiRequestCampaignApproval(pool, reader, 'r', id, {})).rejects.toMatchObject({ code: 'insufficient_scope' });
    const t = await key(ALL, 'test');
    const before = (await pool.query(`select count(*)::int as n from campaigns where workspace_id = $1`, [ws.workspaceId])).rows[0].n;
    const r = await apiCreateCampaign(pool, t, 'r', { name: 'Test key', segment_id: segmentId, template_id: templateId });
    expect(r.body).toMatchObject({ livemode: false, simulated: true });
    expect((await pool.query(`select count(*)::int as n from campaigns where workspace_id = $1`, [ws.workspaceId])).rows[0].n).toBe(before);
  });

  it('finds contacts by name, phone, email or tag, with a summary', async () => {
    const p = await key(ALL);
    expect((await mcpFindContacts(pool, p, 'r', { query: 'asha' })).contacts.map((c) => c.id)).toEqual([contactId]);
    expect((await mcpFindContacts(pool, p, 'r', { query: '+91 98765 12000' })).contacts[0]!.id).toBe(contactId);
    expect((await mcpFindContacts(pool, p, 'r', { query: 'asha@example.test' })).contacts[0]!.whatsapp_consent.marketing).toBe('granted');
    expect((await mcpFindContacts(pool, p, 'r', { tag: 'vip' })).contacts).toHaveLength(2);
    const s = await mcpContactSummary(pool, p, 'r', contactId);
    expect(s).toMatchObject({ contact: { id: contactId, phone: '+919876512000' }, recent_orders: [], recent_messages: [] });
    const noOrders = await key(['contacts:read']);
    expect(await mcpContactSummary(pool, noOrders, 'r', contactId)).not.toHaveProperty('recent_orders');
    await expect(mcpFindContacts(pool, await key(['segments:read']), 'r', { query: 'asha' })).rejects.toBeInstanceOf(ApiError);
  });

  it('inbox: full text with contacts:read, masked without', async () => {
    const full = await mcpInboxRecent(pool, await key(['messages:read', 'contacts:read']), 'r', { limit: 5 });
    expect(full.pii_masked).toBe(false);
    expect(full.conversations[0]).toMatchObject({ contact_id: contactId, name: 'asha Rao', phone: '+919876512000', waiting_for_reply: true });
    expect(full.conversations[0]!.last_message.text).toContain('+91 98765 12000');
    const masked = await mcpInboxRecent(pool, await key(['messages:read']), 'r', { limit: 5, waitingOnly: true });
    expect(masked.pii_masked).toBe(true);
    expect(masked.conversations[0]).toMatchObject({ name: 'A. R.', phone: '+91•••••2000' });
    expect(masked.conversations[0]!.last_message.text).not.toContain('98765');
  });

  it('rate-limits each key separately', async () => {
    const a = await key(['contacts:read']);
    const b = await key(['contacts:read']);
    let last = await consumeMcpRateLimit(pool, a);
    for (let i = 0; i < 60; i++) last = await consumeMcpRateLimit(pool, a);
    expect(last.allowed).toBe(false);
    expect((await consumeMcpRateLimit(pool, b)).allowed).toBe(true);
  });

  it('a draft sent for approval by an app signed in with OAuth shows the app and who connected it', async () => {
    await pool.query(`update users set name = 'Meera Owner' where id = $1`, [owner.id]);
    const grantId = (
      await pool.query<{ id: string }>(
        `insert into oauth_grants (workspace_id, client_ref, client_name, user_id, scopes, resource)
         values ($1, $2, 'Claude', $3, $4, 'https://app.nudgely.test/mcp') returning id`,
        [ws.workspaceId, randomUUID(), owner.id, ['campaigns:read', 'campaigns:write', 'segments:read', 'templates:read']],
      )
    ).rows[0]!.id;
    const base = await key(ALL);
    // What verifyOAuthAccessToken returns for this grant (apiKeyId carries the grant id).
    const p = { ...base, apiKeyId: grantId, prefix: 'oauth', label: 'Claude via MCP', keyId: null, oauthGrantId: grantId } as ApiPrincipal;
    const id = await draft(p, 'Signed-in MCP draft');
    await apiRequestCampaignApproval(pool, p, 'r', id, {});
    const row = await pool.query<{ key: string | null; grant: string | null; by: string | null }>(
      `select approval_requested_key as key, approval_requested_grant as grant, approval_requested_by as by from campaigns where id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({ key: null, grant: grantId, by: null });
    const label = 'Claude via MCP, connected by Meera Owner';
    expect((await pendingApprovals(pool, O())).find((x) => x.id === id)).toMatchObject({ requestedBy: label, mine: false });
    expect(await campaignApproval(pool, O(), id)).toMatchObject({ requestedBy: label, requestedByMe: false });
    const note = await pool.query<{ by: string }>(
      `select payload->>'by' as by from notifications where workspace_id = $1 and type = 'campaign_approval_requested' and payload->>'campaign_id' = $2`,
      [ws.workspaceId, id],
    );
    expect(note.rows.map((n) => n.by)).toEqual([label]);
    // A key-made request still shows the key; rejecting clears the grant.
    await rejectCampaign(pool, O(), id, 'Change the offer');
    expect((await pool.query(`select approval_requested_grant from campaigns where id = $1`, [id])).rows[0]).toEqual({ approval_requested_grant: null });
    const k = await key(ALL);
    const id2 = await draft(k, 'Key MCP draft');
    await apiRequestCampaignApproval(pool, k, 'r', id2, {});
    expect((await pendingApprovals(pool, O())).find((x) => x.id === id2)?.requestedBy).toBe(`API key ${k.prefix}`);
  });
});
