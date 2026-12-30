import { createHash } from 'node:crypto';
import {
  ApiError,
  DraftError,
  EDITOR_TRIGGERS,
  blankDefinition,
  cleanDraft,
  fromMetaComponents,
  invalid,
  isLinkDestination,
  lintTemplate,
  mcpActorLabel,
  notFound,
  parseDraft,
  parseSegmentDefinition,
  slugTemplateName,
  templateMediaIds,
  toMetaComponents,
  validateDefinition,
  variableSlots,
  type JourneyDefinition,
  type TemplateCategory,
  type VariableSpec,
} from '@nudgely/core';
import { apiCtx, requireScope, type ApiPrincipal } from './api-keys';
import { CampaignError, changeCampaignStateIn, scheduleCampaignIn, type CampaignWho } from './campaigns';
import {
  INSTALLABLE_PLAYBOOKS,
  JourneyError,
  REPEATABLE_PLAYBOOKS,
  buildFromPlaybook,
  hasCodConfirmation,
  installNotes,
  journeyProblems,
  latestVersion,
  loadPlaybook,
} from './journeys';
import { LIVE_CONTACT, compileSegment, countWhere, segmentAudienceWhere } from './segments';
import { templateMediaFiles } from './template-media';
import type { SubmitInput } from './templates';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Public API v1, the write side for marketing (E4): template drafts and submission, campaign
 * drafts, scheduling (through the approval step when the brand requires it) and cancelling,
 * segments, journeys from a playbook or the editor's graph, and analytics. Every call checks its
 * scope and runs as actor 'api_key' under RLS. Test keys (pk_test_) run every check inside a
 * transaction that is rolled back, so nothing is stored ("simulated": true).
 */
type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const money = (v: string | number | null | undefined) => Number(v ?? 0).toFixed(2);
const checksum = (body: string) => createHash('sha256').update(body).digest('hex');

function obj(body: unknown): Json {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('The request body must be a JSON object.');
  return body as Json;
}
function str(o: Json, key: string, max: number, required = false): string | null {
  const v = o[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw invalid(`${key} is required.`, key);
    return null;
  }
  if (typeof v !== 'string') throw invalid(`${key} must be a string.`, key);
  if (v.trim().length > max) throw invalid(`${key} must be at most ${max} characters.`, key);
  return v.trim();
}
function uuidParam(o: Json, key: string, required = false): string | null {
  const v = o[key];
  if (v === undefined || v === null) {
    if (required) throw invalid(`${key} is required.`, key);
    return null;
  }
  if (!isUuid(v)) throw invalid(`${key} must be an id (UUID).`, key);
  return v;
}

/** Rolls the transaction back and carries the result out (test keys). */
class Rollback {
  constructor(readonly value: unknown) {}
}
async function write<T>(pool: Pool, p: ApiPrincipal, rid: string, fn: (db: Queryable) => Promise<T>): Promise<T> {
  if (p.environment === 'live') return withWorkspace(pool, apiCtx(p, rid), fn);
  try {
    await withWorkspace(pool, apiCtx(p, rid), async (db) => {
      throw new Rollback(await fn(db));
    });
  } catch (e) {
    if (e instanceof Rollback) return e.value as T;
    throw e;
  }
  throw new Error('unreachable');
}
const read = <T>(pool: Pool, p: ApiPrincipal, rid: string, fn: (db: Queryable) => Promise<T>) => withWorkspace(pool, apiCtx(p, rid), fn);
const mode = (p: ApiPrincipal) => (p.environment === 'live' ? { livemode: true } : { livemode: false, simulated: true });

async function auditApi(db: Queryable, p: ApiPrincipal, action: string, targetType: string, targetId: string, after: Json) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'api_key', $2, $3, $4, $5, $6, $7)`,
    [p.workspaceId, p.apiKeyId, keyLabel(p), action, targetType, targetId, p.via ? { ...after, via: p.via } : after],
  );
}
/** "API key pk_live_ab12cd34", or "… via MCP" for calls through the MCP server. */
const keyLabel = (p: ApiPrincipal) => p.label ?? (p.via === 'mcp' ? mcpActorLabel(p.prefix) : `API key ${p.prefix}`);
// OAuth callers carry a grant id, not an API key id: it goes to approval_requested_grant (oauth_grants), never
// approval_requested_key (api_keys).
const keyWho = (p: ApiPrincipal): CampaignWho => ({
  workspaceId: p.workspaceId, userId: null, role: null, apiKeyId: p.oauthGrantId ? null : p.apiKeyId, oauthGrantId: p.oauthGrantId ?? null, label: keyLabel(p),
});

function campaignError(err: unknown): never {
  if (err instanceof CampaignError) {
    if (err.code === 'not_found') throw notFound('Campaign');
    if (err.code === 'invalid') throw new ApiError('invalid_request', 'validation_failed', err.message);
    if (err.code === 'locked') throw new ApiError('conflict', 'campaign_locked', err.message);
    if (err.code === 'confirm_needed')
      throw new ApiError('unprocessable', 'confirmation_required', `${err.message.replace('Type that number to confirm.', '')}Send that number as confirm_recipients.`.trim(), { param: 'confirm_recipients' });
    if (err.code === 'forbidden') throw new ApiError('permission_error', 'not_allowed', err.message);
    throw new ApiError('unprocessable', 'campaign_blocked', err.message);
  }
  throw err;
}
function journeyError(err: unknown): never {
  if (err instanceof JourneyError) {
    if (err.code === 'not_found') throw new ApiError('not_found', 'resource_not_found', err.message);
    if (err.code === 'exists') throw new ApiError('conflict', 'journey_exists', err.message);
    if (err.code === 'blocked') throw new ApiError('unprocessable', 'journey_not_ready', err.message);
    throw new ApiError('invalid_request', 'validation_failed', err.message);
  }
  throw err;
}

// -- templates -----------------------------------------------------------------------------

const TEMPLATE_COLS = `t.id, t.name, t.language, t.category, t.status, t.rejection_reason, t.created_at, t.updated_at,
  (select v.components from template_versions v where v.template_id = t.id order by (v.status = 'approved') desc, v.version desc limit 1) as components`;
interface TemplateRowDb { id: string; name: string; language: string; category: string; status: string; rejection_reason: string | null; created_at: Date; updated_at: Date; components: unknown }
const templateJson = (t: TemplateRowDb) => ({
  object: 'template', id: t.id, name: t.name, language: t.language, category: t.category, status: t.status, rejection_reason: t.rejection_reason,
  components: t.components ?? null, created_at: iso(t.created_at), updated_at: iso(t.updated_at),
});

/** API body → the editor's draft shape (snake_case → camelCase), then the editor's parser. */
function draftFromBody(o: Json) {
  const header = o.header && typeof o.header === 'object' && !Array.isArray(o.header) ? (o.header as Json) : { type: 'none' };
  const buttons = o.buttons === undefined ? [] : o.buttons;
  if (!Array.isArray(buttons)) throw invalid('buttons must be a list.', 'buttons');
  const name = slugTemplateName(String(o.name ?? ''));
  if (!name) throw invalid('name is required: lowercase letters, digits and _ (e.g. "order_update").', 'name');
  const draft = parseDraft({
    name,
    language: o.language ?? 'en',
    category: o.category,
    body: o.body ?? '',
    footer: o.footer ?? '',
    header: { type: header.type, text: header.text, ...(header.media_file_id !== undefined ? { mediaFileId: header.media_file_id } : {}) },
    buttons: (buttons as Json[]).map((b) => (b && typeof b === 'object' ? { ...b, ...(b.flow_id !== undefined ? { flowId: b.flow_id } : {}), ...(b.form_id !== undefined ? { formId: b.form_id } : {}) } : b)),
    variables: o.variables ?? {},
  });
  if (!draft)
    throw invalid(
      'The template is not valid. Check category (marketing, utility or authentication), language (e.g. "en" or "en_US"), body (up to 1,024 characters), header type, buttons and variables.',
    );
  if (!['marketing', 'utility', 'authentication'].includes(draft.category))
    throw invalid('category must be marketing, utility or authentication.', 'category');
  const used = new Set(variableSlots(draft).map((v) => v.slot));
  draft.variables = Object.fromEntries(Object.entries(draft.variables).filter(([slot]) => used.has(slot)));
  return draft;
}

/** Create a WhatsApp template draft. Saved even with problems; `problems` lists what blocks submitting. */
export async function apiCreateTemplate(pool: Pool, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'templates:write');
  const draft = draftFromBody(obj(body));
  const issues = lintTemplate(draft);
  const lint = {
    problems: issues.filter((i) => i.severity === 'error').map((i) => ({ field: i.field, message: i.message })),
    warnings: issues.filter((i) => i.severity === 'warning').map((i) => ({ field: i.field, message: i.message })),
  };
  return write(pool, p, rid, async (db) => {
    const taken = await db.query(`select 1 from templates where channel = 'whatsapp' and name = $1 and language = $2`, [draft.name, draft.language]);
    if (taken.rowCount) throw new ApiError('conflict', 'name_taken', `A template called ${draft.name} already exists in this language.`, { param: 'name' });
    const t = await db.query<{ id: string }>(
      `insert into templates (workspace_id, channel, name, language, category) values ($1, 'whatsapp', $2, $3, $4) returning id`,
      [p.workspaceId, draft.name, draft.language, draft.category],
    );
    const id = t.rows[0]!.id;
    const v = await db.query<{ id: string }>(
      `insert into template_versions (workspace_id, template_id, version, components, variable_bindings, category, language)
       values ($1, $2, 1, $3, $4, $5, $6) returning id`,
      [p.workspaceId, id, JSON.stringify(toMetaComponents(draft)), draft.variables, draft.category, draft.language],
    );
    await db.query('update templates set current_version_id = $2 where id = $1', [id, v.rows[0]!.id]);
    await auditApi(db, p, 'template.created', 'templates', id, { name: draft.name, language: draft.language, category: draft.category });
    const row = (await db.query<TemplateRowDb>(`select ${TEMPLATE_COLS} from templates t where t.id = $1`, [id])).rows[0]!;
    return { status: 201, body: { ...templateJson(row), ...lint, ...mode(p) } };
  });
}

export type SubmitterFor = (account: { id: string; provider: string }) => (input: SubmitInput) => Promise<{ externalTemplateId: string; status: string }>;

/**
 * Submit the template's current version to Meta on a WhatsApp number (default: the first
 * connected one). Same checks as the editor: no problems left, media present, number connected.
 */
export async function apiSubmitTemplate(pool: Pool, p: ApiPrincipal, rid: string, id: string, body: unknown, submitterFor: SubmitterFor) {
  requireScope(p, 'templates:write');
  if (!isUuid(id)) throw notFound('Template');
  const o = body === undefined ? {} : obj(body);
  const accountIn = uuidParam(o, 'channel_account_id');
  const prepared = await write(pool, p, rid, async (db) => {
    const t = await db.query<{
      name: string; language: string; category: TemplateCategory; version_id: string; version_status: string;
      components: Array<Record<string, unknown>>; variable_bindings: Record<string, VariableSpec>; message_ttl_seconds: number | null;
    }>(
      `select t.name, t.language, t.category, v.id as version_id, v.status as version_status, v.components, v.variable_bindings, t.message_ttl_seconds
         from templates t join template_versions v on v.id = t.current_version_id
        where t.id = $1 and t.channel = 'whatsapp' for update of t`,
      [id],
    );
    const row = t.rows[0];
    if (!row) throw notFound('Template');
    if (row.version_status !== 'draft') throw new ApiError('conflict', 'already_submitted', 'This version was already submitted. Change the template in the editor to start a new version.');
    const draft = fromMetaComponents(row.components, row.variable_bindings, row);
    const errors = lintTemplate(draft).filter((i) => i.severity === 'error');
    if (errors.length)
      throw new ApiError('unprocessable', 'template_invalid', `Fix ${errors.length === 1 ? 'this problem' : `${errors.length} problems`} first: ${errors[0]!.message}`, {
        errors: errors.map((e) => ({ param: e.field, message: e.message })),
      });
    const mediaIds = templateMediaIds(row.components);
    const media = await templateMediaFiles(db, mediaIds);
    if (mediaIds.some((m) => !media[m])) throw new ApiError('unprocessable', 'media_missing', 'An image or video of this template is missing. Upload it again in the editor.');
    const acc = await db.query<{ id: string; provider: string }>(
      `select id, provider from channel_accounts where channel = 'whatsapp' and status = 'active' and ($1::uuid is null or id = $1) order by created_at limit 1`,
      [accountIn],
    );
    const account = acc.rows[0];
    if (!account)
      throw new ApiError(accountIn ? 'not_found' : 'unprocessable', 'channel_not_connected', accountIn ? 'That WhatsApp number is not connected.' : 'Connect a WhatsApp number first (Settings → Channels).', { param: 'channel_account_id' });
    const clash = await db.query(`select 1 from templates where channel_account_id = $1 and name = $2 and language = $3 and id <> $4`, [account.id, row.name, row.language, id]);
    if (clash.rowCount) throw new ApiError('conflict', 'name_taken', `This number already has a template called ${row.name} (${row.language}).`);
    await db.query(`update templates set channel_account_id = $2, status = 'submitted', rejection_reason = null, updated_at = now() where id = $1`, [id, account.id]);
    await db.query(`update template_versions set status = 'submitted', submitted_at = now(), requested_category = $2 where id = $1`, [row.version_id, row.category]);
    await auditApi(db, p, 'template.submitted', 'templates', id, { name: row.name, language: row.language, category: row.category, channel_account_id: account.id });
    return {
      account,
      versionId: row.version_id,
      submit: {
        name: row.name,
        language: row.language,
        category: row.category,
        components: toMetaComponents(draft),
        ...(row.category === 'marketing' && row.message_ttl_seconds ? { messageTtlSeconds: row.message_ttl_seconds } : {}),
        media,
      } as SubmitInput,
    };
  });
  if (p.environment === 'test') return { status: 202, body: { object: 'template', id, status: 'submitted', channel_account_id: prepared.account.id, ...mode(p) } };

  let result: { externalTemplateId: string; status: string };
  try {
    result = await submitterFor(prepared.account)(prepared.submit);
  } catch (err) {
    await read(pool, p, rid, async (db) => {
      await db.query(`update templates set status = 'draft', rejection_reason = $2, updated_at = now() where id = $1`, [id, 'WhatsApp did not accept the submission. Try again.']);
      await db.query(`update template_versions set status = 'draft', submitted_at = null where id = $1`, [prepared.versionId]);
    });
    throw new ApiError('unprocessable', 'provider_refused', `WhatsApp did not accept the submission (${err instanceof Error ? err.message : 'error'}). Try again.`);
  }
  const status = result.status === 'APPROVED' ? 'approved' : result.status === 'REJECTED' ? 'rejected' : 'submitted';
  return read(pool, p, rid, async (db) => {
    await db.query(`update templates set status = $2, external_template_id = $3, last_synced_at = now(), updated_at = now() where id = $1`, [id, status, result.externalTemplateId]);
    await db.query(
      `update template_versions set status = $2, provider_template_ref = $3, category = requested_category,
              decided_at = case when $2 in ('approved', 'rejected') then now() end where id = $1`,
      [prepared.versionId, status, result.externalTemplateId],
    );
    const row = (await db.query<TemplateRowDb>(`select ${TEMPLATE_COLS} from templates t where t.id = $1`, [id])).rows[0]!;
    return { status: 202, body: { ...templateJson(row), channel_account_id: prepared.account.id, livemode: true } };
  });
}

// -- campaigns -----------------------------------------------------------------------------

interface CampaignRowDb {
  id: string; name: string; channel: string; status: string; status_reason: string | null; segment_id: string | null; template_id: string | null;
  email_template_id: string | null; link_url: string | null; scheduled_at: Date | null; estimated_audience: number | null; kind: string;
  approval_requested_at: Date | null; created_at: Date; updated_at: Date;
}
const CAMPAIGN_COLS = `c.id, c.name, c.channel::text as channel, c.status, c.status_reason, c.segment_id, c.template_id, c.email_template_id, c.link_url,
  c.scheduled_at, c.estimated_audience, c.kind, c.approval_requested_at, c.created_at, c.updated_at`;
const campaignJson = (c: CampaignRowDb) => ({
  object: 'campaign', id: c.id, name: c.name, channel: c.channel, kind: c.kind, status: c.status, status_reason: c.status_reason,
  segment_id: c.segment_id, template_id: c.template_id, email_template_id: c.email_template_id, link_url: c.link_url,
  scheduled_at: iso(c.scheduled_at), estimated_recipients: c.estimated_audience,
  approval: c.status === 'pending_approval' ? { status: 'waiting', requested_at: iso(c.approval_requested_at) } : null,
  created_at: iso(c.created_at), updated_at: iso(c.updated_at),
});
async function campaignById(db: Queryable, id: string): Promise<CampaignRowDb | undefined> {
  if (!isUuid(id)) return undefined;
  return (await db.query<CampaignRowDb>(`select ${CAMPAIGN_COLS} from campaigns c where c.id = $1`, [id])).rows[0];
}

async function campaignStats(db: Queryable, id: string) {
  const m = await db.query<{ status: string; skip_reason: string | null; error_code: string | null; n: number }>(
    `select status::text, skip_reason, error_code, count(*)::int as n from messages where campaign_id = $1 group by 1, 2, 3`,
    [id],
  );
  const s = { recipients: 0, queued: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, cancelled: 0 };
  const skipped: Record<string, number> = {};
  const failed: Record<string, number> = {};
  for (const r of m.rows) {
    s.recipients += r.n;
    if (r.status === 'queued' || r.status === 'sending') s.queued += r.n;
    else if (r.status === 'cancelled') s.cancelled += r.n;
    else if (r.status === 'skipped' || r.status === 'suppressed') {
      s.skipped += r.n;
      skipped[r.skip_reason ?? 'other'] = (skipped[r.skip_reason ?? 'other'] ?? 0) + r.n;
    } else if (r.status === 'failed') {
      s.failed += r.n;
      failed[r.error_code ?? 'unknown'] = (failed[r.error_code ?? 'unknown'] ?? 0) + r.n;
    } else if (['sent', 'delivered', 'read'].includes(r.status)) {
      s.sent += r.n;
      if (r.status !== 'sent') s.delivered += r.n;
      if (r.status === 'read') s.read += r.n;
    }
  }
  const runs = await db.query<{ n: number; last: Date | null }>(`select count(*)::int as n, max(started_at) as last from campaign_runs where campaign_id = $1`, [id]);
  const res = await db.query<{ clicks: number; clickers: number; orders: number; revenue: string | null }>(
    `select (select count(*) from attribution_touches where campaign_id = $1 and touch_type = 'click')::int as clicks,
            (select count(distinct contact_id) from attribution_touches where campaign_id = $1 and touch_type = 'click')::int as clickers,
            (select count(*) from conversions where campaign_id = $1)::int as orders,
            (select sum(revenue) from conversions where campaign_id = $1)::text as revenue`,
    [id],
  );
  const x = res.rows[0]!;
  return {
    stats: s,
    skipped,
    failed,
    runs: runs.rows[0]!.n,
    lastRunAt: runs.rows[0]!.last,
    results: { clicks: x.clicks, unique_clickers: x.clickers, orders: x.orders, revenue: { amount: money(x.revenue), currency: 'INR' } },
  };
}

export async function apiGetCampaign(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'campaigns:read');
  return read(pool, p, rid, async (db) => {
    const c = await campaignById(db, id);
    if (!c) throw notFound('Campaign');
    const st = await campaignStats(db, id);
    return { ...campaignJson(c), stats: st.stats, results: st.results, runs: st.runs, last_run_at: iso(st.lastRunAt) };
  });
}

/** A campaign draft. Review checks run when it is scheduled. */
export async function apiCreateCampaign(pool: Pool, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'campaigns:write');
  const o = obj(body);
  const name = str(o, 'name', 100, true)!.replace(/\s+/g, ' ');
  const channel = o.channel ?? 'whatsapp';
  if (channel !== 'whatsapp' && channel !== 'email') throw invalid('channel must be "whatsapp" or "email".', 'channel');
  const segmentId = uuidParam(o, 'segment_id', true)!;
  const templateId = uuidParam(o, 'template_id', channel === 'whatsapp');
  const emailTemplateId = uuidParam(o, 'email_template_id', channel === 'email');
  const accountId = uuidParam(o, 'channel_account_id');
  const linkUrl = str(o, 'link_url', 2000);
  if (linkUrl && !isLinkDestination(linkUrl)) throw invalid('link_url must be a full https:// address.', 'link_url');
  const sendAt = scheduleTime(o.send_at);
  return write(pool, p, rid, async (db) => {
    const seg = await db.query(`select 1 from segments where id = $1 and archived_at is null`, [segmentId]);
    if (!seg.rowCount) throw new ApiError('not_found', 'segment_not_found', 'No segment with that id.', { param: 'segment_id' });
    if (channel === 'whatsapp') {
      const t = await db.query<{ channel_account_id: string | null; status: string }>(`select channel_account_id, status from templates where id = $1 and channel = 'whatsapp'`, [templateId]);
      if (!t.rows[0]) throw new ApiError('not_found', 'template_not_found', 'No WhatsApp template with that id.', { param: 'template_id' });
      if (accountId) {
        const a = await db.query(`select 1 from channel_accounts where id = $1 and channel = 'whatsapp' and status = 'active'`, [accountId]);
        if (!a.rowCount) throw new ApiError('not_found', 'channel_not_connected', 'That WhatsApp number is not connected.', { param: 'channel_account_id' });
        if (t.rows[0].channel_account_id && t.rows[0].channel_account_id !== accountId)
          throw invalid('The template is approved on a different WhatsApp number. A campaign sends from the number its template is approved on.', 'channel_account_id');
      }
    } else {
      const e = await db.query(`select 1 from email_templates where id = $1 and archived_at is null`, [emailTemplateId]);
      if (!e.rowCount) throw new ApiError('not_found', 'template_not_found', 'No email with that id.', { param: 'email_template_id' });
    }
    const r = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, email_template_id, link_url, scheduled_at, requires_human_approval)
       values ($1, $2, $3::channel_type, $4, $5, $6, $7, $8, $9) returning id`,
      [p.workspaceId, name, channel, segmentId, channel === 'whatsapp' ? templateId : null, channel === 'email' ? emailTemplateId : null, linkUrl, sendAt, p.via === 'mcp'],
    );
    const id = r.rows[0]!.id;
    await auditApi(db, p, 'campaign.created', 'campaigns', id, { name, channel, ...(p.via === 'mcp' ? { requires_human_approval: true } : {}) });
    return { status: 201, body: { ...campaignJson((await campaignById(db, id))!), ...mode(p) } };
  });
}

/** "now", an ISO time within 90 days, or absent. */
function scheduleTime(raw: unknown): Date | null {
  if (raw === undefined || raw === null || raw === 'now') return null;
  const d = typeof raw === 'string' ? new Date(raw) : new Date(Number.NaN);
  if (Number.isNaN(d.getTime())) throw invalid('send_at must be "now" or an ISO 8601 time.', 'send_at');
  if (d.getTime() < Date.now() - 60_000) throw invalid('send_at is in the past.', 'send_at');
  if (d.getTime() > Date.now() + 90 * 86_400_000) throw invalid('send_at must be within the next 90 days.', 'send_at');
  return d;
}

/**
 * Send now or at a time. Runs the review checks (template approved, number connected, segment,
 * consent counts, plan paid). If the brand requires approval, the campaign waits for an owner
 * or admin instead: status "pending_approval".
 */
export async function apiScheduleCampaign(pool: Pool, p: ApiPrincipal, rid: string, id: string, body: unknown) {
  requireScope(p, 'campaigns:send');
  if (!isUuid(id)) throw notFound('Campaign');
  const o = body === undefined ? {} : obj(body);
  const hasSendAt = o.send_at !== undefined;
  const sendAt = scheduleTime(o.send_at);
  const confirm = o.confirm_recipients;
  if (confirm !== undefined && confirm !== null && !Number.isInteger(confirm)) throw invalid('confirm_recipients must be a whole number.', 'confirm_recipients');
  return write(pool, p, rid, async (db) => {
    try {
      const c = await db.query<{ status: string; kind: string }>(`select status, kind from campaigns where id = $1 for update`, [id]);
      if (!c.rows[0]) throw notFound('Campaign');
      if (hasSendAt && c.rows[0].status === 'draft') {
        if (c.rows[0].kind === 'recurring') throw invalid('This campaign repeats on its own schedule; leave out send_at.', 'send_at');
        await db.query(`update campaigns set scheduled_at = $2, updated_at = now() where id = $1`, [id, sendAt]);
      }
      const res = await scheduleCampaignIn(db, keyWho(p), id, { confirm: (confirm as number | undefined) ?? null });
      const row = (await campaignById(db, id))!;
      return {
        status: 200,
        body: { ...campaignJson(row), recipients: res.sendable, deferred_for_quiet_hours: res.deferred, approval_required: res.status === 'pending_approval', ...mode(p) },
      };
    } catch (err) {
      return campaignError(err);
    }
  });
}

/**
 * Put a draft in the approval queue (the MCP server's submit_campaign_for_approval). It never
 * schedules or sends: the review checks run, then the campaign waits for an owner or admin to
 * approve it in Nudgely, whatever the brand's approval setting. Needs campaigns:write only, since
 * a person still decides. A large send's typed confirmation is left to the approver.
 */
export async function apiRequestCampaignApproval(pool: Pool, p: ApiPrincipal, rid: string, id: string, body: unknown) {
  requireScope(p, 'campaigns:write');
  if (!isUuid(id)) throw notFound('Campaign');
  const o = body === undefined ? {} : obj(body);
  const hasSendAt = o.send_at !== undefined;
  const sendAt = scheduleTime(o.send_at);
  return write(pool, p, rid, async (db) => {
    try {
      const c = await db.query<{ status: string; kind: string }>(`select status, kind from campaigns where id = $1 for update`, [id]);
      if (!c.rows[0]) throw notFound('Campaign');
      if (c.rows[0].status !== 'draft')
        throw new ApiError('conflict', 'campaign_locked', c.rows[0].status === 'pending_approval' ? 'This campaign is already waiting for approval.' : 'Only a draft can be sent for approval.');
      if (hasSendAt) {
        if (c.rows[0].kind === 'recurring') throw invalid('This campaign repeats on its own schedule; leave out send_at.', 'send_at');
        await db.query(`update campaigns set scheduled_at = $2, updated_at = now() where id = $1`, [id, sendAt]);
      }
      const res = await scheduleCampaignIn(db, keyWho(p), id, { requireApproval: true });
      if (res.status !== 'pending_approval') throw new Error('approval was not requested'); // never send from here
      const row = (await campaignById(db, id))!;
      return { status: 200, body: { ...campaignJson(row), recipients: res.sendable, deferred_for_quiet_hours: res.deferred, approval_required: true, ...mode(p) } };
    } catch (err) {
      return campaignError(err);
    }
  });
}

/** Cancel a campaign that is waiting for approval, scheduled, sending or paused. */
export async function apiCancelCampaign(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'campaigns:send');
  if (!isUuid(id)) throw notFound('Campaign');
  return write(pool, p, rid, async (db) => {
    try {
      await changeCampaignStateIn(db, keyWho(p), id, 'cancel');
    } catch (err) {
      campaignError(err);
    }
    return { status: 200, body: { ...campaignJson((await campaignById(db, id))!), ...mode(p) } };
  });
}

// -- segments ------------------------------------------------------------------------------

/** A segment from rules (the same rule model as the segment builder). */
export async function apiCreateSegment(pool: Pool, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'segments:write');
  const o = obj(body);
  const name = str(o, 'name', 100, true)!.replace(/\s+/g, ' ');
  const description = str(o, 'description', 500);
  const kind = o.kind ?? 'dynamic';
  if (kind !== 'dynamic' && kind !== 'static') throw invalid('kind must be "dynamic" (kept up to date) or "static" (a snapshot now).', 'kind');
  const parsed = parseSegmentDefinition(o.definition);
  if (!parsed.ok) throw invalid(parsed.error, 'definition');
  const def = parsed.value;
  if (!def.rules.length) throw invalid('Add at least one rule.', 'definition');
  return write(pool, p, rid, async (db) => {
    let id: string;
    try {
      id = (
        await db.query<{ id: string }>(
          `insert into segments (workspace_id, name, description, kind, definition) values ($1, $2, $3, $4, $5) returning id`,
          [p.workspaceId, name, description, kind, def],
        )
      ).rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ApiError('conflict', 'name_taken', `A segment called “${name}” already exists.`, { param: 'name' });
      throw err;
    }
    const params: unknown[] = [p.workspaceId, id];
    const where = compileSegment(def, params);
    await db.query(
      `insert into segment_members (workspace_id, segment_id, contact_id) select $1, $2, c.id from contacts c where ${LIVE_CONTACT} and (${where}) on conflict do nothing`,
      params,
    );
    const n = Number((await db.query<{ n: string }>('select count(*) as n from segment_members where segment_id = $1', [id])).rows[0]!.n);
    await db.query('update segments set member_count = $2, last_computed_at = now(), updated_at = now() where id = $1', [id, n]);
    await auditApi(db, p, 'segment.created', 'segments', id, { name, kind, members: n });
    const s = (await db.query<{ created_at: Date; last_computed_at: Date }>(`select created_at, last_computed_at from segments where id = $1`, [id])).rows[0]!;
    return {
      status: 201,
      body: { object: 'segment', id, name, description, kind, definition: def, member_count: n, last_computed_at: iso(s.last_computed_at), created_at: iso(s.created_at), ...mode(p) },
    };
  });
}

/** Who is in a segment right now, and how many can be reached on each channel. */
export async function apiSegmentCount(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'segments:read');
  if (!isUuid(id)) throw notFound('Segment');
  return read(pool, p, rid, async (db) => {
    const params: unknown[] = [];
    const aud = await segmentAudienceWhere(db, id, params);
    if (!aud) throw notFound('Segment');
    const c = await countWhere(db, aud.where, params);
    const reach = (r: typeof c.whatsapp) => ({ reachable: r.sendable, no_address: r.noAddress, not_opted_in: r.notOptedIn, opted_out_or_blocked: r.suppressed });
    return { object: 'segment_count', segment_id: id, kind: aud.kind, total: c.total, whatsapp: reach(c.whatsapp), email: reach(c.email), counted_at: new Date().toISOString() };
  });
}

// -- journeys ------------------------------------------------------------------------------

const journeyJson = (j: { id: string; name: string; status: string; trigger_type: string; playbook_key: string | null; created_at: Date }) => ({
  object: 'journey', id: j.id, name: j.name, status: j.status, trigger: j.trigger_type, playbook: j.playbook_key, created_at: iso(j.created_at),
});
async function journeyRow(db: Queryable, id: string) {
  return (
    await db.query<{ id: string; name: string; status: string; trigger_type: string; playbook_key: string | null; created_at: Date }>(
      `select id, name, status, trigger_type, playbook_key, created_at from journeys where id = $1 and status <> 'archived'`,
      [id],
    )
  ).rows[0];
}

/**
 * A journey draft (switched off), from a playbook key with the templates for its messages, or
 * from the editor's graph JSON ({trigger, nodes, edges, goals}), checked like the editor checks.
 */
export async function apiCreateJourney(pool: Pool, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'journeys:write');
  const o = obj(body);
  const nameIn = str(o, 'name', 80);
  if (o.playbook !== undefined && o.definition !== undefined) throw invalid('Send playbook or definition, not both.', 'playbook');
  if (o.playbook === undefined && o.definition === undefined) throw invalid('Send playbook (a playbook key) or definition (the journey graph).', 'playbook');
  return write(pool, p, rid, async (db) => {
    let def: JourneyDefinition;
    let name: string;
    let playbook: { key: string; version: number } | null = null;
    try {
      if (o.playbook !== undefined) {
        const key = String(o.playbook);
        if (!(INSTALLABLE_PLAYBOOKS as readonly string[]).includes(key)) throw invalid(`playbook must be one of: ${INSTALLABLE_PLAYBOOKS.join(', ')}.`, 'playbook');
        const templates = o.templates ?? {};
        if (!templates || typeof templates !== 'object' || Array.isArray(templates)) throw invalid('templates must map each message key to a template id.', 'templates');
        const sessionTexts = o.session_texts ?? {};
        if (!sessionTexts || typeof sessionTexts !== 'object' || Array.isArray(sessionTexts)) throw invalid('session_texts must map message keys to text.', 'session_texts');
        if (o.messages !== undefined && o.messages !== 1 && o.messages !== 3) throw invalid('messages must be 1 or 3.', 'messages');
        const pb = await loadPlaybook(db, key);
        if (!REPEATABLE_PLAYBOOKS.includes(key)) {
          const existing = await db.query(`select 1 from journeys where playbook_key = $1 and status <> 'archived'`, [key]);
          if (existing.rowCount) throw new ApiError('conflict', 'journey_exists', 'This playbook is already set up.', { param: 'playbook' });
        }
        // Discount codes and prepaid offers are set up in the app, so the API never changes them.
        const built = await buildFromPlaybook(db, pb, {
          templates: templates as Record<string, string>,
          sessionTexts: sessionTexts as Record<string, string>,
          ...(o.messages !== undefined ? { messages: o.messages as 1 | 3 } : {}),
          ...(o.event_name !== undefined ? { eventName: String(o.event_name) } : {}),
          ...(o.include_imported === true ? { includeImported: true } : {}),
        });
        def = built.def;
        if (def.trigger.type === 'order_cod_confirmed' && !(await hasCodConfirmation(db)))
          throw invalid('Set up the COD confirmation journey first.', 'playbook');
        name = nameIn || (def.trigger.type === 'api_event' ? `Custom event: ${String(o.event_name).trim()}` : pb.name);
        playbook = { key, version: pb.version };
      } else {
        const d = o.definition && typeof o.definition === 'object' && !Array.isArray(o.definition) ? (o.definition as Json) : null;
        const trigger = d?.trigger && typeof d.trigger === 'object' ? String((d.trigger as Json).type ?? '') : '';
        if (!EDITOR_TRIGGERS.includes(trigger)) throw invalid(`definition.trigger.type must be one of: ${EDITOR_TRIGGERS.join(', ')}.`, 'definition.trigger.type');
        if (!nameIn || nameIn.length < 2) throw invalid('name is required (2 to 80 characters).', 'name');
        try {
          def = cleanDraft(d, blankDefinition(trigger));
        } catch (e) {
          if (e instanceof DraftError) throw invalid(e.message, 'definition');
          throw e;
        }
        const structure = validateDefinition(def);
        if (structure.length)
          throw new ApiError('invalid_request', 'invalid_journey', `The journey is not valid: ${structure[0]!.message}`, {
            param: 'definition',
            errors: structure.map((s) => ({ param: 'definition', message: s.message })),
          });
        name = nameIn;
      }
    } catch (err) {
      return journeyError(err);
    }
    const body = JSON.stringify(def);
    const j = await db.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type, trigger_filter, playbook_key, playbook_version, reentry_policy, install_notes)
       values ($1, $2, 'draft', $3, $4, $5, $6, $7, $8) returning id`,
      [p.workspaceId, name.slice(0, 120), def.trigger.type, def.trigger.filters ?? {}, playbook?.key ?? null, playbook?.version ?? null, def.reentry ?? {}, installNotes(def)],
    );
    const id = j.rows[0]!.id;
    await db.query(`insert into journey_versions (workspace_id, journey_id, version, definition, checksum) values ($1, $2, 1, $3::jsonb, $4)`, [p.workspaceId, id, body, checksum(body)]);
    await auditApi(db, p, playbook ? 'journey.installed' : 'journey.created', 'journeys', id, { name, ...(playbook ? { playbook: playbook.key } : { from: 'api' }) });
    const problems = await journeyProblems(db, def);
    return {
      status: 201,
      body: { ...journeyJson((await journeyRow(db, id))!), ready_to_activate: problems.length === 0, problems: problems.map((x) => x.message), ...mode(p) },
    };
  });
}

/** Turn a journey on (its latest version must pass the go-live checks) or pause it. */
export async function apiSetJourneyStatus(pool: Pool, p: ApiPrincipal, rid: string, id: string, status: 'active' | 'paused') {
  requireScope(p, 'journeys:publish');
  if (!isUuid(id)) throw notFound('Journey');
  return write(pool, p, rid, async (db) => {
    const cur = (await db.query<{ status: string; name: string }>(`select status, name from journeys where id = $1 and status <> 'archived' for update`, [id])).rows[0];
    if (!cur) throw notFound('Journey');
    if (cur.status !== status) {
      if (status === 'active') {
        const v = await latestVersion(db, id);
        if (!v) throw notFound('Journey');
        const problems = await journeyProblems(db, v.definition);
        if (problems.length)
          throw new ApiError('unprocessable', 'journey_not_ready', problems[0]!.message, { errors: problems.map((x) => ({ param: 'journey', message: x.message })) });
        await db.query(`update journey_versions set published_at = coalesce(published_at, now()) where id = $1`, [v.id]);
        await db.query(`update journeys set status = 'active', active_version_id = $2, updated_at = now() where id = $1`, [id, v.id]);
        await db.query(`update journey_enrollments set next_run_at = now() where journey_id = $1 and status in ('active', 'waiting') and next_run_at is null`, [id]);
      } else {
        if (cur.status !== 'active') throw new ApiError('conflict', 'journey_not_active', 'Only a journey that is on can be paused.');
        await db.query(`update journeys set status = 'paused', updated_at = now() where id = $1`, [id]);
      }
      await auditApi(db, p, status === 'active' ? 'journey.activated' : 'journey.paused', 'journeys', id, { name: cur.name });
    }
    return { status: 200, body: { ...journeyJson((await journeyRow(db, id))!), ...mode(p) } };
  });
}

// -- analytics -----------------------------------------------------------------------------

/** from/to: YYYY-MM-DD (whole days, IST) or ISO times. Default: the last 30 days. At most 366 days. */
function range(fromRaw: string | null | undefined, toRaw: string | null | undefined): { from: Date; to: Date } {
  const parse = (raw: string, key: string, end: boolean) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const d = new Date(day ? `${raw}T${end ? '23:59:59.999' : '00:00:00'}+05:30` : raw);
    if (Number.isNaN(d.getTime())) throw invalid(`${key} must be YYYY-MM-DD or an ISO 8601 time.`, key);
    return d;
  };
  const to = toRaw ? parse(toRaw, 'to', true) : new Date();
  const from = fromRaw ? parse(fromRaw, 'from', false) : new Date(to.getTime() - 30 * 86_400_000);
  if (from >= to) throw invalid('from must be before to.', 'from');
  if (to.getTime() - from.getTime() > 366 * 86_400_000) throw invalid('The range can be at most 366 days.', 'from');
  return { from, to };
}

/** Messages by channel, attributed revenue, COD confirmations and cart recoveries for a range. */
export async function apiAnalyticsSummary(pool: Pool, p: ApiPrincipal, rid: string, q: { from?: string | null; to?: string | null }) {
  requireScope(p, 'analytics:read');
  const { from, to } = range(q.from, q.to);
  return read(pool, p, rid, async (db) => {
    const m = await db.query<{ channel: string; sent: number; delivered: number; read: number; failed: number; skipped: number }>(
      `select channel::text,
              count(*) filter (where status in ('sent', 'delivered', 'read'))::int as sent,
              count(*) filter (where status in ('delivered', 'read'))::int as delivered,
              count(*) filter (where status = 'read')::int as read,
              count(*) filter (where status = 'failed')::int as failed,
              count(*) filter (where status in ('skipped', 'suppressed'))::int as skipped
         from messages where created_at >= $1 and created_at <= $2 group by 1 order by 1`,
      [from, to],
    );
    const conv = await db.query<{ source: string; orders: number; revenue: string | null }>(
      `select case when campaign_id is not null then 'campaigns' when journey_id is not null then 'journeys' else 'other' end as source,
              count(*)::int as orders, sum(revenue)::text as revenue
         from conversions where converted_at >= $1 and converted_at <= $2 group by 1`,
      [from, to],
    );
    const cod = await db.query<{ total: number; confirmed: number; converted: number; cancelled: number; pending: number; no_reply: number }>(
      `select count(*)::int as total,
              count(*) filter (where cod_status = 'confirmed')::int as confirmed,
              count(*) filter (where cod_status = 'converted_to_prepaid')::int as converted,
              count(*) filter (where cod_status = 'cancelled')::int as cancelled,
              count(*) filter (where cod_status = 'pending_confirmation')::int as pending,
              count(*) filter (where cod_status = 'unconfirmed_timeout')::int as no_reply
         from orders where payment_method = 'cod' and not is_test and placed_at >= $1 and placed_at <= $2`,
      [from, to],
    );
    const carts = await db.query<{ abandoned: number; recovered: number; revenue: string | null }>(
      `select count(*)::int as abandoned, count(*) filter (where status = 'recovered')::int as recovered,
              sum(total) filter (where status = 'recovered')::text as revenue
         from checkouts where abandoned_at >= $1 and abandoned_at <= $2`,
      [from, to],
    );
    const attributed = (source: string) => {
      const r = conv.rows.find((x) => x.source === source);
      return { orders: r?.orders ?? 0, revenue: { amount: money(r?.revenue), currency: 'INR' } };
    };
    const c = cod.rows[0]!;
    const k = carts.rows[0]!;
    return {
      object: 'analytics_summary',
      from: from.toISOString(),
      to: to.toISOString(),
      messages: Object.fromEntries(m.rows.map((r) => [r.channel, { sent: r.sent, delivered: r.delivered, read: r.read, failed: r.failed, skipped: r.skipped }])),
      attributed: { campaigns: attributed('campaigns'), journeys: attributed('journeys') },
      cod: { orders: c.total, confirmed: c.confirmed, converted_to_prepaid: c.converted, cancelled: c.cancelled, waiting: c.pending, no_reply: c.no_reply },
      carts: { abandoned: k.abandoned, recovered: k.recovered, recovered_value: { amount: money(k.revenue), currency: 'INR' } },
      note: 'Revenue is last-click attribution: an order counts when placed within the click window after a tracked link was tapped. It does not prove the message caused it.',
    };
  });
}

/** One campaign: delivery, why messages were not sent, clicks and attributed orders. */
export async function apiCampaignAnalytics(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'analytics:read');
  return read(pool, p, rid, async (db) => {
    const c = await campaignById(db, id);
    if (!c) throw notFound('Campaign');
    const st = await campaignStats(db, id);
    const sent = st.stats.sent;
    const rate = (n: number) => (sent ? Math.round((n / sent) * 1000) / 1000 : 0);
    return {
      object: 'campaign_analytics',
      campaign_id: id,
      name: c.name,
      status: c.status,
      runs: st.runs,
      last_run_at: iso(st.lastRunAt),
      messages: st.stats,
      rates: { delivered: rate(st.stats.delivered), read: rate(st.stats.read), clicked: rate(st.results.unique_clickers) },
      skipped_by_reason: st.skipped,
      failed_by_code: st.failed,
      results: st.results,
    };
  });
}
