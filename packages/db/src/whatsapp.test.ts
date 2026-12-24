import { randomBytes, randomUUID } from 'node:crypto';
import { routeMetaWebhook } from '@nudgely/core';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelError,
  CredentialVault,
  IdentityHasher,
  applyTemplateStatuses,
  channelAccountForMessage,
  connectMetaWhatsApp,
  createPool,
  createWorkspace,
  disconnectChannel,
  listChannelAccounts,
  listReplies,
  processWhatsAppEvents,
  recordChannelHealth,
  sendAccount,
  upsertContact,
  validateMetaIds,
  withRole,
  workspacesWithPendingWhatsApp,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Meta WhatsApp numbers against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const phoneNumberId = `1065${digits}`;
  const wabaId = `1022${digits}`;
  const token = `EAAG${'x'.repeat(120)}${run}`;
  const owner = { id: randomUUID(), email: `wa-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  /** Ingest a webhook body the way ingress does (as app_ingress). */
  const ingest = async (body: unknown) => {
    for (const s of routeMetaWebhook(body))
      await withRole(pool, 'app_ingress', (db) =>
        db.query(`select * from app.ingest_inbound_event('meta_whatsapp', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`, [
          s.externalAccountId,
          s.topic,
          s.dedupeKey,
          JSON.stringify(s.slice),
        ]),
      );
  };
  const hook = (field: string, value: unknown, entryId = wabaId) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: entryId, changes: [{ field, value }] }],
  });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Meta Co', slug: `wa-${run}` });
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Ravi', phone: '9876543299', source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('checks the ids and token shape before calling Meta', () => {
    expect(validateMetaIds({ wabaId, phoneNumberId, accessToken: token })).toBeNull();
    expect(validateMetaIds({ wabaId: 'abc', phoneNumberId, accessToken: token })).toMatch(/Business Account ID/);
    expect(validateMetaIds({ wabaId, phoneNumberId: wabaId, accessToken: token })).toMatch(/different/);
    expect(validateMetaIds({ wabaId, phoneNumberId, accessToken: 'short' })).toMatch(/incomplete/);
  });

  it('connects a number with its token encrypted, and refuses a second connection', async () => {
    await expect(
      connectMetaWhatsApp(pool, vault, as('marketer'), { wabaId, phoneNumberId, accessToken: token, phoneE164: '+919800000001', verifiedName: 'Meta Co' }),
    ).rejects.toThrow();
    const a = await connectMetaWhatsApp(pool, vault, as(), {
      wabaId,
      phoneNumberId,
      accessToken: token,
      phoneE164: '+919800000001',
      verifiedName: 'Meta Co',
      qualityRating: 'GREEN',
      messagingLimitTier: 'TIER_1K',
    });
    accountId = a.id;
    const [row] = (await pool.query(`select provider, status, credential_id, waba_id from channel_accounts where id = $1`, [a.id])).rows;
    expect(row).toMatchObject({ provider: 'meta_cloud', status: 'active', waba_id: wabaId });
    const cred = (await pool.query(`select ciphertext from provider_credentials where id = $1`, [row.credential_id])).rows[0];
    expect(Buffer.from(cred.ciphertext).toString('utf8')).not.toContain('EAAG');
    const s = await sendAccount(pool, vault, ws.workspaceId, a.id);
    expect(s).toMatchObject({ provider: 'meta_cloud', wabaId, phoneNumberId, token });
    await expect(
      connectMetaWhatsApp(pool, vault, as(), { wabaId, phoneNumberId, accessToken: token, phoneE164: '+919800000001', verifiedName: 'Meta Co' }),
    ).rejects.toBeInstanceOf(ChannelError);
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action = 'channel.whatsapp_connected'`, [ws.workspaceId]);
    expect(audit.rowCount).toBe(1);
  });

  it('applies delivery receipts from webhooks, only moving forward', async () => {
    const wamid = `wamid.${run}A`;
    const m = await pool.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, provider_message_id, sent_at)
       values ($1, 'whatsapp', $2, $3, '+919876543299', 'marketing', $4, 'sent', $5, now()) returning id`,
      [ws.workspaceId, accountId, contactId, `t:${run}`, wamid],
    );
    expect(await channelAccountForMessage(pool, ws.workspaceId, m.rows[0]!.id)).toBe(accountId);
    const status = (s: string, ts: number) =>
      hook('messages', { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, statuses: [{ id: wamid, status: s, timestamp: String(ts), recipient_id: '919876543299' }] });
    const t = Math.floor(Date.now() / 1000);
    await ingest(status('read', t + 2));
    await ingest(status('delivered', t + 1));
    await ingest(status('delivered', t + 1)); // duplicate delivery from Meta
    expect(await workspacesWithPendingWhatsApp(pool)).toContain(ws.workspaceId);
    const r = await processWhatsAppEvents(pool, ws.workspaceId);
    expect(r).toEqual({ processed: 2, ignored: 0, failed: 0 });
    const [msg] = (await pool.query(`select status::text, read_at is not null as read, delivered_at is not null as delivered from messages where id = $1`, [m.rows[0]!.id])).rows;
    expect(msg).toEqual({ status: 'read', read: true, delivered: true });
  });

  it('turns customer messages into replies, with button payloads', async () => {
    const t = Math.floor(Date.now() / 1000);
    await ingest(
      hook('messages', {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: phoneNumberId },
        contacts: [{ wa_id: '919876543299', profile: { name: 'Ravi' } }],
        messages: [
          { id: `wamid.${run}in1`, from: '919876543299', timestamp: String(t), type: 'text', text: { body: 'Is this in stock?' } },
          { id: `wamid.${run}in2`, from: '919876543299', timestamp: String(t + 1), type: 'button', button: { text: 'Confirm order', payload: 'confirm' } },
        ],
      }),
    );
    const r = await processWhatsAppEvents(pool, ws.workspaceId);
    expect(r.processed).toBe(2);
    const replies = await listReplies(pool, as());
    expect(replies.map((x) => x.text)).toEqual(expect.arrayContaining(['Is this in stock?', 'Confirm order']));
    expect(replies.find((x) => x.type === 'button')?.buttonPayload).toBe('confirm');
    const rows = (await pool.query(`select message_type, payload from inbound_messages where workspace_id = $1 order by received_at`, [ws.workspaceId])).rows;
    expect(rows.at(-1)).toMatchObject({ message_type: 'button', payload: expect.objectContaining({ button_payload: 'confirm' }) });
  });

  it('updates template statuses from webhooks (routed by the WABA id) and from a sync', async () => {
    const t = await pool.query<{ id: string }>(
      `insert into templates (workspace_id, channel_account_id, channel, name, language, category, status, external_template_id)
       values ($1, $2, 'whatsapp', $3, 'en', 'marketing', 'submitted', $4) returning id`,
      [ws.workspaceId, accountId, `promo_${run}`, `9${digits}`],
    );
    await ingest(hook('message_template_status_update', { event: 'REJECTED', message_template_id: Number(`9${digits}`), message_template_name: `promo_${run}`, reason: 'INCORRECT_CATEGORY' }));
    await processWhatsAppEvents(pool, ws.workspaceId);
    let [row] = (await pool.query(`select status, rejection_reason from templates where id = $1`, [t.rows[0]!.id])).rows;
    expect(row.status).toBe('rejected');
    expect(row.rejection_reason).toMatch(/category/);
    const n = await applyTemplateStatuses(pool, ws.workspaceId, accountId, [{ externalTemplateId: `9${digits}`, name: `promo_${run}`, language: 'en', status: 'APPROVED' }]);
    expect(n).toBe(1);
    [row] = (await pool.query(`select status, rejection_reason from templates where id = $1`, [t.rows[0]!.id])).rows;
    expect(row).toEqual({ status: 'approved', rejection_reason: null });
  });

  it('tracks quality and limit changes, and marks a bad token as needing attention', async () => {
    await ingest(hook('phone_number_quality_update', { display_phone_number: '919800000001', event: 'FLAGGED', current_limit: 'TIER_250' }));
    await processWhatsAppEvents(pool, ws.workspaceId);
    let [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a).toMatchObject({ qualityRating: 'RED', messagingLimitTier: 'TIER_250' });
    await recordChannelHealth(pool, ws.workspaceId, accountId, { error: 'auth_expired' });
    [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a).toMatchObject({ status: 'error', lastError: 'auth_expired' });
    await recordChannelHealth(pool, ws.workspaceId, accountId, { status: 'CONNECTED', qualityRating: 'GREEN' });
    [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a).toMatchObject({ status: 'active', lastError: null, qualityRating: 'GREEN' });
  });

  it('follows the 2026 Meta rules: pricing from receipts, BSUID contacts, INR billing', async () => {
    const t = Math.floor(Date.now() / 1000);
    // A team reply: Meta's receipt says what it charged; the channel counts this month's service replies.
    const wamid = `wamid.${run}svc`;
    await pool.query(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, provider_message_id, sent_at)
       values ($1, 'whatsapp', $2, $3, '+919876543299', 'service', $4, 'sent', 'service', $5, now())`,
      [ws.workspaceId, accountId, contactId, `svc:${run}`, wamid],
    );
    await ingest(
      hook('messages', {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: phoneNumberId },
        statuses: [{ id: wamid, status: 'delivered', timestamp: String(t), recipient_id: '919876543299', pricing: { billable: false, category: 'service', type: 'free_customer_service' } }],
      }),
    );
    // The customer writes once with phone + BSUID (we learn it), then with the BSUID alone.
    const bsuid = `IN.${run}user`;
    await ingest(
      hook('messages', {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: phoneNumberId },
        contacts: [{ wa_id: '919876543299', user_id: bsuid }],
        messages: [{ id: `wamid.${run}b1`, from: '919876543299', timestamp: String(t), type: 'text', text: { body: 'hello' } }],
      }),
    );
    await ingest(
      hook('messages', {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: phoneNumberId },
        contacts: [{ user_id: bsuid, profile: { name: 'ravi_shop' } }],
        messages: [{ id: `wamid.${run}b2`, from_user_id: bsuid, timestamp: String(t + 1), type: 'text', text: { body: 'STOP' } }],
      }),
    );
    const r = await processWhatsAppEvents(pool, ws.workspaceId);
    expect(r.failed).toBe(0);
    const [m] = (await pool.query(`select pricing_category, pricing_type, billable from messages where provider_message_id = $1`, [wamid])).rows;
    expect(m).toEqual({ pricing_category: 'service', pricing_type: 'free_customer_service', billable: false });
    const [c] = (await pool.query(`select whatsapp_bsuid from contacts where id = $1`, [contactId])).rows;
    expect(c.whatsapp_bsuid).toBe(bsuid);
    const [b2] = (await pool.query(`select contact_id, from_address, intent::text from inbound_messages where provider_message_id = $1`, [`wamid.${run}b2`])).rows;
    expect(b2).toMatchObject({ contact_id: contactId, from_address: `bsuid:${bsuid}` });
    const consent = await pool.query(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [contactId]);
    expect(consent.rows[0]?.status).toBe('withdrawn');

    let [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a!.serviceRepliesThisMonth).toBeGreaterThanOrEqual(1);
    expect(a!.billingCurrency).toBeNull();
    await recordChannelHealth(pool, ws.workspaceId, accountId, { status: 'CONNECTED', billingCurrency: 'USD' });
    [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a!.billingCurrency).toBe('USD');
    await recordChannelHealth(pool, ws.workspaceId, accountId, { status: 'CONNECTED' });
    [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a!.billingCurrency).toBe('USD'); // a check without a currency keeps the last one
  });

  it('disconnects: sending stops and the token is revoked', async () => {
    await disconnectChannel(pool, vault, as(), accountId);
    const [a] = (await listChannelAccounts(pool, as())).filter((x) => x.id === accountId);
    expect(a!.status).toBe('disconnected');
    const s = await sendAccount(pool, vault, ws.workspaceId, accountId);
    expect(s?.token).toBeNull();
  });
});
