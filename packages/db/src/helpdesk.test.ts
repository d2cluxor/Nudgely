import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ProviderError, type HelpdeskClient, type HelpdeskCredentials, type HelpdeskTicketInput } from '@nudgely/core/ports';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  activeHelpdesk,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  changeConsentManually,
  connectHelpdesk,
  connectIntegration,
  contactTickets,
  createPool,
  createTemplate,
  createTicketFromChat,
  createWorkspace,
  disconnectHelpdesk,
  dispatchDomainEvents,
  helpdeskConfigs,
  installPlaybook,
  playbookSetup,
  processIntegrationEvents,
  recentIntegrationEvents,
  saveTemplate,
  setJourneyStatus,
  starterTemplates,
  submitTemplate,
  upsertContact,
  withRole,
  type JourneySender,
  type Membership,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

class FakeHelpdesk implements HelpdeskClient {
  tickets: Array<{ creds: HelpdeskCredentials; input: HelpdeskTicketInput }> = [];
  async verify(creds: HelpdeskCredentials) {
    if (creds.apiKey.startsWith('invalid')) throw new ProviderError('auth_expired', false, 'fake_401');
  }
  async createTicket(creds: HelpdeskCredentials, input: HelpdeskTicketInput) {
    this.tickets.push({ creds, input });
    const id = String(4800 + this.tickets.length);
    return { id, url: `https://${creds.subdomain}.freshdesk.com/a/tickets/${id}` };
  }
  async addNote() {}
}

describe.skipIf(!url)('helpdesks (Gorgias, Freshdesk) against Postgres', () => {
  const pool = createPool(url ?? '');
  const keyProvider = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keyProvider);
  const vault = new CredentialVault(keyProvider);
  const client = new FakeHelpdesk();
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `hd-owner-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `hd-mkt-${run}@example.test` };
  let ws: Membership;
  let asha = '';
  let key = '';
  let token = '';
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
  const post = (body: unknown, tokens: string[] = [token]) =>
    withRole(pool, 'app_ingress', (db) =>
      db.query(`select outcome from app.ingest_inbound_event('app_webhook', $1, 'webhook', $2, true, '{}'::jsonb, $3::jsonb)`, [
        key,
        `hd:${run}:${n++}`,
        JSON.stringify({ key, body, token_sha256: tokens.map(sha) }),
      ]),
    );
  type Comp = { type: string; parameters?: Array<{ text?: string }> };
  const bodyOf = (name: string) =>
    ((sent.find((s) => s.templateName === name)?.components ?? []) as Comp[]).find((c) => c.type === 'body')?.parameters?.map((p) => p.text ?? '');
  const runJourneys = async () => {
    await dispatchDomainEvents(pool, ws.workspaceId);
    await advanceDueEnrollments(pool, ws.workspaceId, sender);
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, marketer.id, marketer.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `hd-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'marketer')`, [ws.workspaceId, marketer.id]);
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}, "utility": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', email: 'asha@example.test', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    const ch = (await pool.query<{ id: string }>(`select id from channel_accounts where workspace_id = $1 limit 1`, [ws.workspaceId])).rows[0]!.id;
    await pool.query(
      `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type, body, intent, received_at)
       values ($1, $2, $3, '919876543210', $4, 'text', 'My parcel <b>never</b> arrived', 'free_text', now() - interval '5 minutes')`,
      [ws.workspaceId, ch, asha, `wamid.${run}`],
    );
    for (const k of ['ticket_opened', 'ticket_resolved_csat']) {
      const draft = starterTemplates('https://go.nudgely.test')[k]!;
      const { id } = await createTemplate(pool, as(), { name: k, category: draft.category, language: 'en' });
      await saveTemplate(pool, as(), id, draft);
      await submitTemplate(pool, as(), id, accountId, async () => ({ externalTemplateId: `x_${id}`, status: 'APPROVED' }));
      const setup = await playbookSetup(pool, as(), k);
      const jid = await installPlaybook(pool, as(), k, { templates: Object.fromEntries(setup.slots.map((s) => [s.key, s.suggestedTemplateId ?? ''])) });
      await setJourneyStatus(pool, as(), jid, 'active');
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects with a checked key kept in the vault; only managers; the generic connect refuses helpdesks', async () => {
    const input = { subdomain: 'https://chaico.freshdesk.com/a/', apiKey: 'fd_key_12345678' };
    await expect(connectHelpdesk(pool, vault, client, as(marketer, 'marketer'), 'freshdesk', input)).rejects.toBeTruthy();
    await expect(connectHelpdesk(pool, vault, client, as(), 'freshdesk', { ...input, apiKey: 'invalid_key_123' })).rejects.toMatchObject({ code: 'rejected' });
    await expect(connectHelpdesk(pool, vault, client, as(), 'freshdesk', { ...input, subdomain: 'evil.example.com' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(connectHelpdesk(pool, vault, client, as(), 'gorgias', { subdomain: 'chaico', apiKey: 'gk_12345678' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(connectIntegration(pool, as(), 'freshdesk')).rejects.toBeTruthy();
    expect(await activeHelpdesk(pool, as())).toBeNull();
    const c = await connectHelpdesk(pool, vault, client, as(), 'freshdesk', input);
    key = c.webhookKey;
    token = c.token;
    expect(key).toMatch(/^[0-9a-f]{40}$/);
    expect(token).toMatch(/^nut_[0-9a-f]{48}$/);
    expect(await helpdeskConfigs(pool, as())).toEqual([{ app: 'freshdesk', status: 'active', subdomain: 'chaico', email: null, hasKey: true }]);
    expect(await activeHelpdesk(pool, as())).toBe('freshdesk');
    const raw = await pool.query(`select count(*)::int as n from app_integrations where config::text like '%fd_key%'`);
    expect(raw.rows[0].n).toBe(0);
  });

  it('turns a chat into a ticket with the transcript, links it and notes it in the chat; its webhook does not start the opened journey', async () => {
    await expect(createTicketFromChat(pool, vault, () => client, as(), randomUUID())).rejects.toMatchObject({ code: 'not_found' });
    const t = await createTicketFromChat(pool, vault, () => client, as(), asha, { subject: 'Parcel missing' });
    expect(t).toMatchObject({ app: 'freshdesk', ticketId: '4801', url: 'https://chaico.freshdesk.com/a/tickets/4801' });
    const call = client.tickets[0]!;
    expect(call.creds).toEqual({ app: 'freshdesk', subdomain: 'chaico', email: null, apiKey: 'fd_key_12345678' });
    expect(call.input.subject).toBe('Parcel missing');
    expect(call.input.requester).toEqual({ name: 'Asha', email: 'asha@example.test', phone: '+919876543210' });
    expect(call.input.html).toContain('My parcel &lt;b&gt;never&lt;/b&gt; arrived');
    expect(call.input.text).toContain('My parcel <b>never</b> arrived');
    expect((await contactTickets(pool, as(), asha)).map((x) => [x.externalId, x.source, x.status])).toEqual([['4801', 'inbox', 'open']]);
    const note = await pool.query(`select body from conversation_notes where contact_id = $1`, [asha]);
    expect(note.rows[0].body).toContain('#4801');
    // Freshdesk's "ticket created" automation also fires for it: no second message.
    await post({ event: 'Ticket is created', ticket_id: '4801', status: 'Open', email: 'asha@example.test' });
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1 });
    await runJourneys();
    expect(bodyOf('ticket_opened')).toBeUndefined();
  });

  it('webhooks: a new ticket for a contact sends the opened message; resolving sends the rating ask once; strangers and bad tokens do nothing', async () => {
    await post({ event: 'created', ticket_id: '4900', status: '2', subject: 'Wrong size', email: 'ASHA@example.test', phone: '{{ticket.requester.phone}}' });
    await post({ event: 'created', ticket_id: '4901', status: 'Open', subject: 'Hi', email: 'stranger@example.test' });
    await post({ event: 'created', ticket_id: '4902', status: 'Open', email: 'asha@example.test' }, ['nut_wrong']);
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1, no_match: 1, rejected: 1 });
    await runJourneys();
    expect(bodyOf('ticket_opened')).toEqual(['Asha', '#4900', 'Wrong size']);
    // Our "resolved" body sent on an ordinary update of an open ticket (Gorgias): nothing yet.
    await post({ event: 'resolved', ticket_id: '4900', status: 'open', email: 'asha@example.test' });
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 1 });
    await runJourneys();
    expect(bodyOf('ticket_resolved_csat')).toBeUndefined();
    // Resolved twice (and reopened + resolved again): one rating ask.
    await post({ event: 'Ticket updated', ticket_id: '4900', status: 'Resolved', email: 'asha@example.test' });
    await post({ event: 'Ticket updated', ticket_id: '4900', status: 'Resolved', email: 'asha@example.test' });
    await post({ event: 'Ticket updated', ticket_id: '4900', status: '5', email: 'asha@example.test' });
    const r = await processIntegrationEvents(pool, hasher, ws.workspaceId);
    expect(r).toMatchObject({ applied: 2, duplicate: 1 });
    await runJourneys();
    expect(bodyOf('ticket_resolved_csat')).toEqual(['Asha', '#4900']);
    expect(sent.filter((s) => s.templateName === 'ticket_resolved_csat')).toHaveLength(1);
    // Reopened, then closed with the same body as before: our copy follows, no second ask.
    await post({ event: 'Ticket updated', ticket_id: '4900', status: 'Open', email: 'asha@example.test' });
    await post({ event: 'Ticket updated', ticket_id: '4900', status: '5', email: 'asha@example.test' });
    await processIntegrationEvents(pool, hasher, ws.workspaceId);
    await runJourneys();
    expect(sent.filter((s) => s.templateName === 'ticket_resolved_csat')).toHaveLength(1);
    expect((await contactTickets(pool, as(), asha)).find((t) => t.externalId === '4900')?.status).toBe('closed');
    // A second ticket from the inbox within a minute is refused (double click).
    await expect(createTicketFromChat(pool, vault, () => client, as(), asha)).rejects.toMatchObject({ code: 'invalid' });
    const ev = await recentIntegrationEvents(pool, as());
    expect(ev.some((e) => e.reason === 'customer_is_not_a_contact')).toBe(true);
    expect(ev.some((e) => e.status === 'rejected')).toBe(true);
  });

  it('disconnecting wipes the key and stops the address', async () => {
    await expect(disconnectHelpdesk(pool, vault, as(marketer, 'marketer'), 'freshdesk')).rejects.toBeTruthy();
    await disconnectHelpdesk(pool, vault, as(), 'freshdesk');
    expect(await activeHelpdesk(pool, as())).toBeNull();
    await expect(createTicketFromChat(pool, vault, () => client, as(), asha)).rejects.toMatchObject({ code: 'not_connected' });
    const revoked = await pool.query(`select count(*)::int as n from provider_credentials where workspace_id = $1 and provider = 'freshdesk' and revoked_at is null`, [ws.workspaceId]);
    expect(revoked.rows[0].n).toBe(0);
    await post({ event: 'created', ticket_id: '5000', status: 'Open', email: 'asha@example.test' });
    // The old address no longer routes to this brand at all.
    expect(await processIntegrationEvents(pool, hasher, ws.workspaceId)).toMatchObject({ applied: 0, rejected: 0 });
    expect((await pool.query(`select count(*)::int as n from helpdesk_tickets where workspace_id = $1 and external_id = '5000'`, [ws.workspaceId])).rows[0].n).toBe(0);
  });
});
