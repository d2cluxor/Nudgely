import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { DEFAULT_CALLING_SETTINGS, routeMetaWebhook } from '@nudgely/core';
import { ProviderError, type WhatsAppProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CallError,
  CredentialVault,
  IdentityHasher,
  addSandboxWhatsApp,
  answerCall,
  callState,
  connectMetaWhatsApp,
  contactCallAccess,
  contactCalls,
  createPool,
  createTemplate,
  createWorkspace,
  declineCall,
  dispatchDomainEvents,
  getCallingSetup,
  hangUpCall,
  incomingCalls,
  installPlaybook,
  listCalls,
  playbookSetup,
  processInboundMessage,
  processPendingCallEvents,
  processWhatsAppEvents,
  requestCallPermission,
  saveCallingSettings,
  saveTemplate,
  setJourneyStatus,
  simulateCustomerAnswer,
  simulateCustomerHangUp,
  simulateInboundCall,
  simulatePermissionReply,
  startCall,
  starterTemplates,
  submitTemplate,
  testPhoneCalls,
  upsertContact,
  withRole,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const sdp = (kind: 'offer' | 'answer') =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`, 'a=fingerprint:sha-256 AA:BB:CC', 'a=rtpmap:111 opus/48000/2', ''].join('\r\n');

/** A provider that records what was sent to "Meta". */
function fakeProvider(opts: { failSettings?: boolean; failAccept?: boolean } = {}) {
  const calls: Array<{ op: string; input?: unknown }> = [];
  let n = 0;
  const p = {
    updateCallingSettings: async (_ctx: unknown, body: unknown) => {
      calls.push({ op: 'settings', input: body });
      if (opts.failSettings) throw new ProviderError('bad_request', false, '138015');
    },
    getCallPermission: async () => ({ status: 'no_permission' as const, expiresAt: null, canRequest: true, canCall: false, requestLimitResetsAt: null, callLimitResetsAt: null }),
    callAction: async (_ctx: unknown, input: { action: string }) => {
      calls.push({ op: input.action, input });
      if (opts.failAccept && input.action === 'accept') throw new ProviderError('bad_request', false, '138004');
    },
    startCall: async (_ctx: unknown, input: unknown) => {
      calls.push({ op: 'start', input });
      return { callId: `wacid.out${++n}.${randomUUID()}` };
    },
  } as unknown as WhatsAppProvider;
  return { providers: () => p, calls };
}

describe.skipIf(!url)('WhatsApp calling against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `calls-owner-${run}@example.test` };
  const agent2 = { id: randomUUID(), email: `calls-agent-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const phone = `+9198${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner', userId = owner.id) => ({ workspaceId: ws.workspaceId, userId, role });
  const fake = fakeProvider();
  const q = async <T,>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, $3), ($4, $5, $6)', [owner.id, owner.email, 'Owner', agent2.id, agent2.email, 'Ravi']);
    ws = await createWorkspace(pool, owner.id, { name: 'Call Co', slug: `calls-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'support', 'active')`, [ws.workspaceId, agent2.id]);
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Meera', phone, source: 'manual' })).contactId!;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('settings: off by default, validated, managers only, pushed to the provider', async () => {
    const setup = await getCallingSetup(pool, as());
    expect(setup).toMatchObject({ accountId, status: 'off', provider: 'sandbox', limitOk: true });
    await expect(saveCallingSettings(pool, vault, as('support'), { ...DEFAULT_CALLING_SETTINGS, enabled: true }, fake.providers)).rejects.toThrow();
    await expect(
      saveCallingSettings(pool, vault, as(), { ...DEFAULT_CALLING_SETTINGS, enabled: true, hours: { ...DEFAULT_CALLING_SETTINGS.hours, timezone: 'Mars/Base' } }, fake.providers),
    ).rejects.toBeInstanceOf(CallError);
    const failing = fakeProvider({ failSettings: true });
    await expect(saveCallingSettings(pool, vault, as(), { ...DEFAULT_CALLING_SETTINGS, enabled: true }, failing.providers)).rejects.toMatchObject({ code: 'provider' });
    expect((await getCallingSetup(pool, as()))).toMatchObject({ status: 'failed' });
    expect((await getCallingSetup(pool, as()))!.error).toMatch(/2,000/);
    // Calling off: the test phone refuses.
    await expect(simulateInboundCall(pool, as(), { phone, offerSdp: sdp('offer') })).rejects.toMatchObject({ code: 'not_enabled' });

    const ok = await saveCallingSettings(pool, vault, as(), { ...DEFAULT_CALLING_SETTINGS, enabled: true }, fake.providers);
    expect(ok).toMatchObject({ status: 'on', error: null });
    expect(fake.calls.at(-1)).toMatchObject({ op: 'settings', input: { calling: { status: 'ENABLED' } } });
  });

  it('an inbound call rings, the first agent answers, the second is told it is taken', async () => {
    await expect(simulateInboundCall(pool, as(), { phone, offerSdp: 'nonsense' })).rejects.toMatchObject({ code: 'invalid' });
    const { id } = await simulateInboundCall(pool, as(), { phone, name: 'Meera', offerSdp: sdp('offer') });
    const ringing = await incomingCalls(pool, as('support', agent2.id));
    expect(ringing).toHaveLength(1);
    expect(ringing[0]).toMatchObject({ id, contactId, direction: 'inbound', status: 'ringing' });
    expect(ringing[0]!.offerSdp).toContain('m=audio');
    expect(await q(`select kind from push_events where workspace_id = $1 and kind = 'call'`, [ws.workspaceId])).toHaveLength(1);

    await expect(answerCall(pool, vault, as(), id, 'bad', fake.providers)).rejects.toMatchObject({ code: 'invalid' });
    await answerCall(pool, vault, as(), id, sdp('answer'), fake.providers);
    expect(fake.calls.at(-1)).toMatchObject({ op: 'accept' });
    await expect(answerCall(pool, vault, as('support', agent2.id), id, sdp('answer'), fake.providers)).rejects.toMatchObject({ code: 'busy' });
    expect(await incomingCalls(pool, as())).toHaveLength(0);
    // The test phone sees the agent's answer.
    const tp = await testPhoneCalls(pool, as());
    expect(tp.find((c) => c.id === id)).toMatchObject({ status: 'answered' });
    expect(tp.find((c) => c.id === id)!.answerSdp).toContain('a=setup:active');
    // Calling in lets the team call them back for 7 days (callback permission on by default).
    expect((await q<{ status: string; source: string }>(`select status, source from call_permissions where contact_id = $1`, [contactId]))[0]).toEqual({ status: 'temporary', source: 'call' });

    await pool.query(`update calls set answered_at = now() - interval '95 seconds' where id = $1`, [id]);
    await simulateCustomerHangUp(pool, as(), id);
    const done = await callState(pool, as(), id);
    expect(done).toMatchObject({ status: 'completed', agentName: 'Owner', costInr: null });
    expect(done.durationSeconds).toBeGreaterThanOrEqual(94);
    expect((await q<{ offer_sdp: string | null }>(`select offer_sdp from calls where id = $1`, [id]))[0]!.offer_sdp).toBeNull();
  });

  it('a call nobody answers becomes missed, and the missed-call playbook messages them', async () => {
    const draft = starterTemplates('https://go.nudgely.test')['missed_call_followup']!;
    const { id: tid } = await createTemplate(pool, as(), { name: 'missed_call_followup', category: draft.category, language: 'en' });
    await saveTemplate(pool, as(), tid, draft);
    await submitTemplate(pool, as(), tid, accountId, async () => ({ externalTemplateId: `x_${tid}`, status: 'APPROVED' }));
    const setup = await playbookSetup(pool, as(), 'missed_call_followup');
    const jid = await installPlaybook(pool, as(), 'missed_call_followup', { templates: Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? ''])) });
    await setJourneyStatus(pool, as(), jid, 'active');

    const { id } = await simulateInboundCall(pool, as(), { phone, offerSdp: sdp('offer') });
    await pool.query(`update calls set ringing_at = now() - interval '2 minutes' where id = $1`, [id]);
    expect(await incomingCalls(pool, as())).toHaveLength(0);
    expect((await callState(pool, as(), id)).status).toBe('missed');
    const ev = await q<{ contact_id: string }>(`select contact_id from domain_events where workspace_id = $1 and event_type = 'call.missed'`, [ws.workspaceId]);
    expect(ev).toEqual([{ contact_id: contactId }]);
    const r = await dispatchDomainEvents(pool, ws.workspaceId);
    expect(r.enrolled).toBe(1);

    // Declined by the team counts as missed too, but the daily cooldown keeps it to one message.
    const second = await simulateInboundCall(pool, as(), { phone, offerSdp: sdp('offer') });
    await declineCall(pool, vault, as(), second.id, fake.providers);
    expect(fake.calls.at(-1)).toMatchObject({ op: 'reject' });
    expect((await callState(pool, as(), second.id)).status).toBe('rejected');
    await declineCall(pool, vault, as(), second.id, fake.providers); // already over: no-op
  });

  it('outbound: needs permission, asks within the window (limits), then calls', async () => {
    await pool.query(`delete from call_permissions where contact_id = $1`, [contactId]);
    let access = await contactCallAccess(pool, vault, as(), contactId, fake.providers);
    expect(access).toMatchObject({ enabled: true, status: 'no_permission', canCall: false, canRequest: false });
    expect(access.reason).toMatch(/24 hours/);
    await expect(startCall(pool, vault, as(), contactId, sdp('offer'), fake.providers)).rejects.toMatchObject({ code: 'no_permission' });
    await expect(requestCallPermission(pool, as(), contactId)).rejects.toMatchObject({ code: 'invalid' });

    // The customer writes: the window opens and we may ask once.
    await processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'text', text: 'Can you call me?', payload: null, receivedAt: new Date() });
    access = await contactCallAccess(pool, vault, as(), contactId, fake.providers);
    expect(access.canRequest).toBe(true);
    await requestCallPermission(pool, as(), contactId);
    const req = await q<{ kind: string }>(`select rendered->'interactive'->>'kind' kind from messages where contact_id = $1 and rendered->'interactive'->>'kind' = 'call_permission_request'`, [contactId]);
    expect(req).toHaveLength(1);
    await expect(requestCallPermission(pool, as(), contactId)).rejects.toThrow(/1 request a day/);

    await simulatePermissionReply(pool, as(), { phone, accept: true });
    access = await contactCallAccess(pool, vault, as(), contactId, fake.providers);
    expect(access).toMatchObject({ status: 'temporary', canCall: true });
    expect(access.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    const { id } = await startCall(pool, vault, as(), contactId, sdp('offer'), fake.providers);
    expect(fake.calls.at(-1)).toMatchObject({ op: 'start' });
    expect((await contactCallAccess(pool, vault, as(), contactId, fake.providers)).canCall).toBe(false); // one at a time
    const tp = (await testPhoneCalls(pool, as())).find((c) => c.id === id)!;
    expect(tp).toMatchObject({ direction: 'outbound', status: 'ringing' });
    expect(tp.offerSdp).toContain('m=audio');

    await simulateCustomerAnswer(pool, as(), id, sdp('answer'));
    const live = await callState(pool, as(), id);
    expect(live.status).toBe('answered');
    expect(live.answerSdp).toContain('a=setup:active');
    await pool.query(`update calls set answered_at = now() - interval '61 seconds' where id = $1`, [id]);
    await hangUpCall(pool, vault, as(), id, fake.providers);
    expect(fake.calls.at(-1)).toMatchObject({ op: 'terminate' });
    const over = await callState(pool, as(), id);
    expect(over.status).toBe('completed');
    expect(over.costInr).toBeGreaterThan(0.39); // 66 s in 6-second pulses at ₹0.3885/min
    expect(over.costInr).toBeLessThan(0.45);

    // Customer declines a ringing call.
    const second = await startCall(pool, vault, as(), contactId, sdp('offer'), fake.providers);
    await simulateCustomerHangUp(pool, as(), second.id);
    expect((await callState(pool, as(), second.id)).status).toBe('rejected');

    await simulatePermissionReply(pool, as(), { phone, accept: false });
    expect((await contactCallAccess(pool, vault, as(), contactId, fake.providers)).status).toBe('no_permission');
  });

  it('lists calls with a summary, per contact, and refuses roles without the inbox', async () => {
    const all = await listCalls(pool, as(), { filter: 'all' });
    expect(all.calls.length).toBe(5);
    expect(all.summary).toMatchObject({ total: 5, answered: 2, missed: 2 });
    expect(all.summary.costInr).toBeGreaterThan(0);
    expect((await listCalls(pool, as(), { filter: 'missed' })).calls.map((c) => c.status).sort()).toEqual(['missed', 'rejected']);
    expect((await listCalls(pool, as(), { filter: 'outbound' })).calls).toHaveLength(2);
    expect(await contactCalls(pool, as(), contactId)).toHaveLength(5);
    await expect(listCalls(pool, as('analyst'), { filter: 'all' })).rejects.toThrow();
  });

  it('a failed accept marks the call failed with a clear reason', async () => {
    const failing = fakeProvider({ failAccept: true });
    const { id } = await simulateInboundCall(pool, as(), { phone, offerSdp: sdp('offer') });
    await expect(answerCall(pool, vault, as(), id, sdp('answer'), failing.providers)).rejects.toMatchObject({ code: 'provider' });
    expect(await callState(pool, as(), id)).toMatchObject({ status: 'failed' });
  });
});

describe.skipIf(!url)('WhatsApp call webhooks against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `callhook-${run}@example.test` };
  const wabaId = `9${String(Date.now()).slice(-9)}1`;
  const phoneNumberId = `8${String(Date.now()).slice(-9)}2`;
  const from = `9198${String(Date.now()).slice(-8)}`;
  let ws: Membership;
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const ingest = async (field: string, value: Record<string, unknown>) => {
    const body = { object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }] };
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice)]),
      );
  };
  const ts = () => String(Math.floor(Date.now() / 1000));

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Hook Co', slug: `callhook-${run}` });
    await connectMetaWhatsApp(pool, vault, as(), { wabaId, phoneNumberId, accessToken: `EAAG${'a'.repeat(80)}`, phoneE164: '+919800000077', verifiedName: 'Hook Co' });
    await pool.query(`update channel_accounts set calling_status = 'on' where workspace_id = $1`, [ws.workspaceId]);
  });
  afterAll(() => pool.end());

  it('connect creates a ringing call and the contact; the poll picks it up at once; terminate closes it as missed', async () => {
    const callId = `wacid.${run}in`;
    await ingest('calls', {
      contacts: [{ wa_id: from, profile: { name: 'Nikhil' } }],
      calls: [{ id: callId, from, to: '919800000077', event: 'connect', direction: 'USER_INITIATED', timestamp: ts(), session: { sdp_type: 'offer', sdp: sdp('offer') } }],
    });
    const ringing = await incomingCalls(pool, as());
    expect(ringing).toHaveLength(1);
    expect(ringing[0]).toMatchObject({ contactName: 'Nikhil', phone: `+${from}` });
    const contact = (await pool.query<{ source: string }>(`select source from contacts where workspace_id = $1 and phone_e164 = $2`, [ws.workspaceId, `+${from}`])).rows[0];
    expect(contact?.source).toBe('whatsapp_call');

    // The same webhook again is a no-op.
    await ingest('calls', {
      contacts: [{ wa_id: from, profile: { name: 'Nikhil' } }],
      calls: [{ id: callId, from, to: '919800000077', event: 'connect', direction: 'USER_INITIATED', timestamp: ts(), session: { sdp_type: 'offer', sdp: sdp('offer') } }],
    });
    await ingest('calls', { calls: [{ id: callId, from, to: '919800000077', event: 'terminate', direction: 'USER_INITIATED', timestamp: ts(), status: 'Failed' }] });
    // The worker leaves fresh call webhooks to the inbox poll for a few seconds.
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).processed).toBe(0);
    expect(await incomingCalls(pool, as())).toHaveLength(0);
    const calls = await pool.query<{ status: string }>(`select status from calls where workspace_id = $1`, [ws.workspaceId]);
    expect(calls.rows).toEqual([{ status: 'missed' }]);
    expect((await pool.query(`select 1 from domain_events where workspace_id = $1 and event_type = 'call.missed'`, [ws.workspaceId])).rowCount).toBe(1);
  });

  it('permission replies from the messages webhook update the permission', async () => {
    await ingest('messages', {
      contacts: [{ wa_id: from, profile: { name: 'Nikhil' } }],
      messages: [{ id: `wamid.perm${run}`, from, timestamp: ts(), type: 'interactive', interactive: { type: 'call_permission_reply', call_permission_reply: { response: 'accept', is_permanent: true, response_source: 'user_action' } } }],
    });
    expect((await processWhatsAppEvents(pool, ws.workspaceId, 200, { hasher })).failed).toBe(0);
    const p = await pool.query<{ status: string; source: string }>(`select status, source from call_permissions where workspace_id = $1`, [ws.workspaceId]);
    expect(p.rows).toEqual([{ status: 'permanent', source: 'reply' }]);
  });
});

describe.skipIf(!url)('outbound webhooks that beat the API reply', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `callrace-${run}@example.test` };
  const wabaId = `7${String(Date.now()).slice(-9)}3`;
  const phoneNumberId = `6${String(Date.now()).slice(-9)}4`;
  const to = `9197${String(Date.now()).slice(-8)}`;
  let ws: Membership;
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  afterAll(() => pool.end());

  it('keeps an early SDP answer and applies it once the call id is known', async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Race Co', slug: `callrace-${run}` });
    await connectMetaWhatsApp(pool, vault, as(), { wabaId, phoneNumberId, accessToken: `EAAG${'a'.repeat(80)}`, phoneE164: '+919800000066', verifiedName: 'Race Co' });
    await pool.query(`update channel_accounts set calling_status = 'on' where workspace_id = $1`, [ws.workspaceId]);
    const contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Zoya', phone: `+${to}`, source: 'manual' })).contactId!;
    await pool.query(`insert into call_permissions (workspace_id, contact_id, status, source) values ($1, $2, 'permanent', 'reply')`, [ws.workspaceId, contactId]);
    const metaId = `wacid.race${run}`;
    const ingestAnswer = async () => {
      const body = { object: 'whatsapp_business_account', entry: [{ id: wabaId, changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId },
        calls: [{ id: metaId, from: '919800000066', to, event: 'connect', direction: 'BUSINESS_INITIATED', timestamp: String(Math.floor(Date.now() / 1000)), session: { sdp_type: 'answer', sdp: sdp('answer') } }] } }] }] };
      for (const s of routeMetaWebhook(body))
        await withRole(pool, 'app_ingress', (db) => db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice)]));
    };
    const provider = {
      getCallPermission: async () => ({ status: 'permanent' as const, expiresAt: null, canRequest: false, canCall: true, requestLimitResetsAt: null, callLimitResetsAt: null }),
      startCall: async () => {
        // Meta's webhook arrives and the inbox polls before the API replies.
        await ingestAnswer();
        await processPendingCallEvents(pool, ws.workspaceId);
        return { callId: metaId };
      },
    } as unknown as WhatsAppProvider;
    const { id } = await startCall(pool, vault, as(), contactId, sdp('offer'), () => provider);
    const ev = await pool.query<{ status: string; last_error: string }>(`select status::text, last_error from inbound_events where workspace_id = $1 and topic = 'calls'`, [ws.workspaceId]);
    expect(ev.rows[0]).toMatchObject({ status: 'failed', last_error: 'call not stored yet' });
    await pool.query(`update inbound_events set processed_at = now() - interval '10 seconds' where workspace_id = $1`, [ws.workspaceId]);
    const state = await callState(pool, as(), id);
    expect(state.answerSdp).toContain('a=setup:active');
  });
});
