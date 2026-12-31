import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft, routeMetaWebhook } from '@nudgely/core';
import { ProviderError, type WhatsAppGroupsProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  WaGroupError,
  addSandboxWhatsApp,
  createPool,
  createTemplate,
  createWaGroup,
  createWorkspace,
  decideWaGroupJoin,
  deleteWaGroup,
  getWaGroup,
  groupInboxList,
  inviteToWaGroup,
  listWaGroups,
  postToWaGroup,
  processWhatsAppEvents,
  billingOverview,
  groupMarketingForContactSql,
  removeWaGroupMember,
  resetWaGroupInvite,
  runWaGroupOps,
  saveTemplate,
  simulateWaGroupEvent,
  submitTemplate,
  upsertContact,
  waGroupAnalytics,
  workspacesWithWaGroupWork,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** A sandbox-like groups provider (the db package cannot import adapters). */
class FakeGroups {
  readonly id = 'sandbox';
  calls: Array<{ op: string; input?: unknown }> = [];
  #n = 0;
  #link = () => `https://chat.whatsapp.com/Test${++this.#n}${randomUUID().slice(0, 6)}`;
  async createGroup(_c: unknown, g: { subject: string }) {
    this.calls.push({ op: 'createGroup', input: g });
    if (/fail/i.test(g.subject)) throw new ProviderError('bad_request', false, 'not_eligible');
    return { requestId: `req${this.#n}`, groupId: `sbxgrp${randomUUID().slice(0, 8)}`, inviteLink: this.#link() };
  }
  async getGroup() {
    throw new Error('not used');
  }
  async updateGroup(_c: unknown, _g: string, s: unknown) {
    this.calls.push({ op: 'updateGroup', input: s });
    return { requestId: null };
  }
  async deleteGroup(_c: unknown, g: string) {
    this.calls.push({ op: 'deleteGroup', input: g });
  }
  async getInviteLink() {
    return this.#link();
  }
  async resetInviteLink(_c: unknown, g: string) {
    this.calls.push({ op: 'resetInviteLink', input: g });
    return this.#link();
  }
  async removeParticipants(_c: unknown, _g: string, users: unknown) {
    this.calls.push({ op: 'removeParticipants', input: users });
    return { requestId: null };
  }
  async listJoinRequests() {
    return [];
  }
  async decideJoinRequests(_c: unknown, _g: string, decision: string, ids: string[]) {
    this.calls.push({ op: 'decideJoinRequests', input: { decision, ids } });
    return { done: ids, failed: [] };
  }
  async sendGroupMessage(_c: unknown, msg: unknown) {
    this.calls.push({ op: 'sendGroupMessage', input: msg });
    return { providerMessageId: `wamid.test.${randomUUID()}` };
  }
  async uploadMedia() {
    return { mediaId: `m${randomUUID().slice(0, 8)}` };
  }
}

describe.skipIf(!url)('WhatsApp groups against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `groups-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let groupId = '';
  const groups = new FakeGroups();
  const deps = { vault, providerFor: () => groups as unknown as WhatsAppGroupsProvider };
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const q = async <T,>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
  const stamp = String(Date.now()).slice(-6);
  const phone = (n: number) => `+9198${stamp}${String(n).padStart(2, '0')}`;

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, $3)', [owner.id, owner.email, 'Owner']);
    ws = await createWorkspace(pool, owner.id, { name: 'Group Co', slug: `groups-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    // Daytime in IST so quiet hours never block the test.
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing":{"start":"00:00","end":"00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  it('creates a group, runs the API call and becomes active with an invite link', async () => {
    await expect(createWaGroup(pool, as('analyst'), { purpose: 'vip', subject: 'VIP', channelAccountId: accountId })).rejects.toThrow();
    await expect(createWaGroup(pool, as(), { purpose: 'vip', subject: ' ', channelAccountId: accountId })).rejects.toBeInstanceOf(WaGroupError);
    groupId = (await createWaGroup(pool, as(), { purpose: 'vip', subject: 'VIP Club', description: 'Early access', channelAccountId: accountId })).id;
    expect(await workspacesWithWaGroupWork(pool)).toContain(ws.workspaceId);
    expect((await listWaGroups(pool, as('analyst'))).groups[0]).toMatchObject({ id: groupId, status: 'creating' });
    const r = await runWaGroupOps(pool, ws.workspaceId, deps);
    expect(r).toMatchObject({ done: 1, failed: 0 });
    const d = (await getWaGroup(pool, as(), groupId))!;
    expect(d.group).toMatchObject({ status: 'active', subject: 'VIP Club', sandbox: true });
    expect(d.group.inviteLink).toMatch(/^https:\/\/chat\.whatsapp\.com\//);
    expect(await q(`select action from audit_logs where workspace_id = $1 and action = 'wa_group.created'`, [ws.workspaceId])).toHaveLength(1);
  });

  it('a failing create (no blue tick) shows the reason', async () => {
    const { id } = await createWaGroup(pool, as(), { purpose: 'other', subject: 'Will fail', channelAccountId: accountId });
    await runWaGroupOps(pool, ws.workspaceId, deps);
    expect((await getWaGroup(pool, as(), id))!.group).toMatchObject({ status: 'failed', error: expect.stringContaining('blue tick') });
    await deleteWaGroup(pool, as(), id);
  });

  it('joins through the invite link are group consent only, never marketing consent', async () => {
    const p = phone(1);
    const contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: p, source: 'manual' })).contactId;
    await simulateWaGroupEvent(pool, as(), groupId, { kind: 'join', phone: p });
    await simulateWaGroupEvent(pool, as(), groupId, { kind: 'join', phone: phone(2), name: 'Ravi' });
    const d = (await getWaGroup(pool, as(), groupId))!;
    expect(d.members.filter((m) => m.status === 'member')).toHaveLength(2);
    expect(d.members.find((m) => m.contactId === contactId)).toMatchObject({ name: 'Asha', status: 'member' });
    expect(await q(`select kind, reason, initiated_by from wa_group_events where group_id = $1 and contact_id = $2`, [groupId, contactId])).toEqual([
      { kind: 'joined', reason: 'invite_link', initiated_by: 'participant' },
    ]);
    expect(await q(`select 1 from consent_events where contact_id = $1`, [contactId])).toHaveLength(0);
    expect(await q(`select 1 from consents where contact_id = $1 and purpose = 'marketing'`, [contactId])).toHaveLength(0);
    // Masked for roles without personal data.
    const masked = (await getWaGroup(pool, as('analyst'), groupId))!;
    expect(masked.members.find((m) => !m.contactId)!.phone).toMatch(/••/);
  });

  it('the event log is append-only for the app role', async () => {
    await expect(
      pool.query(`set role app_user; update wa_group_events set kind = 'left' where group_id = '${groupId}'; reset role;`),
    ).rejects.toThrow();
    await pool.query('reset role');
  });

  it('member messages open the window; posts go out and count deliveries and link clicks', async () => {
    await expect(postToWaGroup(pool, as(), groupId, { type: 'text', text: 'Hello' })).rejects.toMatchObject({ code: 'not_allowed' });
    await simulateWaGroupEvent(pool, as(), groupId, { kind: 'message', phone: phone(2), text: 'Kab launch hai?' });
    expect((await groupInboxList(pool, as()))[0]).toMatchObject({ id: groupId, unread: 1, lastText: 'Kab launch hai?' });
    const { messageId } = await postToWaGroup(pool, as(), groupId, {
      type: 'text',
      text: 'Drop is live: https://shop.example/p/kurta',
      trackLinks: true,
      linkBase: 'https://go.nudgely.test',
    });
    const body = (await q<{ body: string }>(`select body from wa_group_messages where id = $1`, [messageId]))[0]!.body;
    expect(body).toMatch(/^Drop is live: https:\/\/go\.nudgely\.test\/[A-Za-z0-9_-]+$/);
    await runWaGroupOps(pool, ws.workspaceId, deps);
    const sent = (await q<{ status: string; delivered_count: number; provider_message_id: string }>(`select status, delivered_count, provider_message_id from wa_group_messages where id = $1`, [messageId]))[0]!;
    expect(sent).toMatchObject({ status: 'delivered', delivered_count: 2 });
    expect(groups.calls.at(-1)).toMatchObject({ op: 'sendGroupMessage' });
    // A click on the tracked link counts for the post.
    const link = (await q<{ link_id: string }>(`select link_id from wa_group_post_links where message_id = $1`, [messageId]))[0]!;
    await pool.query(`insert into custom_link_clicks (workspace_id, link_id, bot_suspected, source) values ($1, $2, false, 'test')`, [ws.workspaceId, link.link_id]);
    // A read status webhook from Meta (aggregated) moves the post on.
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'x', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'sandbox' }, statuses: [1, 2].map(() => ({ id: sent.provider_message_id, status: 'read', recipient_type: 'group', recipient_id: 'g', timestamp: String(Math.floor(Date.now() / 1000)) })) } }] }],
    };
    for (const s of routeMetaWebhook(payload))
      await pool.query(
        `insert into inbound_events (workspace_id, provider, external_account_id, topic, dedupe_key, signature_valid, headers, payload)
         values ($1, 'meta_whatsapp', $2, $3, $4, true, '{}', $5)`,
        [ws.workspaceId, s.externalAccountId, s.topic, `${run}:${s.dedupeKey}`, JSON.stringify(s.slice)],
      );
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await q(`select status, read_count from wa_group_messages where id = $1`, [messageId]))[0]).toEqual({ status: 'read', read_count: 2 });
    const a = (await waGroupAnalytics(pool, as(), groupId))!;
    expect(a.totals).toMatchObject({ joins: 2, posts: 1, memberMessages: 1, clicks: 1 });
    expect(a.members.at(-1)!.members).toBe(2);
  });

  it('removing a member and join approvals go through the API and the record', async () => {
    const d = (await getWaGroup(pool, as(), groupId))!;
    const ravi = d.members.find((m) => m.status === 'member' && !m.contactId)!;
    await removeWaGroupMember(pool, as(), groupId, ravi.id);
    await runWaGroupOps(pool, ws.workspaceId, deps);
    const after = (await getWaGroup(pool, as(), groupId))!;
    expect(after.members.find((m) => m.id === ravi.id)!.status).toBe('removed');
    expect(after.events[0]).toMatchObject({ kind: 'removed', initiatedBy: 'business' });

    await simulateWaGroupEvent(pool, as(), groupId, { kind: 'request', phone: phone(3), name: 'Neha' });
    const req = (await getWaGroup(pool, as(), groupId))!.members.find((m) => m.status === 'requested')!;
    await decideWaGroupJoin(pool, as(), groupId, req.id, 'approve');
    await runWaGroupOps(pool, ws.workspaceId, deps);
    expect((await getWaGroup(pool, as(), groupId))!.members.find((m) => m.id === req.id)!.status).toBe('member');
    const kinds = (await q<{ kind: string }>(`select kind from wa_group_events where participant_id = $1 order by occurred_at, created_at`, [req.id])).map((x) => x.kind);
    expect(kinds).toEqual(['join_requested', 'join_approved', 'joined']);

    const before = (await getWaGroup(pool, as(), groupId))!.group.inviteLink;
    await resetWaGroupInvite(pool, as(), groupId);
    await runWaGroupOps(pool, ws.workspaceId, deps);
    expect((await getWaGroup(pool, as(), groupId))!.group.inviteLink).not.toBe(before);
  });

  it('invites only consented contacts and skips the rest with reasons', async () => {
    const draft = emptyDraft('vip_group_invite', 'marketing', 'en');
    draft.body = 'Hi {{1}}, join our VIP group: {{2}} See you there!';
    draft.variables = { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' }, 'body.2': { sample: 'invite link', binding: 'static', fallback: 'invite link' } };
    const { id: tid } = await createTemplate(pool, as(), { name: 'vip_group_invite', category: 'marketing', language: 'en' });
    await saveTemplate(pool, as(), tid, draft);
    await submitTemplate(pool, as(), tid, accountId, async () => ({ externalTemplateId: `x_${tid}`, status: 'APPROVED' }));
    const yes = (await upsertContact(pool, hasher, as(), { firstName: 'Kiran', phone: phone(10), source: 'manual' })).contactId;
    const no = (await upsertContact(pool, hasher, as(), { firstName: 'Mohit', phone: phone(11), source: 'manual' })).contactId;
    await pool.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type)
       values ($1, $2, 'whatsapp', 'marketing', 'grant', 'v1', 'admin', 'system')`,
      [ws.workspaceId, yes],
    );
    await expect(inviteToWaGroup(pool, as('marketer'), groupId, { templateId: tid, contactIds: [yes] })).resolves.toBeDefined();
    const r = await inviteToWaGroup(pool, as(), groupId, { templateId: tid, contactIds: [yes, no] });
    // `yes` was invited a moment ago by the marketer: skipped as invited recently; `no` has no consent.
    expect(r).toMatchObject({ queued: 0, skipped: { invited_recently: 1, no_consent: 1 } });
    const msg = (await q<{ rendered: { components: Array<{ parameters: Array<{ text: string }> }> }; purpose: string }>(
      `select rendered, purpose from messages where contact_id = $1 and template_id = $2`,
      [yes, tid],
    ))[0]!;
    expect(msg.purpose).toBe('marketing');
    expect(msg.rendered.components[0]!.parameters.map((p) => p.text)).toEqual(['Kiran', expect.stringMatching(/^https:\/\/chat\.whatsapp\.com\//)]);
    await expect(inviteToWaGroup(pool, as('support'), groupId, { templateId: tid, contactIds: [yes] })).rejects.toThrow();
  });

  it('group posts count toward the bill and limits: estimate, standing, caps, charge from deliveries, spend', async () => {
    const draft = emptyDraft('vip_drop', 'marketing', 'en');
    draft.body = 'The new drop is live for members. Shop before it sells out!';
    const { id: tid } = await createTemplate(pool, as(), { name: 'vip_drop', category: 'marketing', language: 'en' });
    await saveTemplate(pool, as(), tid, draft);
    await submitTemplate(pool, as(), tid, accountId, async () => ({ externalTemplateId: `x_${tid}`, status: 'APPROVED' }));

    // The form shows what a post costs: members × the marketing rate.
    const d = (await getWaGroup(pool, as(), groupId))!;
    const members = d.postCost.members;
    expect(members).toBeGreaterThan(0);
    const est = d.postCost.estimates.group_marketing;
    expect(est.totalMinor).toBe(Math.round(0.8631 * members * 100));
    expect(est.line).toBe(`About ₹${(est.totalMinor / 100).toFixed(2)} to send to ${members} member${members === 1 ? '' : 's'}`);

    // Marketing is paused while the plan is unpaid; same rule as campaigns.
    await pool.query(`update subscriptions set billing_hold = 'marketing' where workspace_id = $1`, [ws.workspaceId]);
    await expect(postToWaGroup(pool, as(), groupId, { type: 'template', templateId: tid })).rejects.toThrow(/Marketing is paused/);
    await pool.query(`update subscriptions set billing_hold = 'none' where workspace_id = $1`, [ws.workspaceId]);

    // One marketing post a day per customer: the second is refused.
    await pool.query(`update messaging_policies set freq_caps = '{"marketing":{"whatsapp":{"max":1,"per":"P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
    const post = await postToWaGroup(pool, as(), groupId, { type: 'template', templateId: tid });
    expect(post).toMatchObject({ members, estimateMinor: est.totalMinor });
    await expect(postToWaGroup(pool, as(), groupId, { type: 'template', templateId: tid })).rejects.toThrow(/already got 1 marketing post today/);
    expect((await q(`select 1 from message_charges where message_id = $1 and source = 'estimate' and pricing_category = 'group_marketing'`, [post.messageId]))).toHaveLength(1);

    // Sent: charged for the members it reached, recorded as a message charge (not a wallet debit).
    await runWaGroupOps(pool, ws.workspaceId, deps);
    const row = (await q<{ charge_minor: string; provider_message_id: string; delivered_count: number }>(`select charge_minor::text, provider_message_id, delivered_count from wa_group_messages where id = $1`, [post.messageId]))[0]!;
    expect(Number(row.charge_minor)).toBe(Math.round(0.8631 * row.delivered_count * 100));
    const charge = (await q<{ amount: string; billing_mode: string }>(`select amount::text, billing_mode from message_charges where message_id = $1 and source = 'provider_reported'`, [post.messageId]))[0]!;
    expect(charge.billing_mode).toBe('merchant_direct_meta');
    expect(Math.round(Number(charge.amount) * 100)).toBe(Number(row.charge_minor));
    expect(await q(`select 1 from wallet_ledger where workspace_id = $1`, [ws.workspaceId])).toHaveLength(0);

    // Meta's pricing object on the delivered webhook is kept; free (customer service) zeroes the charge.
    const payload = (pricing: object) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: 'x', changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'sandbox' }, statuses: [{ id: row.provider_message_id, status: 'delivered', recipient_type: 'group', recipient_id: 'g', timestamp: String(Math.floor(Date.now() / 1000)), pricing }] } }] }],
    });
    for (const s of routeMetaWebhook(payload({ billable: true, pricing_model: 'PMP', type: 'regular', category: 'group_marketing' })))
      await pool.query(
        `insert into inbound_events (workspace_id, provider, external_account_id, topic, dedupe_key, signature_valid, headers, payload)
         values ($1, 'meta_whatsapp', $2, $3, $4, true, '{}', $5)`,
        [ws.workspaceId, s.externalAccountId, s.topic, `${run}:bill:${s.dedupeKey}`, JSON.stringify(s.slice)],
      );
    await processWhatsAppEvents(pool, ws.workspaceId);
    expect((await q(`select billable, pricing_type from wa_group_messages where id = $1`, [post.messageId]))[0]).toEqual({ billable: true, pricing_type: 'regular' });

    // This month's spend includes it, and its deliveries count as monthly messages.
    const bill = await billingOverview(pool, as());
    // Two posts this month: the free-form one earlier (free within the service tier) and this one.
    expect(bill.spend.groups).toMatchObject({ posts: 2, amountMinor: Number(row.charge_minor) });
    expect(bill.spend.groups.deliveries).toBeGreaterThanOrEqual(row.delivered_count);
    expect(bill.spend.metaEstimateMinor).toBeGreaterThanOrEqual(Number(row.charge_minor));
    expect(bill.usage.mmh).toBeGreaterThanOrEqual(row.delivered_count);

    // The post counts toward a member's own 1:1 marketing cap.
    const member = (await q<{ id: string; phone_e164: string }>(`select id, phone_e164 from wa_group_participants where group_id = $1 and status = 'member' and phone_e164 is not null limit 1`, [groupId]))[0]!;
    const cid = (await upsertContact(pool, hasher, as(), { firstName: 'Member', phone: member.phone_e164, source: 'manual' })).contactId!;
    await pool.query(`update wa_group_participants set contact_id = $2 where id = $1`, [member.id, cid]);
    expect((await q(groupMarketingForContactSql('$1'), [cid])).length).toBe(1);
    await pool.query(`update messaging_policies set freq_caps = '{"marketing":{"whatsapp":{"max":2,"per":"P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
  });

  it('deleting the group ends it', async () => {
    await deleteWaGroup(pool, as(), groupId);
    await runWaGroupOps(pool, ws.workspaceId, deps);
    expect(await getWaGroup(pool, as(), groupId)).toBeNull();
    expect((await q<{ status: string }>(`select status from wa_groups where id = $1`, [groupId]))[0]!.status).toBe('deleted');
  });
});
