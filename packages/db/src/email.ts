import { randomBytes } from 'node:crypto';
import {
  CAMPAIGN_UNFILLABLE,
  EMAIL_LIMITS,
  STARTER_EMAILS,
  SUGGESTED_DMARC,
  assertCan,
  complaintVerdict,
  domainSendable,
  emailVariablesUsed,
  formatFrom,
  isEmailAddress,
  newLinkCode,
  normaliseDomain,
  organisationalDomain,
  parseDmarc,
  parseEmailBlocks,
  renderEmail,
  trackedDestination,
  validateEmailTemplate,
  warmupDailyCap,
  type DmarcState,
  type DnsRecord,
  type EmailBlock,
  type EmailPurpose,
  type EmailTemplateDraft,
  type EmailProductCard,
  type EmailValues,
  type RenderedEmail,
  type WorkspaceRole,
} from '@nudgely/core';
import type { EmailProvider, NormalizedEvent } from '@nudgely/core/ports';
import { accountHeldOutSql } from './holdouts';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Email (BUILD-PLAN A7, doc 03 F-06, doc 07 §5): sending domains, block templates, the send
 * gate shared by campaigns and journeys, provider events (bounces, complaints) and one-click
 * unsubscribe. Provider calls are passed in, so this module never holds a key.
 */
export class EmailError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'exists' | 'provider' | 'not_configured',
    message: string,
  ) {
    super(message);
    this.name = 'EmailError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const SANDBOX_EMAIL_DOMAIN = 'test.nudgely.local';
/** Rendered HTML kept on the message for "view this email" (bigger emails keep subject and text only). */
const MAX_STORED_HTML = 100_000;

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

// ---------------------------------------------------------------------------
// Senders (sending domains)
// ---------------------------------------------------------------------------
export interface EmailSender {
  id: string;
  provider: string;
  sandbox: boolean;
  status: 'pending' | 'active' | 'restricted' | 'disconnected' | 'error';
  domain: string;
  fromAddress: string;
  fromName: string;
  replyTo: string | null;
  records: DnsRecord[];
  dmarc: DmarcState;
  /** The DMARC record to add when none exists. */
  suggestedDmarc: { type: 'TXT'; name: string; value: string };
  missing: string[];
  checkedAt: Date | null;
  connectedAt: Date | null;
  lastError: string | null;
  warmupCap: number | null;
  sentToday: number;
}

interface SenderRow {
  id: string;
  provider: string;
  status: EmailSender['status'];
  email_domain: string;
  from_address: string;
  config: { provider_domain_id?: string; from_name?: string; reply_to?: string | null; last_error?: string | null };
  domain_verification: { records?: DnsRecord[]; dmarc?: DmarcState } | null;
  last_health_check_at: Date | null;
  connected_at: Date | null;
  sent_today: number;
}
const SENDER_COLS = `id, provider, status, email_domain::text, from_address::text, config, domain_verification, last_health_check_at, connected_at,
  (select count(*)::int from messages m where m.channel_account_id = channel_accounts.id and m.purpose = 'marketing'
     and m.status in ('sending', 'sent', 'delivered', 'read') and m.created_at >= ${istDayStartSql()}) as sent_today`;

/** Midnight in India as a timestamptz expression (warm-up caps count per Indian calendar day). */
function istDayStartSql(): string {
  return `(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
}

function toSender(r: SenderRow): EmailSender {
  const records = r.domain_verification?.records ?? [];
  const dmarc = r.domain_verification?.dmarc ?? { present: false, policy: null };
  const sandbox = r.provider === 'sandbox';
  return {
    id: r.id,
    provider: r.provider,
    sandbox,
    status: r.status,
    domain: r.email_domain,
    fromAddress: r.from_address,
    fromName: r.config.from_name ?? '',
    replyTo: r.config.reply_to ?? null,
    records,
    dmarc,
    suggestedDmarc: SUGGESTED_DMARC(organisationalDomain(r.email_domain)),
    missing: sandbox ? [] : domainSendable(records, dmarc).missing,
    checkedAt: r.last_health_check_at,
    connectedAt: r.connected_at,
    lastError: r.config.last_error ?? null,
    warmupCap: sandbox ? null : warmupDailyCap(r.connected_at),
    sentToday: r.sent_today,
  };
}

export async function listEmailSenders(pool: Pool, actor: Actor): Promise<EmailSender[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<SenderRow>(`select ${SENDER_COLS} from channel_accounts where channel = 'email' and status <> 'disconnected' order by created_at`);
    return r.rows.map(toSender);
  });
}

/** The sender used for sends: the first active one (a brand normally has one). */
async function activeSender(db: Queryable): Promise<EmailSender | null> {
  const r = await db.query<SenderRow>(
    `select ${SENDER_COLS} from channel_accounts where channel = 'email' and status = 'active' order by (provider = 'sandbox'), created_at limit 1`,
  );
  return r.rows[0] ? toSender(r.rows[0]) : null;
}

export interface SenderInput {
  domain: string;
  fromName: string;
  /** The part before @ (hello, news, orders...). */
  fromLocal: string;
  replyTo?: string | null;
}

function cleanSender(input: SenderInput, domain: string) {
  const local = input.fromLocal.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._+-]{0,40}$/.test(local)) throw new EmailError('invalid', 'Use letters, numbers, dots or dashes before the @ (for example hello).');
  const fromName = input.fromName.replace(/[\r\n"<>]/g, '').trim().slice(0, 60);
  if (!fromName) throw new EmailError('invalid', 'Enter the name customers see (usually your brand name).');
  const replyTo = input.replyTo?.trim() || null;
  if (replyTo && !isEmailAddress(replyTo)) throw new EmailError('invalid', 'The reply-to address does not look right.');
  return { fromAddress: `${local}@${domain}`, fromName, replyTo };
}

/**
 * Adds a sending domain at the provider and stores the DNS records to publish. It starts
 * `pending`; checkEmailDomain makes it `active` once DKIM, SPF and DMARC are in place.
 */
export async function addEmailDomain(pool: Pool, actor: Actor, input: SenderInput, provider: EmailProvider | null): Promise<EmailSender> {
  assertCan(actor.role, 'channels.manage');
  if (!provider) throw new EmailError('not_configured', 'Email sending is not set up on this server yet (RESEND_API_KEY).');
  const domain = normaliseDomain(input.domain);
  if (!domain) throw new EmailError('invalid', 'Enter a domain you own, such as mail.yourbrand.in (not a Gmail or Yahoo address).');
  const s = cleanSender(input, domain);
  const existing = await withWorkspace(pool, ctx(actor), (db) =>
    db.query(`select 1 from channel_accounts where channel = 'email' and email_domain = $1 and status <> 'disconnected'`, [domain]),
  );
  if (existing.rowCount) throw new EmailError('exists', `${domain} is already added.`);
  const created = await provider.createDomain(
    { workspaceId: actor.workspaceId, channelAccountId: 'new', requestId: 'add-domain', credentials: { use: () => Promise.reject(new Error('n/a')) } },
    domain,
  );
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<SenderRow>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, email_domain, from_address, domain_verification, config)
       values ($1, 'email', $2, $3, 'pending', $4, $5, $6, $7)
       returning ${SENDER_COLS}`,
      [actor.workspaceId, provider.id, domain, domain, s.fromAddress, { records: created.records, dmarc: { present: false, policy: null } },
       { provider_domain_id: created.providerDomainId, from_name: s.fromName, reply_to: s.replyTo }],
    );
    const sender = toSender(r.rows[0]!);
    await audit(db, actor, 'email.domain_added', 'channel_accounts', sender.id, { domain });
    return sender;
  });
}

/** A test sender: verified at once, delivers nowhere (simulated receipts). */
export async function addSandboxEmail(pool: Pool, actor: Actor): Promise<EmailSender> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const has = await db.query(`select 1 from channel_accounts where channel = 'email' and provider = 'sandbox' and status <> 'disconnected'`);
    if (has.rowCount) throw new EmailError('exists', 'This workspace already has a test email sender.');
    const name = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId])).rows[0]?.name ?? 'Test';
    const r = await db.query<SenderRow>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, email_domain, from_address, domain_verification,
                                     config, connected_at, last_health_check_at)
       values ($1, 'email', 'sandbox', 'Test email sender', 'active', $2, $3, $4, $5, now(), now())
       returning ${SENDER_COLS}`,
      [actor.workspaceId, SANDBOX_EMAIL_DOMAIN, `hello@${SANDBOX_EMAIL_DOMAIN}`, { records: [], dmarc: { present: true, policy: 'none' } },
       { sandbox: true, from_name: name.slice(0, 60), reply_to: null }],
    );
    const sender = toSender(r.rows[0]!);
    await audit(db, actor, 'email.sandbox_added', 'channel_accounts', sender.id, {});
    return sender;
  });
}

export async function updateEmailSender(pool: Pool, actor: Actor, id: string, input: Omit<SenderInput, 'domain'>): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(id)) throw new EmailError('not_found', 'Sender not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ email_domain: string }>(`select email_domain::text from channel_accounts where id = $1 and channel = 'email' and status <> 'disconnected'`, [id]);
    if (!cur.rows[0]) throw new EmailError('not_found', 'Sender not found.');
    const s = cleanSender({ ...input, domain: cur.rows[0].email_domain }, cur.rows[0].email_domain);
    await db.query(
      `update channel_accounts set from_address = $2, config = config || jsonb_build_object('from_name', $3::text, 'reply_to', $4::text), updated_at = now() where id = $1`,
      [id, s.fromAddress, s.fromName, s.replyTo],
    );
    await audit(db, actor, 'email.sender_updated', 'channel_accounts', id, { from: s.fromAddress });
  });
}

export async function removeEmailSender(pool: Pool, actor: Actor, id: string, provider: EmailProvider | null): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(id)) throw new EmailError('not_found', 'Sender not found.');
  const row = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ provider: string; config: SenderRow['config'] }>(
      `update channel_accounts set status = 'disconnected', updated_at = now() where id = $1 and channel = 'email' and status <> 'disconnected' returning provider, config`,
      [id],
    );
    if (!r.rows[0]) throw new EmailError('not_found', 'Sender not found.');
    await audit(db, actor, 'email.sender_removed', 'channel_accounts', id, {});
    return r.rows[0];
  });
  // Best effort: the domain stays verified at the provider otherwise, which is harmless.
  if (provider && row.config.provider_domain_id)
    await provider.deleteDomain({ workspaceId: actor.workspaceId, channelAccountId: id, requestId: 'remove', credentials: { use: () => Promise.reject(new Error('n/a')) } }, row.config.provider_domain_id).catch(() => undefined);
}

export type TxtResolver = (name: string) => Promise<string[][]>;

/**
 * Re-reads DKIM/SPF status from the provider and DMARC from public DNS, then sets the status:
 * active when everything is in place (connected_at stamped the first time), pending while
 * records are missing, error when a domain that was sending loses a record (alert + pause).
 */
export async function checkEmailDomain(
  pool: Pool,
  workspaceId: string,
  accountId: string,
  deps: { provider: EmailProvider; resolveTxt: TxtResolver; actor?: Actor },
): Promise<EmailSender | null> {
  if (deps.actor) assertCan(deps.actor.role, 'channels.manage');
  if (!isUuid(accountId)) return null;
  const row = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (await db.query<SenderRow>(`select ${SENDER_COLS} from channel_accounts where id = $1 and channel = 'email' and status <> 'disconnected'`, [accountId])).rows[0],
  );
  if (!row || row.provider === 'sandbox') return row ? toSender(row) : null;
  const domainId = row.config.provider_domain_id;
  let records = row.domain_verification?.records ?? [];
  let lastError: string | null = null;
  const pctx = { workspaceId, channelAccountId: accountId, requestId: 'check', credentials: { use: () => Promise.reject(new Error('n/a')) } };
  try {
    if (domainId) {
      await deps.provider.verifyDomain(pctx, domainId).catch(() => undefined);
      records = (await deps.provider.getDomain(pctx, domainId)).records;
    }
  } catch (err) {
    lastError = String((err as { providerCode?: string }).providerCode ?? (err as Error).message ?? 'provider_error').slice(0, 60);
  }
  let dmarc: DmarcState = { present: false, policy: null };
  try {
    dmarc = parseDmarc(await deps.resolveTxt(`_dmarc.${organisationalDomain(row.email_domain)}`));
  } catch {
    dmarc = { present: false, policy: null };
  }
  const ok = !lastError && domainSendable(records, dmarc).ok;
  const status: EmailSender['status'] = ok ? 'active' : row.status === 'active' ? 'error' : row.status === 'error' ? 'error' : 'pending';
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<SenderRow>(
      `update channel_accounts set status = $2, domain_verification = $3, last_health_check_at = now(),
              connected_at = case when $2 = 'active' then coalesce(connected_at, now()) else connected_at end,
              config = config || jsonb_build_object('last_error', $4::text), updated_at = now()
        where id = $1 returning ${SENDER_COLS}`,
      [accountId, status, { records, dmarc }, lastError ?? (status === 'error' ? 'dns_record_missing' : null)],
    );
    if (row.status === 'active' && status === 'error') {
      await db.query(
        `insert into notifications (workspace_id, user_id, type, payload)
         select $1, m.user_id, 'email_domain_broken', $2 from workspace_members m where m.role::text in ('owner', 'admin')`,
        [workspaceId, { domain: row.email_domain }],
      );
    }
    if (row.status !== 'active' && status === 'active') {
      await db.query(
        `insert into notifications (workspace_id, user_id, type, payload)
         select $1, m.user_id, 'email_domain_verified', $2 from workspace_members m where m.role::text in ('owner', 'admin', 'marketer')`,
        [workspaceId, { domain: row.email_domain }],
      );
    }
    return toSender(r.rows[0]!);
  });
}

export async function emailSendersToCheck(pool: Pool, limit = 500): Promise<Array<{ workspaceId: string; accountId: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_account_id: string }>(`select out_workspace_id, out_account_id from app.email_senders_to_check($1)`, [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, accountId: x.out_account_id }));
  });
}

// ---------------------------------------------------------------------------
// Footer settings
// ---------------------------------------------------------------------------
export interface EmailSettings {
  address: string | null;
  privacyUrl: string | null;
}

export async function getEmailSettings(pool: Pool, actor: Actor): Promise<EmailSettings> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ email_footer_address: string | null; privacy_url: string | null }>(`select email_footer_address, privacy_url from workspace_settings limit 1`);
    return { address: r.rows[0]?.email_footer_address ?? null, privacyUrl: r.rows[0]?.privacy_url ?? null };
  });
}

export async function saveEmailSettings(pool: Pool, actor: Actor, input: EmailSettings): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const address = input.address?.replace(/\s+\n/g, '\n').trim().slice(0, 300) || null;
  const privacyUrl = input.privacyUrl?.trim() || null;
  if (privacyUrl && !/^https:\/\/\S+$/.test(privacyUrl)) throw new EmailError('invalid', 'The privacy notice link must start with https://.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into workspace_settings (workspace_id, email_footer_address, privacy_url, updated_by) values ($1, $2, $3, $4)
       on conflict (workspace_id) do update set email_footer_address = excluded.email_footer_address, privacy_url = excluded.privacy_url,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, address, privacyUrl, actor.userId],
    );
  });
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
export interface EmailTemplate extends EmailTemplateDraft {
  id: string;
  starterKey: string | null;
  updatedAt: Date;
  sentCount: number;
}

interface TemplateRow {
  id: string;
  name: string;
  purpose: EmailPurpose;
  subject: string;
  preheader: string;
  blocks: unknown;
  starter_key: string | null;
  updated_at: Date;
  sent: number;
}
const TPL_COLS = `id, name, purpose::text as purpose, subject, preheader, blocks, starter_key, updated_at,
  (select count(*)::int from messages m where m.email_template_id = email_templates.id and m.status in ('sent', 'delivered', 'read')) as sent`;
const toTemplate = (r: TemplateRow): EmailTemplate => ({
  id: r.id,
  name: r.name,
  purpose: r.purpose,
  subject: r.subject,
  preheader: r.preheader,
  blocks: parseEmailBlocks(r.blocks),
  starterKey: r.starter_key,
  updatedAt: r.updated_at,
  sentCount: r.sent,
});

export async function listEmailTemplates(pool: Pool, actor: Actor): Promise<EmailTemplate[]> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) =>
    (await db.query<TemplateRow>(`select ${TPL_COLS} from email_templates where archived_at is null order by updated_at desc`)).rows.map(toTemplate),
  );
}

export async function getEmailTemplate(pool: Pool, actor: Actor, id: string): Promise<EmailTemplate | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<TemplateRow>(`select ${TPL_COLS} from email_templates where id = $1 and archived_at is null`, [id]);
    return r.rows[0] ? toTemplate(r.rows[0]) : null;
  });
}

function cleanTemplate(input: { name: string; purpose: string; subject: string; preheader: string; blocks: unknown }): EmailTemplateDraft {
  const t: EmailTemplateDraft = {
    name: input.name.replace(/\s+/g, ' ').trim().slice(0, EMAIL_LIMITS.name),
    purpose: input.purpose === 'transactional' ? 'transactional' : 'marketing',
    subject: input.subject.replace(/[\r\n]+/g, ' ').trim(),
    preheader: input.preheader.replace(/[\r\n]+/g, ' ').trim(),
    blocks: parseEmailBlocks(input.blocks),
  };
  const problems = validateEmailTemplate(t);
  if (problems.length) throw new EmailError('invalid', problems.join(' '));
  return t;
}

/** Creates (no id) or updates a template. Returns its id. */
export async function saveEmailTemplate(
  pool: Pool,
  actor: Actor,
  input: { id?: string | null; name: string; purpose: string; subject: string; preheader: string; blocks: unknown },
): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const t = cleanTemplate(input);
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (input.id) {
      if (!isUuid(input.id)) throw new EmailError('not_found', 'Email not found.');
      const r = await db.query(
        `update email_templates set name = $2, purpose = $3, subject = $4, preheader = $5, blocks = $6, updated_at = now()
          where id = $1 and archived_at is null`,
        [input.id, t.name, t.purpose, t.subject, t.preheader, JSON.stringify(t.blocks)],
      );
      if (!r.rowCount) throw new EmailError('not_found', 'Email not found.');
      await audit(db, actor, 'email_template.updated', 'email_templates', input.id, { name: t.name });
      return input.id;
    }
    const r = await db.query<{ id: string }>(
      `insert into email_templates (workspace_id, name, purpose, subject, preheader, blocks, created_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [actor.workspaceId, t.name, t.purpose, t.subject, t.preheader, JSON.stringify(t.blocks), actor.userId],
    );
    await audit(db, actor, 'email_template.created', 'email_templates', r.rows[0]!.id, { name: t.name });
    return r.rows[0]!.id;
  });
}

export async function archiveEmailTemplate(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new EmailError('not_found', 'Email not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const used = await db.query<{ name: string }>(
      `select name from campaigns where email_template_id = $1 and status in ('scheduled', 'running') limit 1`,
      [id],
    );
    if (used.rows[0]) throw new EmailError('invalid', `Campaign “${used.rows[0].name}” is about to send this email. Unschedule it first.`);
    const r = await db.query(`update email_templates set archived_at = now(), updated_at = now() where id = $1 and archived_at is null`, [id]);
    if (!r.rowCount) throw new EmailError('not_found', 'Email not found.');
    await audit(db, actor, 'email_template.archived', 'email_templates', id, {});
  });
}

/** Copies a starter email into the workspace (or returns the existing copy). */
export async function createStarterEmail(pool: Pool, actor: Actor, key: string): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const s = STARTER_EMAILS.find((x) => x.key === key);
  if (!s) throw new EmailError('not_found', 'Unknown starter email.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const have = await db.query<{ id: string }>(`select id from email_templates where starter_key = $1 and archived_at is null limit 1`, [key]);
    if (have.rows[0]) return have.rows[0].id;
    const r = await db.query<{ id: string }>(
      `insert into email_templates (workspace_id, name, purpose, subject, preheader, blocks, starter_key, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [actor.workspaceId, s.name, s.purpose, s.subject, s.preheader, JSON.stringify(s.blocks), key, actor.userId],
    );
    await audit(db, actor, 'email_template.created', 'email_templates', r.rows[0]!.id, { starter: key });
    return r.rows[0]!.id;
  });
}

// ---------------------------------------------------------------------------
// Rendering a send
// ---------------------------------------------------------------------------
export interface EmailSendRequest {
  messageId: string;
  accountId: string;
  provider: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
}

interface Brand {
  name: string;
  shopUrl: string | null;
  address: string | null;
  privacyUrl: string | null;
  welcomeCode: string | null;
}

async function brandOf(db: Queryable, workspaceId: string): Promise<Brand> {
  const r = await db.query<{ name: string; shop_domain: string | null; address: string | null; privacy_url: string | null; welcome_code: string | null }>(
    `select w.name,
            (select s.shop_domain::text from stores s where s.status = 'active' order by s.created_at limit 1) as shop_domain,
            ws.email_footer_address as address, ws.privacy_url, ws.welcome_code
       from workspaces w left join workspace_settings ws on ws.workspace_id = w.id where w.id = $1`,
    [workspaceId],
  );
  const b = r.rows[0];
  const shop = b?.shop_domain && !b.shop_domain.startsWith('test-') ? `https://${b.shop_domain}` : null;
  return { name: b?.name ?? '', shopUrl: shop, address: b?.address ?? null, privacyUrl: b?.privacy_url ?? null, welcomeCode: b?.welcome_code ?? null };
}

const newToken = () => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < 24) for (const b of randomBytes(32)) if (b < 248 && out.length < 24) out += A[b % 62];
  return out;
};

/**
 * Renders one email for one message: an unsubscribe token (marketing), a tracked short link for
 * each button and linked image, and the rendered copy stored on the message.
 */
export async function prepareEmail(
  db: Queryable,
  workspaceId: string,
  m: { id: string; contactId: string; to: string },
  t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks' | 'purpose'>,
  values: EmailValues,
  opts: {
    linkBase: string;
    utm: { medium: string; campaign: string; id: string };
    source?: { type: 'journey'; id: string; nodeId: string };
    /** G4: product cards for a products block (picked for this recipient). */
    products?: EmailProductCard[];
  },
): Promise<RenderedEmail> {
  const brand = await brandOf(db, workspaceId);
  const filled: EmailValues = { shop_name: brand.name, shop_url: brand.shopUrl, welcome_code: brand.welcomeCode, ...values };
  let unsubscribeUrl: string | null = null;
  if (t.purpose === 'marketing') {
    const have = await db.query<{ token: string }>(`select token from email_unsubscribes where message_id = $1 limit 1`, [m.id]);
    let token = have.rows[0]?.token;
    if (!token) {
      token = newToken();
      await db.query(
        `insert into email_unsubscribes (token, workspace_id, contact_id, message_id, message_created_at)
         select $1, $2, $3, id, created_at from messages where id = $4`,
        [token, workspaceId, m.contactId, m.id],
      );
    }
    unsubscribeUrl = `${opts.linkBase}/u/${token}`;
  }
  const footer = { brand: brand.name, address: brand.address, unsubscribeUrl, privacyUrl: brand.privacyUrl };
  // First pass finds the links; each gets a short link (reused if the message is retried).
  const urls: string[] = [];
  renderEmail(t, filled, footer, { link: (url) => (urls.push(url), url), products: opts.products });
  const codes: string[] = [];
  if (urls.length) {
    const have = await db.query<{ code: string }>(`select code from short_links where message_id = $1 order by created_at, code`, [m.id]);
    if (have.rows.length === urls.length) codes.push(...have.rows.map((x) => x.code));
    else {
      for (const url of urls) {
        const code = newLinkCode();
        const utm = { source: 'email', medium: opts.utm.medium, campaign: opts.utm.campaign, id: opts.utm.id };
        await db.query(
          `insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at, source_type, source_id, node_id)
           select $1, $2, id, created_at, $3, now() + interval '180 days', $4, $5, $6 from messages where id = $7`,
          [workspaceId, code, trackedDestination(url, utm, code), opts.source?.type ?? null, opts.source?.id ?? null, opts.source?.nodeId ?? null, m.id],
        );
        codes.push(code);
      }
    }
  }
  const rendered = renderEmail(t, filled, footer, { link: (_url, i) => `${opts.linkBase}/l/${codes[i]}`, products: opts.products });
  await db.query(`update messages set rendered = $2 where id = $1`, [
    m.id,
    { kind: 'email', subject: rendered.subject, preheader: rendered.preheader, text: rendered.text, ...(rendered.html.length <= MAX_STORED_HTML ? { html: rendered.html } : {}) },
  ]);
  return rendered;
}

/**
 * Why a contact cannot get this email right now (null = may send). Shared by campaigns and
 * journeys: live contact with an email, not suppressed, consent for the purpose, no pending
 * unsubscribe, frequency caps for marketing.
 */
export async function emailGate(
  db: Queryable,
  contactId: string,
  purpose: EmailPurpose,
  opts: { cap?: number; weeklyCap?: number; excludeMessageId?: string } = {},
): Promise<{ reason: string | null; email: string | null; firstName: string | null }> {
  const r = await db.query<{ email: string | null; first_name: string | null; live: boolean; suppressed: boolean; marketing: string | null; transactional: string | null; pending_unsub: boolean; day: number; week: number; held_out: boolean }>(
    `select c.email::text as email, c.first_name, ${accountHeldOutSql('c.id')} as held_out,
            (c.deleted_at is null and c.pseudonymised_at is null) as live,
            exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'email'
                      and (s.expires_at is null or s.expires_at > now())
                     where i.contact_id = c.id and i.type = 'email' and lower(i.value) = lower(c.email::text)) as suppressed,
            (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'email' and k.purpose = 'marketing' and (k.expires_at is null or k.expires_at > now())) as marketing,
            (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'email' and k.purpose = 'transactional') as transactional,
            exists (select 1 from email_unsubscribes u where u.contact_id = c.id and u.unsubscribed_at is not null and u.applied_at is null) as pending_unsub,
            (select count(*)::int from messages g where g.contact_id = c.id and g.channel = 'email' and g.purpose = 'marketing'
               and g.status in ('sending', 'sent', 'delivered', 'read') and g.created_at > now() - interval '24 hours' and g.id is distinct from $2) as day,
            (select count(*)::int from messages g where g.contact_id = c.id and g.channel = 'email' and g.purpose = 'marketing'
               and g.status in ('sending', 'sent', 'delivered', 'read') and g.created_at > now() - interval '7 days' and g.id is distinct from $2) as week
       from contacts c where c.id = $1`,
    [contactId, opts.excludeMessageId ?? null],
  );
  const c = r.rows[0];
  const out = (reason: string | null) => ({ reason, email: c?.email ?? null, firstName: c?.first_name ?? null });
  if (!c || !c.live || !c.email || !isEmailAddress(c.email)) return out('invalid_recipient');
  if (c.suppressed) return out('suppressed');
  if (purpose === 'marketing') {
    if (c.marketing !== 'granted' || c.pending_unsub) return out('no_consent');
    // G1: the account holdout applies to every marketing email (campaign send, backups, journeys).
    if (c.held_out) return out('held_out');
    if ((opts.cap && c.day >= opts.cap) || (opts.weeklyCap && c.week >= opts.weeklyCap)) return out('frequency_cap');
  } else if (c.transactional === 'withdrawn' || !(c.transactional === 'granted' || c.marketing === 'granted')) {
    return out('no_consent');
  }
  return out(null);
}

/** SQL classifying a segment's contacts for an email campaign (review counts and the snapshot). */
export function classifiedEmail(where: string, live: string, gate = ''): string {
  return `with m as (select c.id, c.email::text as email from contacts c where ${live} and (${where})),
  x as (
    select m.id, m.email,
      case
        when m.email is null or m.email !~ '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' then 'invalid_recipient'
        when exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'email'
                       and (s.expires_at is null or s.expires_at > now())
                      where i.contact_id = m.id and i.type = 'email' and lower(i.value) = lower(m.email)) then 'suppressed'
        when coalesce((select k.status::text from consents k where k.contact_id = m.id and k.channel = 'email' and k.purpose = 'marketing'), '') <> 'granted'
          or exists (select 1 from email_unsubscribes u where u.contact_id = m.id and u.unsubscribed_at is not null and u.applied_at is null) then 'no_consent'
        ${gate}
      end as skip
    from m)`;
}

/** Template problems for a one-off campaign (placeholders it has no data for). */
export function campaignTemplateProblems(t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks' | 'purpose'>): string[] {
  const p: string[] = [];
  const missing = emailVariablesUsed(t).filter((v) => CAMPAIGN_UNFILLABLE.includes(v));
  if (missing.length) p.push(`This email uses ${missing.map((v) => `{{${v}}}`).join(', ')}, which only journeys can fill. Remove them for a campaign.`);
  if (t.purpose !== 'marketing') p.push('Campaigns send marketing email. Choose a marketing email (order emails go out from journeys).');
  return p;
}

/** Sending health for marketing email: warm-up allowance today and the 7-day complaint verdict. */
export async function emailSendingHealth(db: Queryable, sender: EmailSender): Promise<{ allowanceToday: number | null; complaints: 'ok' | 'warn' | 'pause' }> {
  const r = await db.query<{ delivered: number; complaints: number }>(
    `select count(*) filter (where e.event_type = 'delivered')::int as delivered, count(*) filter (where e.event_type = 'complained')::int as complaints
       from message_events e join messages m on m.id = e.message_id and m.created_at = e.message_created_at
      where m.channel = 'email' and m.channel_account_id = $1 and e.occurred_at > now() - interval '7 days'`,
    [sender.id],
  );
  const verdict = sender.sandbox ? 'ok' : complaintVerdict(r.rows[0]?.delivered ?? 0, r.rows[0]?.complaints ?? 0);
  const allowance = sender.warmupCap == null ? null : Math.max(0, sender.warmupCap - sender.sentToday);
  return { allowanceToday: allowance, complaints: verdict };
}

export { activeSender as activeEmailSender };

/** "From" and reply-to for a sender. */
export function senderHeaders(s: EmailSender): { from: string; replyTo?: string } {
  return { from: formatFrom(s.fromName, s.fromAddress), ...(s.replyTo ? { replyTo: s.replyTo } : {}) };
}

export async function emailTemplateRow(db: Queryable, id: string): Promise<(EmailTemplateDraft & { id: string }) | null> {
  if (!isUuid(id)) return null;
  const r = await db.query<TemplateRow>(`select ${TPL_COLS} from email_templates where id = $1 and archived_at is null`, [id]);
  return r.rows[0] ? toTemplate(r.rows[0]) : null;
}

/** Next midnight in India: when a warm-up allowance resets. */
export function nextIstMidnight(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  const next = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) - 5.5 * 3_600_000;
  return new Date(next + 60_000);
}

// ---------------------------------------------------------------------------
// Test send
// ---------------------------------------------------------------------------
/** Renders a template with sample values and sends it to the person testing (not recorded as a message). */
export async function sendTestEmail(
  pool: Pool,
  actor: Actor,
  templateId: string,
  to: string,
  send: (provider: string, req: Omit<EmailSendRequest, 'messageId'>) => Promise<{ ok: boolean; errorCode?: string }>,
): Promise<{ sandbox: boolean }> {
  assertCan(actor.role, 'templates.write');
  if (!isEmailAddress(to)) throw new EmailError('invalid', 'Enter an email address to send the test to.');
  const prepared = await withWorkspace(pool, ctx(actor), async (db) => {
    const t = await emailTemplateRow(db, templateId);
    if (!t) throw new EmailError('not_found', 'Email not found.');
    const sender = await activeSender(db);
    if (!sender) throw new EmailError('invalid', 'Add a sending domain first (Settings → Channels → Email).');
    const brand = await brandOf(db, actor.workspaceId);
    const r = renderEmail(
      t,
      { first_name: 'Asha', shop_name: brand.name, shop_url: brand.shopUrl ?? 'https://example.com', welcome_code: brand.welcomeCode ?? 'WELCOME10', order_name: '#1001', order_total: '₹1,299', checkout_url: brand.shopUrl ?? 'https://example.com' },
      { brand: brand.name, address: brand.address, unsubscribeUrl: t.purpose === 'marketing' ? 'https://example.com/unsubscribe-test' : null, privacyUrl: brand.privacyUrl },
    );
    return { sender, r };
  });
  const out = await send(prepared.sender.provider, {
    accountId: prepared.sender.id,
    provider: prepared.sender.provider,
    ...senderHeaders(prepared.sender),
    to: to.trim(),
    subject: `[Test] ${prepared.r.subject}`,
    html: prepared.r.html,
    text: prepared.r.text,
    headers: {},
  });
  if (!out.ok) throw new EmailError('provider', `The test email was not sent (${out.errorCode ?? 'provider error'}).`);
  return { sandbox: prepared.sender.sandbox };
}

// ---------------------------------------------------------------------------
// Provider events (bounces, complaints, delivery) and unsubscribes
// ---------------------------------------------------------------------------
const ORDER: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

/** Applies one email event (from the webhook or the test sender). Returns what changed. */
export async function applyEmailEvent(db: Queryable, workspaceId: string, ev: Extract<NormalizedEvent, { kind: 'email_event' }>): Promise<string> {
  const r = await db.query<{ id: string; created_at: Date; status: string; contact_id: string | null; to_address: string | null; purpose: string; channel_account_id: string }>(
    `select id, created_at, status::text, contact_id, to_address, purpose::text, channel_account_id from messages
      where channel = 'email' and (provider_message_id = $1 or ($2::uuid is not null and id = $2::uuid))
      order by (provider_message_id = $1) desc limit 1`,
    [ev.providerMessageId, ev.messageId && isUuid(ev.messageId) ? ev.messageId : null],
  );
  const m = r.rows[0];
  if (!m) return 'unknown_message';
  const event = async (type: string, extra: { error?: string | null; provider?: string | null } = {}) =>
    db.query(
      `insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status, error_code)
       select $1, $2, id, created_at, $4::message_event_type, $5, $6 from messages where id = $3`,
      [workspaceId, ev.occurredAt, m.id, type, extra.provider ?? ev.type, extra.error ?? null],
    );
  const forward = async (status: 'delivered' | 'read', col: 'delivered_at' | 'read_at') => {
    if ((ORDER[m.status] ?? 9) < ORDER[status]!)
      await db.query(`update messages set status = $2::message_status, ${col} = coalesce(${col}, $3), updated_at = now() where id = $1`, [m.id, status, ev.occurredAt]);
    else await db.query(`update messages set ${col} = coalesce(${col}, $2), updated_at = now() where id = $1`, [m.id, ev.occurredAt]);
  };
  const suppress = async (reason: string, expiresDays: number | null) => {
    if (!m.contact_id || !m.to_address) return;
    await db.query(
      `insert into suppression_list (workspace_id, channel, address_hmac, address, reason, source, expires_at)
       select $1, 'email', i.value_hmac, i.value, $2, 'email_event',
              case when $3::int is null then null else now() + make_interval(days => $3::int) end
         from contact_identities i where i.contact_id = $4 and i.type = 'email' and lower(i.value) = lower($5) limit 1
       on conflict (workspace_id, channel, address_hmac) do update set reason = excluded.reason, expires_at = excluded.expires_at,
         source = excluded.source
         where suppression_list.expires_at is not null`,
      [workspaceId, reason, expiresDays, m.contact_id, m.to_address],
    );
  };
  switch (ev.type) {
    case 'sent':
    case 'delayed':
      return 'ignored';
    case 'delivered':
      await forward('delivered', 'delivered_at');
      await event('delivered');
      return 'delivered';
    case 'opened':
      // Opens are unreliable (image blocking, privacy proxies): shown as such in reports.
      await forward('read', 'read_at');
      await event('opened');
      return 'opened';
    case 'clicked':
      await db.query(`update messages set first_clicked_at = coalesce(first_clicked_at, $2) where id = $1`, [m.id, ev.occurredAt]);
      await event('clicked');
      return 'clicked';
    case 'failed':
      await db.query(
        `update messages set status = 'failed', error_code = coalesce(error_code, $2), failed_at = coalesce(failed_at, $3), updated_at = now()
          where id = $1 and status in ('sending', 'sent')`,
        [m.id, ev.detail ?? 'provider_failed', ev.occurredAt],
      );
      await event('failed', { error: ev.detail ?? 'provider_failed' });
      return 'failed';
    case 'bounced': {
      await db.query(
        `update messages set status = 'failed', error_code = $2, error_message = $3, failed_at = coalesce(failed_at, $4), updated_at = now()
          where id = $1`,
        [m.id, ev.bounceType === 'hard' ? 'hard_bounce' : 'soft_bounce', ev.detail ?? null, ev.occurredAt],
      );
      await event('bounced', { error: ev.bounceType === 'hard' ? 'hard_bounce' : 'soft_bounce' });
      if (ev.bounceType === 'hard') {
        await suppress('hard_bounce', null);
        return 'hard_bounce';
      }
      const soft = await db.query<{ n: number }>(
        `select count(*)::int as n from message_events e join messages g on g.id = e.message_id and g.created_at = e.message_created_at
          where g.channel = 'email' and lower(g.to_address) = lower($1) and e.event_type = 'bounced' and e.error_code = 'soft_bounce'
            and e.occurred_at > now() - interval '30 days'`,
        [m.to_address ?? ''],
      );
      if ((soft.rows[0]?.n ?? 0) >= 3) {
        await suppress('soft_bounce_repeated', 30);
        return 'soft_bounce_suppressed';
      }
      return 'soft_bounce';
    }
    case 'complained': {
      await event('complained');
      await suppress('complaint', null);
      if (m.contact_id) {
        const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'email' and purpose = 'marketing'`, [m.contact_id]);
        if (cur.rows[0] && cur.rows[0].status !== 'withdrawn')
          await db.query(
            `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
             values ($1, $2, 'email', 'marketing', 'withdraw', 'complaint', 'email_complaint', 'contact', $2, $3, $4)`,
            [workspaceId, m.contact_id, { message_id: m.id }, ev.occurredAt],
          );
      }
      return 'complaint';
    }
  }
}

/** Applies events that did not come through the webhook (the test sender's simulated receipts). */
export async function applyEmailEvents(pool: Pool, workspaceId: string, events: NormalizedEvent[]): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    for (const ev of events) if (ev.kind === 'email_event') await applyEmailEvent(db, workspaceId, ev);
  });
}

const PENDING_EMAIL = `provider = 'resend' and (status = 'received' or (status = 'failed' and attempts < 10))`;

/** Processes stored Resend webhook events for a workspace. */
export async function processEmailEvents(pool: Pool, workspaceId: string, parse: (payload: unknown) => NormalizedEvent[], limit = 200): Promise<{ processed: number; failed: number }> {
  const out = { processed: 0, failed: 0 };
  const ids = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (await db.query<{ id: string }>(`select id from inbound_events where ${PENDING_EMAIL} order by received_at limit $1`, [limit])).rows.map((x) => x.id),
  );
  for (const id of ids) {
    try {
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        const r = await db.query<{ payload: unknown }>(`select payload from inbound_events where id = $1 and ${PENDING_EMAIL} for update skip locked`, [id]);
        if (!r.rows[0]) return;
        for (const ev of parse(r.rows[0].payload)) if (ev.kind === 'email_event') await applyEmailEvent(db, workspaceId, ev);
        await db.query(`update inbound_events set status = 'processed', processed_at = now(), attempts = attempts + 1 where id = $1`, [id]);
      });
      out.processed++;
    } catch (err) {
      out.failed++;
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, last_error = $2 where id = $1`, [id, String((err as Error)?.message ?? err).slice(0, 200)]),
      );
    }
  }
  return out;
}

export async function workspacesWithPendingEmail(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('resend', $1)`, [limit])).rows.map((x) => x.out_workspace_id),
  );
}

export async function workspacesWithPendingUnsubscribes(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_unsubscribes($1)`, [limit])).rows.map((x) => x.out_workspace_id),
  );
}

/**
 * Records unsubscribes made on the public page as consent withdrawals (email × marketing),
 * and ends marketing journeys waiting to email the contact.
 */
export async function applyEmailUnsubscribes(pool: Pool, workspaceId: string): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ token: string; contact_id: string; message_id: string | null; via: string | null; unsubscribed_at: Date }>(
      `select token, contact_id, message_id, via, unsubscribed_at from email_unsubscribes
        where unsubscribed_at is not null and applied_at is null order by unsubscribed_at limit 500 for update skip locked`,
    );
    for (const u of r.rows) {
      const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'email' and purpose = 'marketing'`, [u.contact_id]);
      if (cur.rows[0]?.status !== 'withdrawn')
        await db.query(
          `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
           values ($1, $2, 'email', 'marketing', 'withdraw', 'email_unsubscribe', 'email_unsubscribe', 'contact', $2, $3, $4)`,
          [workspaceId, u.contact_id, { via: u.via, message_id: u.message_id, token_prefix: u.token.slice(0, 4) }, u.unsubscribed_at],
        );
      if (u.message_id)
        await db.query(
          `insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status)
           select $1, $2, id, created_at, 'unsubscribed', $3 from messages where id = $4`,
          [workspaceId, u.unsubscribed_at, u.via, u.message_id],
        );
      await db.query(`update email_unsubscribes set applied_at = now() where token = $1`, [u.token]);
    }
    return r.rows.length;
  });
}

export type { EmailBlock };

/** Brand details the email editor's preview needs. */
export async function emailEditorContext(
  pool: Pool,
  actor: Actor,
): Promise<{ brand: { name: string; shopUrl: string | null; welcomeCode: string | null }; footerAddress: string | null; hasSender: boolean }> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const b = await brandOf(db, actor.workspaceId);
    const s = await activeSender(db);
    return { brand: { name: b.name, shopUrl: b.shopUrl, welcomeCode: b.welcomeCode }, footerAddress: b.address, hasSender: Boolean(s) };
  });
}
