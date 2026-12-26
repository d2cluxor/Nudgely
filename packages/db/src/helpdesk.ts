import { createHash, randomBytes } from 'node:crypto';
import {
  HELPDESK_INFO,
  assertCan,
  helpdeskTicketUrl,
  isHelpdeskApp,
  normaliseHelpdeskSubdomain,
  normalizeEmail,
  normalizePhone,
  parseHelpdeskWebhook,
  type HelpdeskApp,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type HelpdeskClient, type HelpdeskCredentials } from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Helpdesks (BUILD-PLAN C5, last part; migration 072): Gorgias and Freshdesk.
 *
 * - Connect: the brand gives its helpdesk subdomain (and for Gorgias the API user's email) and
 *   an API key. We check the key with one cheap call, keep it in the credential vault, and make
 *   a webhook address + token (as for Shiprocket) for ticket updates.
 * - Inbox → ticket: an agent turns a WhatsApp chat into a helpdesk ticket with the recent
 *   messages; the ticket is linked to the contact and noted in the chat.
 * - Ticket webhooks (a Freshdesk automation / Gorgias HTTP integration with the body we give):
 *   ticket created → ticket.created, first time resolved/closed → ticket.resolved, for a contact
 *   we already know (linked ticket, else email, else phone). Never creates contacts.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export class HelpdeskError extends Error {
  constructor(
    readonly code: 'invalid' | 'rejected' | 'not_connected' | 'not_found' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

export interface HelpdeskConfigView {
  app: HelpdeskApp;
  status: 'active' | 'disconnected';
  subdomain: string | null;
  email: string | null;
  hasKey: boolean;
}

export interface HelpdeskTicketRow {
  id: string;
  app: HelpdeskApp;
  externalId: string;
  subject: string | null;
  status: string | null;
  url: string | null;
  source: 'inbox' | 'webhook';
  createdAt: Date;
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

/** Subdomain, email and whether a key is stored, per connected helpdesk (never the key). */
export async function helpdeskConfigs(pool: Pool, actor: Actor): Promise<HelpdeskConfigView[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ app: HelpdeskApp; status: 'active' | 'disconnected'; config: { subdomain?: string; email?: string }; credential_id: string | null }>(
      `select app, status, config, credential_id from app_integrations where app in ('gorgias', 'freshdesk') order by app`,
    );
    return r.rows.map((x) => ({ app: x.app, status: x.status, subdomain: x.config.subdomain ?? null, email: x.config.email ?? null, hasKey: !!x.credential_id }));
  });
}

/**
 * Connect (or reconnect) a helpdesk. Checks the key first. Returns the webhook token for the
 * ticket automation, shown once; reconnecting replaces the key, the address and the token.
 */
export async function connectHelpdesk(
  pool: Pool,
  vault: CredentialVault,
  client: HelpdeskClient,
  actor: Actor,
  app: string,
  input: { subdomain: string; email?: string | null; apiKey: string },
): Promise<{ webhookKey: string; token: string }> {
  assertCan(actor.role, 'channels.manage');
  if (!isHelpdeskApp(app)) throw new HelpdeskError('invalid', 'Unknown helpdesk.');
  const info = HELPDESK_INFO[app];
  const subdomain = normaliseHelpdeskSubdomain(app, input.subdomain ?? '');
  if (!subdomain) throw new HelpdeskError('invalid', `Type your ${info.name} subdomain, for example “chaico” from chaico.${app}.com.`);
  const email = info.needsEmail ? normalizeEmail(input.email ?? '') : null;
  if (info.needsEmail && !email) throw new HelpdeskError('invalid', `Type the email of the ${info.name} user the API key belongs to.`);
  const apiKey = (input.apiKey ?? '').trim();
  if (apiKey.length < 8 || apiKey.length > 200 || /\s/.test(apiKey)) throw new HelpdeskError('invalid', `Paste the ${info.name} API key exactly as shown.`);
  const creds: HelpdeskCredentials = { app, subdomain, email, apiKey };
  try {
    await client.verify(creds);
  } catch (err) {
    if (err instanceof ProviderError && !err.retryable)
      throw new HelpdeskError('rejected', `${info.name} did not accept these details. Check the subdomain${info.needsEmail ? ', email' : ''} and API key.`);
    if (err instanceof ProviderError) throw new HelpdeskError('unavailable', `${info.name} could not be reached just now. Try again in a minute.`);
    throw err;
  }
  const key = randomBytes(20).toString('hex');
  const token = `nut_${randomBytes(24).toString('hex')}`;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const old = (await db.query<{ credential_id: string | null }>(`select credential_id from app_integrations where app = $1 for update`, [app])).rows[0];
    if (old?.credential_id) await vault.revoke(db, old.credential_id);
    const cred = await vault.store(db, actor.workspaceId, { provider: app, purpose: 'api_key', secret: apiKey });
    const r = await db.query<{ id: string }>(
      `insert into app_integrations (workspace_id, app, status, webhook_key, secret_hash, created_by, config, credential_id)
       values ($1, $2, 'active', $3, $4, $5, $6, $7)
       on conflict (workspace_id, app) do update set status = 'active', webhook_key = excluded.webhook_key, secret_hash = excluded.secret_hash,
         created_by = excluded.created_by, created_at = now(), config = excluded.config, credential_id = excluded.credential_id
       returning id`,
      [actor.workspaceId, app, key, sha256(token), actor.userId, { subdomain, ...(email ? { email } : {}) }, cred.id],
    );
    await audit(db, actor, 'integration.connected', 'app_integrations', r.rows[0]!.id, { app, subdomain });
    return { webhookKey: key, token };
  });
}

/** Tickets linked to a contact, newest first (contact page and inbox). */
export async function contactTickets(pool: Pool, actor: Actor, contactId: string, limit = 10): Promise<HelpdeskTicketRow[]> {
  assertCan(actor.role, 'timeline.read');
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) return [];
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; app: HelpdeskApp; external_id: string; subject: string | null; status: string | null; url: string | null; source: 'inbox' | 'webhook'; created_at: Date }>(
      `select id, app, external_id, subject, status, url, source, created_at from helpdesk_tickets where contact_id = $1 order by created_at desc limit $2`,
      [contactId, Math.min(Math.max(limit, 1), 50)],
    );
    return r.rows.map((x) => ({ id: x.id, app: x.app, externalId: x.external_id, subject: x.subject, status: x.status, url: x.url, source: x.source, createdAt: x.created_at }));
  });
}

/** The helpdesk a chat can go to: the connected one with a stored key (most recent first). */
export async function activeHelpdesk(pool: Pool, actor: Actor): Promise<HelpdeskApp | null> {
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ app: HelpdeskApp }>(
      `select app from app_integrations where app in ('gorgias', 'freshdesk') and status = 'active' and credential_id is not null order by created_at desc limit 1`,
    );
    return r.rows[0]?.app ?? null;
  });
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const TRANSCRIPT_MESSAGES = 30;

/**
 * Turn a chat into a helpdesk ticket: the last 30 messages, the customer's name, email and
 * phone. Links the ticket to the contact and leaves a note in the chat.
 */
export async function createTicketFromChat(
  pool: Pool,
  vault: CredentialVault,
  clientFor: (app: HelpdeskApp) => HelpdeskClient,
  actor: Actor,
  contactId: string,
  opts: { subject?: string } = {},
): Promise<{ app: HelpdeskApp; ticketId: string; url: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) throw new HelpdeskError('not_found', 'Conversation not found.');
  // Read everything first; the helpdesk call happens outside the transaction.
  const prep = await withWorkspace(pool, ctx(actor), async (db) => {
    const conn = (
      await db.query<{ app: HelpdeskApp; config: { subdomain?: string; email?: string }; credential_id: string }>(
        `select app, config, credential_id from app_integrations
          where app in ('gorgias', 'freshdesk') and status = 'active' and credential_id is not null order by created_at desc limit 1`,
      )
    ).rows[0];
    if (!conn || !conn.config.subdomain) throw new HelpdeskError('not_connected', 'Connect Gorgias or Freshdesk in Settings → Integrations first.');
    const c = (
      await db.query<{ first_name: string | null; last_name: string | null; email: string | null; phone_e164: string | null }>(
        `select first_name, last_name, email::text, phone_e164 from contacts where id = $1 and deleted_at is null and pseudonymised_at is null`,
        [contactId],
      )
    ).rows[0];
    if (!c) throw new HelpdeskError('not_found', 'Conversation not found.');
    const recent = await db.query(`select 1 from helpdesk_tickets where contact_id = $1 and source = 'inbox' and created_at > now() - interval '1 minute'`, [contactId]);
    if (recent.rows[0]) throw new HelpdeskError('invalid', 'A ticket was just created for this chat. Check the ticket link above before making another.');
    const msgs = await db.query<{ at: Date; who: 'customer' | 'us'; text: string | null }>(
      `select * from (
         select received_at as at, 'customer' as who, coalesce(body, '[' || message_type || ']') as text
           from inbound_messages where contact_id = $1
         union all
         select created_at as at, 'us' as who,
                coalesce(rendered->>'text', case when rendered->>'template_name' is not null then '[template: ' || (rendered->>'template_name') || ']' end) as text
           from messages where contact_id = $1 and channel in ('whatsapp', 'instagram') and status not in ('failed', 'cancelled')
       ) t order by at desc limit ${TRANSCRIPT_MESSAGES}`,
      [contactId],
    );
    const apiKey = await vault.use(db, actor.workspaceId, conn.credential_id, async (s) => s.toString('utf8'));
    return { conn, c, msgs: msgs.rows.reverse(), apiKey };
  });
  const { conn, c } = prep;
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || null;
  if (!c.email && !c.phone_e164) throw new HelpdeskError('invalid', 'This contact has no email or phone number to put on a ticket.');
  const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  const lines = prep.msgs.map((m) => ({ head: `${m.who === 'customer' ? (name ?? 'Customer') : 'Us'} · ${when.format(m.at)}`, text: (m.text ?? '').slice(0, 2000) }));
  const intro = `WhatsApp chat with ${name ?? c.phone_e164 ?? c.email} (last ${lines.length} messages), sent from Nudgely.`;
  const subject = (opts.subject?.trim() || `WhatsApp: ${name ?? c.phone_e164 ?? 'customer'}`).slice(0, 150);
  const text = [intro, '', ...lines.map((l) => `${l.head}\n${l.text}`)].join('\n\n');
  const html = `<p>${esc(intro)}</p>${lines.map((l) => `<p><strong>${esc(l.head)}</strong><br>${esc(l.text).replace(/\n/g, '<br>')}</p>`).join('')}`;
  const creds: HelpdeskCredentials = { app: conn.app, subdomain: conn.config.subdomain!, email: conn.config.email ?? null, apiKey: prep.apiKey };
  let created: { id: string; url: string };
  try {
    created = await clientFor(conn.app).createTicket(creds, { subject, html, text, requester: { name, email: c.email, phone: c.phone_e164 }, tags: ['whatsapp', 'nudgely'] });
  } catch (err) {
    const n = HELPDESK_INFO[conn.app].name;
    if (err instanceof ProviderError && !err.retryable) throw new HelpdeskError('rejected', `${n} refused the ticket. Check the API key in Settings → Integrations.`);
    if (err instanceof ProviderError) throw new HelpdeskError('unavailable', `${n} could not be reached just now. Try again in a minute.`);
    throw err;
  }
  const url = /^https:\/\//.test(created.url) ? created.url : helpdeskTicketUrl(conn.app, creds.subdomain, created.id);
  // The ticket exists now: a failure to record it must not make the agent create it again.
  await withWorkspace(pool, ctx(actor), async (db) => {
    const t = await db.query<{ id: string }>(
      `insert into helpdesk_tickets (workspace_id, app, external_id, contact_id, subject, status, url, source, created_by)
       values ($1, $2, $3, $4, $5, 'open', $6, 'inbox', $7)
       on conflict (workspace_id, app, external_id) do update set contact_id = excluded.contact_id, url = excluded.url, updated_at = now()
       returning id`,
      [actor.workspaceId, conn.app, created.id.slice(0, 40), contactId, subject, url.slice(0, 500), actor.userId],
    );
    await db.query(`insert into conversation_notes (workspace_id, contact_id, author_id, body) values ($1, $2, $3, $4)`, [
      actor.workspaceId,
      contactId,
      actor.userId,
      `${HELPDESK_INFO[conn.app].name} ticket #${created.id} created: ${url}`.slice(0, 2000),
    ]);
    await audit(db, actor, 'helpdesk.ticket_created', 'helpdesk_tickets', t.rows[0]!.id, { app: conn.app, external_id: created.id });
  }).catch((err) => {
    console.error('helpdesk ticket created but not recorded', { app: conn.app, ticketId: created.id, err: String(err) });
  });
  return { app: conn.app, ticketId: created.id, url };
}

// ---------------------------------------------------------------------------
// Ticket webhooks (called from processIntegrationEvents)
// ---------------------------------------------------------------------------
export type HelpdeskApplyResult = {
  status: 'applied' | 'no_match' | 'ignored' | 'duplicate';
  kind: string | null;
  reason?: string;
  contactId?: string | null;
  summary: Record<string, unknown>;
  dedupeParts?: string[];
  /** Our helpdesk_tickets row: the journey's aggregate (one enrollment per ticket). */
  ticketRowId?: string;
  /** Domain event to raise once the event row is recorded (its id becomes the aggregate id). */
  domainEvent?: { type: 'ticket.created' | 'ticket.resolved'; payload: Record<string, unknown> };
};

export async function readHelpdeskEvent(db: Queryable, app: HelpdeskApp, body: unknown, subdomain: string | null): Promise<HelpdeskApplyResult> {
  const parsed = parseHelpdeskWebhook(app, body);
  if (!parsed.ok) return { status: 'ignored', kind: 'ticket', reason: parsed.reason, summary: {} };
  const e = parsed.event;
  const prev = (
    await db.query<{ id: string; contact_id: string | null; status: string | null; resolved_at: Date | null; subject: string | null }>(
      `select id, contact_id, status, resolved_at, subject from helpdesk_tickets where app = $1 and external_id = $2`,
      [app, e.ticketId.slice(0, 40)],
    )
  ).rows[0];
  let contactId = prev?.contact_id
    ? ((await db.query<{ id: string }>(`select id from contacts where id = $1 and deleted_at is null and pseudonymised_at is null`, [prev.contact_id])).rows[0]?.id ?? null)
    : null;
  const em = e.email ? normalizeEmail(e.email) : null;
  if (!contactId && em)
    contactId = (await db.query<{ id: string }>(`select id from contacts where email = $1::citext and deleted_at is null and pseudonymised_at is null order by created_at desc limit 1`, [em])).rows[0]?.id ?? null;
  const ph = e.phone ? normalizePhone(e.phone) : null;
  if (!contactId && ph?.ok)
    contactId = (await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null order by created_at desc limit 1`, [ph.e164])).rows[0]?.id ?? null;
  const subject = e.subject ?? prev?.subject ?? null;
  const summary = { ticket: e.ticketId, status: e.status, ...(subject ? { subject: subject.slice(0, 80) } : {}) };
  const dedupeParts = e.dedupeParts;
  const resolvedNow = e.kind === 'resolved' && !prev?.resolved_at;
  const url = e.url ?? (subdomain ? helpdeskTicketUrl(app, subdomain, e.ticketId) : null);
  // Keep our copy of the ticket (also for tickets we have no contact for yet).
  const row = await db.query<{ id: string }>(
    `insert into helpdesk_tickets (workspace_id, app, external_id, contact_id, subject, status, url, source, resolved_at)
     values (app.current_workspace_id(), $1, $2, $3, $4, $5, $6, 'webhook', case when $7 then now() end)
     on conflict (workspace_id, app, external_id) do update set
       contact_id = coalesce(helpdesk_tickets.contact_id, excluded.contact_id), subject = coalesce(excluded.subject, helpdesk_tickets.subject),
       status = coalesce(excluded.status, helpdesk_tickets.status), url = coalesce(helpdesk_tickets.url, excluded.url), updated_at = now(),
       resolved_at = case when $7 then coalesce(helpdesk_tickets.resolved_at, now()) when excluded.status in ('open', 'pending') then null else helpdesk_tickets.resolved_at end
     returning id`,
    [app, e.ticketId.slice(0, 40), contactId, subject?.slice(0, 200) ?? null, e.status, url?.slice(0, 500) ?? null, e.kind === 'resolved'],
  );
  const ticketRowId = row.rows[0]!.id;
  if (!contactId) return { status: 'no_match', kind: e.kind, reason: 'customer_is_not_a_contact', summary, dedupeParts, ticketRowId };
  const payload = { app, ticket_number: e.ticketId, subject, status: e.status, url };
  if (e.kind === 'created' && !prev) return { status: 'applied', kind: e.kind, contactId, summary, dedupeParts, ticketRowId, domainEvent: { type: 'ticket.created', payload } };
  if (resolvedNow) return { status: 'applied', kind: e.kind, contactId, summary, dedupeParts, ticketRowId, domainEvent: { type: 'ticket.resolved', payload } };
  return { status: 'applied', kind: e.kind, contactId, summary, dedupeParts, ticketRowId };
}

/** Disconnect a helpdesk: its address stops working and the stored API key is wiped. */
export async function disconnectHelpdesk(pool: Pool, vault: CredentialVault, actor: Actor, app: string): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isHelpdeskApp(app)) throw new HelpdeskError('invalid', 'Unknown helpdesk.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; credential_id: string | null }>(
      `select id, credential_id from app_integrations where app = $1 and status = 'active' for update`,
      [app],
    );
    if (r.rows[0]) await db.query(`update app_integrations set status = 'disconnected', credential_id = null where id = $1`, [r.rows[0].id]);
    if (!r.rows[0]) throw new HelpdeskError('not_found', `${HELPDESK_INFO[app].name} is not connected.`);
    if (r.rows[0].credential_id) await vault.revoke(db, r.rows[0].credential_id);
    await audit(db, actor, 'integration.disconnected', 'app_integrations', r.rows[0].id, { app });
  });
}
