import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { DEFAULT_CALLING_SETTINGS, DEFAULT_VOICE_AGENT_SETTINGS, WEEK_DAYS, type VoiceAgentSettings } from '@nudgely/core';
import type { VoiceBrain, VoicePipeline, WhatsAppProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  billingOverview,
  CredentialVault,
  IdentityHasher,
  VoiceAgentError,
  addSandboxWhatsApp,
  contactTimeline,
  createPool,
  createWorkspace,
  endTestVoiceCall,
  getVoiceAgentSettings,
  handleVoiceEvent,
  handleVoiceTurn,
  planVoiceCalls,
  runVoiceAgent,
  runVoiceSampleScript,
  saveCallingSettings,
  saveVoiceAgentSettings,
  simulateCustomerAnswer,
  simulateCustomerHangUp,
  simulateInboundCall,
  startTestVoiceCall,
  testVoiceTurn,
  upsertContact,
  voiceAgentOverview,
  voiceSessionDetail,
  voiceSessionToken,
  workspacesWithVoiceWork,
  type Membership,
  type VoiceDeps,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const sdp = (kind: 'offer' | 'answer') =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`, 'a=fingerprint:sha-256 AA:BB:CC', 'a=rtpmap:111 opus/48000/2', ''].join('\r\n');

function fakeProvider() {
  const calls: Array<{ op: string; input?: Record<string, unknown> }> = [];
  let n = 0;
  const p = {
    updateCallingSettings: async () => undefined,
    getCallPermission: async () => ({ status: 'no_permission' as const, expiresAt: null, canRequest: true, canCall: false, requestLimitResetsAt: null, callLimitResetsAt: null }),
    callAction: async (_ctx: unknown, input: Record<string, unknown>) => {
      calls.push({ op: String(input.action), input });
    },
    startCall: async (_ctx: unknown, input: Record<string, unknown>) => {
      calls.push({ op: 'start', input });
      return { callId: `wacid.ai${++n}.${randomUUID()}` };
    },
  } as unknown as WhatsAppProvider;
  return { providers: () => p, calls };
}

describe.skipIf(!url)('AI voice agent against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `voice-owner-${run}@example.test` };
  const support = { id: randomUUID(), email: `voice-support-${run}@example.test` };
  let ws: Membership;
  let storeId = '';
  const as = (role: Membership['role'] = 'owner', userId = owner.id) => ({ workspaceId: ws.workspaceId, userId, role });
  const fake = fakeProvider();
  // Stand-ins for the sandbox adapters (packages/adapters tests cover those).
  const pipelineCalls: string[] = [];
  const pipeline: VoicePipeline = {
    name: 'sandbox',
    startSession: async (x) => {
      pipelineCalls.push(`start:${x.direction}`);
      return x.direction === 'inbound' ? { externalId: `px.${x.sessionId}`, answerSdp: sdp('answer') } : { externalId: `px.${x.sessionId}`, offerSdp: sdp('offer') };
    },
    acceptAnswer: async (id) => {
      pipelineCalls.push(`answer:${id}`);
    },
    endSession: async (id) => {
      pipelineCalls.push(`end:${id}`);
    },
  };
  const brain: VoiceBrain = {
    name: 'scripted',
    respond: async (req) => {
      const last = req.transcript.at(-1)?.text ?? '';
      const confirm = /confirm/i.test(last) && req.facts.codOpen;
      return {
        output: { say: confirm ? '' : 'Okay.', language: 'en', action: confirm ? 'confirm_cod' : 'none', address: '', reason: '', end_call: false },
        model: 'scripted',
        usage: { input: 1, output: 1, cached: 0 },
      };
    },
  };
  // A Tuesday, 11:00 IST: inside default calling hours.
  const deps = (): VoiceDeps => ({
    vault,
    providers: fake.providers,
    pipelineFor: () => pipeline,
    brain,
    baseUrl: 'https://app.example',
    secret: 'test-secret',
    ratePerMinute: 6,
    now: () => new Date('2026-12-29T05:30:00Z'),
  });
  const q = async <T,>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
  const base = String(Date.now()).slice(-6);
  const phone = (i: number) => `+9197${base}${i}${i}`;
  const settings = (patch: Partial<VoiceAgentSettings> = {}): VoiceAgentSettings => ({
    ...structuredClone(DEFAULT_VOICE_AGENT_SETTINGS),
    enabled: true,
    outbound: { days: [...WEEK_DAYS], start: '09:00', end: '21:00' },
    ...patch,
  });
  async function contact(i: number, name: string) {
    return (await upsertContact(pool, hasher, as(), { firstName: name, phone: phone(i), source: 'manual' })).contactId!;
  }
  async function codOrder(contactId: string, ext: string) {
    return (
      await q<{ id: string }>(
        `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, total, currency, payment_method, cod_status, placed_at)
         values ($1, $2, $3, $4, $5, 1299, 'INR', 'cod', 'pending_confirmation', now()) returning id`,
        [ws.workspaceId, storeId, `${run}-${ext}`, `#${ext}`, contactId],
      )
    )[0]!.id;
  }

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, $3), ($4, $5, $6)', [owner.id, owner.email, 'Owner', support.id, support.email, 'Sana']);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `voice-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'support', 'active')`, [ws.workspaceId, support.id]);
    await addSandboxWhatsApp(pool, as());
    await saveCallingSettings(pool, vault, as(), { ...DEFAULT_CALLING_SETTINGS, enabled: true }, fake.providers);
    storeId = (
      await q<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [
        ws.workspaceId, `s-${run}`, `${run}.myshopify.com`,
      ])
    )[0]!.id;
    const w = await q<{ id: string }>(`insert into wallets (workspace_id) values ($1) on conflict (workspace_id) do update set updated_at = now() returning id`, [ws.workspaceId]);
    await pool.query(
      `insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, idempotency_key, description) values ($1, $2, 'adjustment', 500, $3, 'test credit')`,
      [ws.workspaceId, w[0]!.id, `seed:${run}`],
    );
    await pool.query(`insert into ai_knowledge (workspace_id, kind, title, content) values ($1, 'faq', 'Returns', 'Returns are free within 7 days.')`, [ws.workspaceId]).catch(() => undefined);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('settings: off by default, validated, owners and admins only, audited', async () => {
    expect((await getVoiceAgentSettings(pool, as())).settings.enabled).toBe(false);
    await expect(saveVoiceAgentSettings(pool, as('support', support.id), settings())).rejects.toThrow();
    await expect(saveVoiceAgentSettings(pool, as(), { ...settings(), maxCallSeconds: 5 })).rejects.toBeInstanceOf(VoiceAgentError);
    await saveVoiceAgentSettings(pool, as(), settings({ inbound: { mode: 'always', ringSeconds: 20 } }));
    expect((await getVoiceAgentSettings(pool, as())).settings.inbound.mode).toBe('always');
    expect(await q(`select 1 from audit_logs where workspace_id = $1 and action = 'voice_agent.settings_updated'`, [ws.workspaceId])).toHaveLength(1);
  });

  it('browser test call: disclosure first, yes confirms (in test only), nothing charged', async () => {
    const t = await startTestVoiceCall(pool, as(), { purpose: 'cod_confirmation', language: 'hinglish' });
    expect(t.opening).toMatch(/^Yeh call ek AI assistant handle kar raha hai\./);
    expect(t.opening).toContain('#TEST-1042');
    const r = await testVoiceTurn(pool, deps(), as(), t.sessionId, 'Haan ji, confirm kar do');
    expect(r.action).toMatch(/confirm_cod \(test: nothing changed\)/);
    expect(r.end).toBe(true);
    // Another user cannot drive this test call.
    expect((await testVoiceTurn(pool, deps(), as('support', support.id), t.sessionId, 'hello')).say).toBe('');
    const end = await endTestVoiceCall(pool, as(), t.sessionId);
    expect(end?.outcome).toBe('confirmed');
    const row = (await q<{ charge_inr: string; mode: string }>(`select charge_inr::text, mode from voice_sessions where id = $1`, [t.sessionId]))[0]!;
    expect(row).toMatchObject({ mode: 'test', charge_inr: '0.0000' });
  });

  it('sample script: a card number is refused and never stored', async () => {
    const r = await runVoiceSampleScript(pool, deps(), as(), 'payment_guard');
    expect(r.turns[0]!.agent).toMatch(/don’t share card numbers/);
    const t = await q<{ transcript: unknown }>(`select transcript from voice_sessions where workspace_id = $1 and mode = 'test' order by created_at desc limit 1`, [ws.workspaceId]);
    expect(JSON.stringify(t[0]!.transcript)).not.toContain('4111');
    expect(JSON.stringify(t[0]!.transcript)).toContain('[payment details removed]');
  });

  it('inbound: the agent picks up, confirms the COD order on a clear yes, then bills and summarises', async () => {
    const c = await contact(1, 'Meera');
    const orderId = await codOrder(c, `V${run}1`);
    const { id: callId } = await simulateInboundCall(pool, as(), { phone: phone(1), name: 'Meera', offerSdp: sdp('offer') });
    expect(await workspacesWithVoiceWork(pool)).toContain(ws.workspaceId);
    const r1 = await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect(r1.pickedUp).toBe(1);
    expect(fake.calls.at(-1)).toMatchObject({ op: 'accept' });
    const call = (await q<{ status: string; handled_by: string; voice_session_id: string }>(`select status, handled_by, voice_session_id from calls where id = $1`, [callId]))[0]!;
    expect(call).toMatchObject({ status: 'answered', handled_by: 'ai' });
    const sessionId = call.voice_session_id;
    const s = (await q<{ order_id: string; status: string; transcript: Array<{ text: string }> }>(`select order_id, status, transcript from voice_sessions where id = $1`, [sessionId]))[0]!;
    expect(s).toMatchObject({ order_id: orderId, status: 'live' });
    expect(s.transcript[0]!.text).toMatch(/AI assistant/);

    const token = voiceSessionToken('test-secret', ws.workspaceId, sessionId);
    expect(await handleVoiceTurn(pool, deps(), `${token}x`, 'hello')).toBeNull();
    const t1 = await handleVoiceTurn(pool, deps(), token, 'please confirm my order');
    expect(t1!.say).toMatch(/confirm order #V/); // asks first
    expect((await q<{ cod_status: string }>(`select cod_status::text from orders where id = $1`, [orderId]))[0]!.cod_status).toBe('pending_confirmation');
    const t2 = await handleVoiceTurn(pool, deps(), token, 'yes');
    expect(t2!.say).toMatch(/is confirmed/);
    expect((await q<{ cod_status: string; tags: string[] }>(`select cod_status::text, tags from orders where id = $1`, [orderId]))[0]).toMatchObject({ cod_status: 'confirmed', tags: ['cod_confirmed'] });
    expect((await q(`select 1 from cod_confirmations where order_id = $1 and state = 'confirmed' and actor = 'contact'`, [orderId]))).toHaveLength(1);

    await pool.query(`update calls set answered_at = now() - interval '61 seconds' where id = $1`, [callId]);
    await simulateCustomerHangUp(pool, as(), callId);
    const r2 = await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect(r2.finalized).toBe(1);
    const done = (await q<{ outcome: string; billed_seconds: number; charge_inr: string; summary: string }>(`select outcome, billed_seconds, charge_inr::text, summary from voice_sessions where id = $1`, [sessionId]))[0]!;
    expect(done.outcome).toBe('confirmed');
    expect(done.billed_seconds).toBeGreaterThanOrEqual(60);
    expect(Number(done.charge_inr)).toBeGreaterThan(0);
    expect(done.summary).toMatch(/the customer confirmed order #V/);
    expect((await q<{ ai_outcome: string }>(`select ai_outcome from calls where id = $1`, [callId]))[0]!.ai_outcome).toBe('confirmed');
    const ledger = await q<{ amount: string; entry_type: string; description: string }>(
      `select amount::text, entry_type, description from wallet_ledger where workspace_id = $1 and idempotency_key = $2`,
      [ws.workspaceId, `voice:${sessionId}`],
    );
    expect(Number(ledger[0]!.amount)).toBe(-Number(done.charge_inr));
    // Its own wallet entry type (111), not a generic adjustment.
    expect(ledger[0]!.entry_type).toBe('voice_minutes');
    expect(ledger[0]!.description).toMatch(/AI voice agent call, [\d.]+ min/);
    // Wallet statement and this month's spend name it plainly, with its GST (paid on top-ups).
    const bill = await billingOverview(pool, as());
    expect(bill.wallet.entries.find((x) => x.type === 'voice_minutes')!.label).toMatch(/^AI voice agent minutes · [\d.]+ min$/);
    const chargeMinor = Math.round(Number(done.charge_inr) * 100);
    expect(bill.spend.voice).toMatchObject({ calls: 1, amountMinor: chargeMinor, gstMinor: Math.round(chargeMinor * 0.18) });
    expect(bill.spend.voice.minutes).toBeGreaterThanOrEqual(1);
    // Not a Nudgely invoice line (its GST was invoiced on the top-up), so never counted twice.
    expect(bill.spend.nudgelyTaxableMinor).toBe(0);
    // Running again never charges twice.
    await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect(await q(`select 1 from wallet_ledger where idempotency_key = $1`, [`voice:${sessionId}`])).toHaveLength(1);

    const tl = await contactTimeline(pool, as(), c);
    expect(tl.items.find((x) => x.kind === 'voice_call')).toMatchObject({ outcome: 'confirmed' });
    const detail = await voiceSessionDetail(pool, as(), sessionId);
    expect(detail.transcript?.length).toBeGreaterThan(2);
  });

  it('outbound COD call: planned, checked, dialled, relayed; hand-over creates an inbox task', async () => {
    await saveVoiceAgentSettings(pool, as(), settings({ inbound: { mode: 'off', ringSeconds: 20 }, purposes: { ...DEFAULT_VOICE_AGENT_SETTINGS.purposes, cod_confirmation: { enabled: true, waitHours: 4 } } }));
    const ok = await contact(2, 'Asha');
    const noPerm = await contact(3, 'Kabir');
    const o1 = await codOrder(ok, `V${run}2`);
    const o2 = await codOrder(noPerm, `V${run}3`);
    for (const [o, c] of [[o1, ok], [o2, noPerm]])
      await pool.query(
        `insert into cod_confirmations (workspace_id, order_id, contact_id, state, state_changed_at) values ($1, $2, $3, 'sent', now() - interval '6 hours')`,
        [ws.workspaceId, o, c],
      );
    await pool.query(
      `insert into call_permissions (workspace_id, contact_id, status, expires_at, source) values ($1, $2, 'temporary', now() + interval '3 days', 'reply')`,
      [ws.workspaceId, ok],
    );
    expect(await planVoiceCalls(pool, ws.workspaceId)).toBe(2);
    expect(await planVoiceCalls(pool, ws.workspaceId)).toBe(0); // once per order

    const r = await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect(r).toMatchObject({ dialled: 1, skipped: 1 });
    expect((await q<{ skip_reason: string }>(`select skip_reason from voice_sessions where order_id = $1`, [o2]))[0]!.skip_reason).toBe('no_permission');
    const start = fake.calls.filter((x) => x.op === 'start').at(-1)!;
    expect(start.input!.to).toBe(phone(2));
    expect(String(start.input!.opaque)).toMatch(/^voice:/);
    expect(start.input!.recording).toBeUndefined();

    const s = (await q<{ id: string; call_id: string; status: string }>(`select id, call_id, status from voice_sessions where order_id = $1`, [o1]))[0]!;
    expect(s.status).toBe('dialing');
    await simulateCustomerAnswer(pool, as(), s.call_id, sdp('answer'));
    await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect((await q<{ status: string }>(`select status from voice_sessions where id = $1`, [s.id]))[0]!.status).toBe('live');

    const token = voiceSessionToken('test-secret', ws.workspaceId, s.id);
    const t = await handleVoiceTurn(pool, deps(), token, 'Mujhe kisi insaan se baat karni hai');
    expect(t!.end).toBe(true);
    expect(await q(`select 1 from notifications where workspace_id = $1 and type = 'voice_handoff'`, [ws.workspaceId])).not.toHaveLength(0);
    expect(await q(`select 1 from conversation_notes where contact_id = $1 and body like 'AI voice call handed%'`, [ok])).toHaveLength(1);
    // After the call ends (gateway event), the session closes as a hand-over.
    expect(await handleVoiceEvent(pool, { secret: 'test-secret' }, token, { type: 'ended', durationSeconds: 30 })).toBe(true);
    await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect((await q<{ outcome: string }>(`select outcome from voice_sessions where id = $1`, [s.id]))[0]!.outcome).toBe('handover');
  });

  it('the daily cap counts only calls the agent places; answering a customer is never capped', async () => {
    // One call placed today (the COD call above) uses up a cap of 1 ...
    await saveVoiceAgentSettings(pool, as(), settings({ dailyCap: 1, inbound: { mode: 'always', ringSeconds: 20 } }));
    const before = await voiceAgentOverview(pool, as());
    expect(before.today).toBe(1);
    // ... yet a customer calling in is still answered.
    const { id: callId } = await simulateInboundCall(pool, as(), { phone: phone(4), name: 'Ravi', offerSdp: sdp('offer') });
    const r = await runVoiceAgent(pool, deps(), ws.workspaceId);
    expect(r.pickedUp).toBe(1);
    expect((await q<{ handled_by: string }>(`select handled_by from calls where id = $1`, [callId]))[0]!.handled_by).toBe('ai');
    const after = await voiceAgentOverview(pool, as());
    expect(after.today).toBe(1); // answered calls do not count toward the cap
    expect(after.answeredToday).toBe(before.answeredToday + 1);
  });

  it('overview counts and tenant hygiene', async () => {
    const o = await voiceAgentOverview(pool, as());
    expect(o.last30.placed).toBe(1);
    expect(o.last30.answeredCustomer).toBeGreaterThanOrEqual(1);
    expect(o.calling).toMatchObject({ connected: true, enabled: true, sandbox: true });
    expect(o.recent.length).toBeGreaterThanOrEqual(3);
    expect(o.last30.confirmed).toBe(1);
    const h = await q<{ table_name: string }>(`select * from app.tenant_hygiene_report()`);
    expect(h.filter((x) => JSON.stringify(x).includes('voice'))).toEqual([]);
  });
});
