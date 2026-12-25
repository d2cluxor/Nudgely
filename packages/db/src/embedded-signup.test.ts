import { randomBytes, randomUUID } from 'node:crypto';
import { routeMetaWebhook } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  completeEmbeddedSignup,
  coexistenceSyncsDue,
  createPool,
  createWorkspace,
  disconnectChannel,
  listChannelAccounts,
  listConversations,
  processWhatsAppEvents,
  recordSignupAbandoned,
  requestCoexistenceSync,
  sendAccount,
  withRole,
  type Membership,
  type SignupMeta,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Embedded Signup and coexistence against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const owner = { id: randomUUID(), email: `es-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  const calls: string[] = [];
  const fakeMeta = (over: Partial<SignupMeta> = {}): SignupMeta => ({
    exchangeCode: async (code) => {
      calls.push(`exchange:${code}`);
      if (code === 'old') throw new ProviderError('auth_expired', false, '100');
      return `EAAG${'t'.repeat(80)}${code}`;
    },
    subscribeWaba: async (_t, w) => void calls.push(`subscribe:${w}`),
    registerNumber: async (_t, p, pin) => {
      expect(pin).toMatch(/^\d{6}$/);
      calls.push(`register:${p}`);
    },
    wabaNumbers: async () => [
      { id: `6065${digits}`, phoneE164: '+919800000099', verifiedName: 'Other', onBizApp: false },
      { id: `7065${digits}`, phoneE164: '+919800000003', verifiedName: 'Chai App Co', onBizApp: true },
    ],
    describeNumber: async (_t, p) => ({
      phoneE164: p.startsWith("7") ? '+919800000003' : '+919800000002',
      verifiedName: p.startsWith("7") ? 'Chai App Co' : 'Chai Cloud Co',
      qualityRating: 'GREEN',
      messagingLimitTier: 'TIER_1K',
      status: 'CONNECTED',
      onBizApp: p.startsWith("7"),
    }),
    requestAppSync: async (_t, p, type) => {
      calls.push(`sync:${type}:${p}`);
      return 'requested';
    },
    ...over,
  });

  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [s.externalAccountId, s.topic, s.dedupeKey, JSON.stringify(s.slice)]),
      );
  };
  const hook = (phoneId: string, field: string, value: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: `5022${digits}`, changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId }, ...value } }] }],
  });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Signup Co', slug: `es-${run}` });
  });
  afterAll(() => pool.end());

  it('connects a new number: code exchange, webhook subscription, registration with a stored PIN', async () => {
    const input = { code: 'abc123', wabaId: `5022${digits}`, phoneNumberId: `5065${digits}`, businessId: '2729063490586005', coexistence: false };
    await expect(completeEmbeddedSignup(pool, vault, as('marketer'), fakeMeta(), input)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(completeEmbeddedSignup(pool, vault, as(), fakeMeta(), { ...input, code: 'old' })).rejects.toMatchObject({ code: 'code_expired' });
    calls.length = 0;
    const a = await completeEmbeddedSignup(pool, vault, as(), fakeMeta(), input);
    expect(calls).toEqual([`exchange:abc123`, `subscribe:5022${digits}`, `register:5065${digits}`]);
    expect(a).toMatchObject({ onboarding: 'embedded_signup', coexistence: null, phone: '+919800000002', throughputMps: 80, qualityRating: 'GREEN', status: 'active' });
    const row = await pool.query(`select pin_credential_id, business_portfolio_id from channel_accounts where id = $1`, [a.id]);
    expect(row.rows[0].pin_credential_id).toBeTruthy();
    expect(row.rows[0].business_portfolio_id).toBe('2729063490586005');
    expect((await sendAccount(pool, vault, ws.workspaceId, a.id))?.token).toBe(`EAAG${'t'.repeat(80)}abc123`);
    await expect(completeEmbeddedSignup(pool, vault, as(), fakeMeta(), input)).rejects.toMatchObject({ code: 'exists' });
  });

  it('a Meta failure leaves nothing behind', async () => {
    const before = (await listChannelAccounts(pool, as())).length;
    const failing = fakeMeta({
      registerNumber: async () => {
        throw new ProviderError('bad_request', false, '133005');
      },
    });
    await expect(
      completeEmbeddedSignup(pool, vault, as(), failing, { code: 'x1', wabaId: `5022${digits}`, phoneNumberId: `8065${digits}`, businessId: null, coexistence: false }),
    ).rejects.toMatchObject({ code: 'meta_error', message: expect.stringContaining('133005') });
    expect((await listChannelAccounts(pool, as())).length).toBe(before);
    await recordSignupAbandoned(pool, as(), { kind: 'cancel', detail: 'PHONE_NUMBER_SETUP' });
    const audit = await pool.query(`select action from audit_logs where workspace_id = $1 and action like 'channel.signup%'`, [ws.workspaceId]);
    expect(audit.rows.map((r) => r.action)).toEqual(['channel.signup_cancelled']);
  });

  let coexId = '';
  const coexPhone = `7065${digits}`;
  it('keeps the WhatsApp Business app: finds the app number, skips registration, 20 msg/s, asks for contacts then history', async () => {
    calls.length = 0;
    const a = await completeEmbeddedSignup(pool, vault, as(), fakeMeta(), { code: 'coex1', wabaId: `5022${digits}`, phoneNumberId: null, businessId: null, coexistence: true });
    coexId = a.id;
    expect(calls).toEqual(['exchange:coex1', `subscribe:5022${digits}`]);
    expect(a).toMatchObject({ onboarding: 'coexistence', throughputMps: 20, coexistence: { contacts: 'pending', history: 'pending' } });
    expect(a.coexistence!.dueAt!.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    expect((await coexistenceSyncsDue(pool)).some((d) => d.accountId === coexId)).toBe(true);

    // A temporary Meta error keeps it pending; the next run asks again.
    const flaky = fakeMeta({
      requestAppSync: async () => {
        throw new ProviderError('provider_unavailable', true, 'http_503');
      },
    });
    expect(await requestCoexistenceSync(pool, vault, ws.workspaceId, coexId, flaky)).toEqual({ contacts: 'pending', history: 'pending' });
    calls.length = 0;
    expect(await requestCoexistenceSync(pool, vault, ws.workspaceId, coexId, fakeMeta())).toEqual({ contacts: 'requested', history: 'requested' });
    expect(calls).toEqual([`sync:smb_app_state_sync:${coexPhone}`, `sync:history:${coexPhone}`]);
    expect((await coexistenceSyncsDue(pool)).some((d) => d.accountId === coexId)).toBe(false);
  });

  it('imports app contacts, chat history and app-typed messages without consent or automations', async () => {
    await ingest(
      hook(coexPhone, 'smb_app_state_sync', {
        state_sync: [{ type: 'contact', contact: { full_name: 'Asha Rao', first_name: 'Asha', phone_number: '919876500001' }, action: 'add', metadata: { timestamp: '1766600000' } }],
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    await ingest(
      hook(coexPhone, 'history', {
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 100 },
            threads: [
              {
                id: '919876500001',
                messages: [
                  { from: '919876500001', id: `wamid.H1${run}`, timestamp: String(now - 7200), type: 'text', text: { body: 'STOP' } },
                  { from: '919800000003', id: `wamid.H2${run}`, timestamp: String(now - 7000), type: 'text', text: { body: 'Sorry to see you go' }, history_context: { status: 'READ' } },
                ],
              },
            ],
          },
        ],
      }),
    );
    await ingest(
      hook(coexPhone, 'smb_message_echoes', {
        message_echoes: [{ from: '919800000003', to: '919876500002', id: `wamid.E1${run}`, timestamp: String(now - 60), type: 'text', text: { body: 'Hi Bina, your order is packed' } }],
      }),
    );
    const sum = await processWhatsAppEvents(pool, ws.workspaceId, 50, { hasher });
    expect(sum).toMatchObject({ processed: 3, failed: 0 });

    const contacts = await pool.query(
      `select first_name, last_name, source, tags, (select count(*)::int from consent_events e where e.contact_id = c.id) as consents
         from contacts c where workspace_id = $1 and phone_e164 in ('+919876500001', '+919876500002') order by phone_e164`,
      [ws.workspaceId],
    );
    expect(contacts.rows).toEqual([
      { first_name: 'Asha', last_name: 'Rao', source: 'whatsapp_business_app', tags: ['whatsapp-app'], consents: 0 },
      { first_name: null, last_name: null, source: 'whatsapp_business_app', tags: ['whatsapp-app'], consents: 0 },
    ]);
    // An old "STOP" in the imported history does not opt anyone out.
    const msgs = await pool.query(
      `select status::text, billable, rendered->>'kind' as kind, rendered->>'text' as text from messages where channel_account_id = $1 order by sent_at`,
      [coexId],
    );
    expect(msgs.rows).toEqual([
      { status: 'read', billable: false, kind: 'app_history', text: 'Sorry to see you go' },
      { status: 'sent', billable: false, kind: 'app_echo', text: 'Hi Bina, your order is packed' },
    ]);
    const paused = await pool.query(
      `select s.paused_until > now() + interval '1 hour' as quiet from ai_chat_state s join contacts c on c.id = s.contact_id where c.phone_e164 = '+919876500002' and c.workspace_id = $1`,
      [ws.workspaceId],
    );
    expect(paused.rows).toEqual([{ quiet: true }]);
    const acc = (await listChannelAccounts(pool, as())).find((a) => a.id === coexId)!;
    expect(acc.coexistence).toMatchObject({ contacts: 'done', history: 'done', historyProgress: 100, messagesImported: 2, contactsImported: 2 });
    const convs = await listConversations(pool, as());
    expect(convs.find((c) => c.name === 'Asha Rao')).toMatchObject({ unread: 0, lastFromUs: true, lastText: 'Sorry to see you go' });

    // Re-delivered webhooks change nothing.
    await ingest(
      hook(coexPhone, 'smb_message_echoes', {
        message_echoes: [{ from: '919800000003', to: '919876500002', id: `wamid.E1${run}`, timestamp: String(now - 60), type: 'text', text: { body: 'Hi Bina, your order is packed' } }],
      }),
    );
    await processWhatsAppEvents(pool, ws.workspaceId, 50, { hasher });
    expect((await pool.query(`select count(*)::int as n from messages where channel_account_id = $1`, [coexId])).rows[0].n).toBe(2);
  });

  it('a declined history and an overdue sync are shown as such', async () => {
    await ingest(hook(coexPhone, 'history', { history: [{ errors: [{ code: 2593109, title: 'declined' }] }] }));
    await processWhatsAppEvents(pool, ws.workspaceId, 50, { hasher });
    expect((await listChannelAccounts(pool, as())).find((a) => a.id === coexId)!.coexistence!.history).toBe('declined');

    await pool.query(`update channel_accounts set contacts_sync_status = 'pending', app_sync_due_at = now() - interval '1 minute' where id = $1`, [coexId]);
    expect((await requestCoexistenceSync(pool, vault, ws.workspaceId, coexId, fakeMeta())).contacts).toBe('expired');
    await disconnectChannel(pool, vault, as(), coexId);
    const pins = await pool.query(`select count(*)::int as n from provider_credentials where workspace_id = $1 and purpose = 'two_step_pin' and revoked_at is null`, [ws.workspaceId]);
    expect(pins.rows[0].n).toBe(1); // the new number's PIN; the coexistence number has none
  });
});
