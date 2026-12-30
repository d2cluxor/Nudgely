import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  DEFAULT_REVIEW_SETTINGS,
  REVIEW_DETAILS_TTL_HOURS,
  REVIEW_MAX_PHOTOS,
  REVIEW_PHOTO_GRACE_MINUTES,
  REVIEW_PHOTO_LINK_TTL_HOURS,
  REVIEW_REQUEST_TTL_DAYS,
  assertCan,
  buildSendComponents,
  can,
  detailsPrompt,
  flowToken,
  interactivePreview,
  isLiveForm,
  isLowRating,
  isSkipReply,
  judgeMePayload,
  judgeMeSkipReason,
  parseFormDefinition,
  parseRating,
  parseReviewPayload,
  reviewDueAt,
  reviewFromFormAnswers,
  reviewLineKey,
  reviewReport,
  reviewSettingsProblems,
  starListMessage,
  thankYouText,
  validateInteractive,
  type InteractiveMessage,
  type ReviewReport,
  type ReviewSettings,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type ReviewsPublisher } from '@nudgely/core/ports';
import { approvedTemplate } from './campaigns';
import { windowFor } from './conversations';
import type { CredentialVault } from './credentials';
import { assignDiscountCode } from './discount-pools';
import { marketingHeldOut } from './holdouts';
import { autoAssignConversation } from './team-inbox';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Reviews collected in WhatsApp (BUILD-PLAN G8, migration 097). Rules in core/reviews.ts.
 *
 * - The worker asks N days after a fulfilment is delivered (orders delivered after the brand
 *   switched this on; one ask per order, about its main product). Inside the 24-hour window: the
 *   star list or the brand's Form. Outside: the brand's approved template; a tap on any of its
 *   buttons opens the window (a star button counts as the rating, any other gets the star list).
 * - processInboundMessage calls handleReviewInbound first among the routers: star taps, then the
 *   customer's words and photos while the review is collecting.
 * - Every submitted review is saved; when publishing is on every review goes to Judge.me (no
 *   rating filter). 1–2 stars also reopen the chat with an internal note for the team.
 * - Judge.me pushes run in the worker, never inside a transaction, deduped by order line.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class ReviewError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'rejected' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'ReviewError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

/** The 6-hex check on a star payload: from the request's id, which the customer never sees. */
export function reviewMac(requestId: string, shortId: string, rating: number): string {
  return createHash('sha256').update(`review|${requestId}|${shortId}|${rating}`).digest('hex').slice(0, 6);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
interface SettingsRow {
  enabled: boolean;
  delay_days: number;
  ask_mode: 'buttons' | 'form';
  form_id: string | null;
  template_id: string | null;
  publish_to_judgeme: boolean;
  low_rating_followup: boolean;
  reward_mode: ReviewSettings['rewardMode'];
  reward_code: string | null;
  reward_message: string | null;
  reward_pool_id: string | null;
  enabled_at: Date | null;
}

function toSettings(r: SettingsRow | undefined): ReviewSettings & { enabledAt: Date | null } {
  if (!r) return { ...DEFAULT_REVIEW_SETTINGS, enabledAt: null };
  return {
    enabled: r.enabled,
    delayDays: r.delay_days,
    askMode: r.ask_mode,
    formId: r.form_id,
    templateId: r.template_id,
    publishToJudgeme: r.publish_to_judgeme,
    lowRatingFollowup: r.low_rating_followup,
    rewardMode: r.reward_mode,
    rewardCode: r.reward_code,
    rewardMessage: r.reward_message,
    rewardPoolId: r.reward_pool_id,
    enabledAt: r.enabled_at,
  };
}

async function readSettings(db: Queryable) {
  const r = await db.query<SettingsRow>(`select * from review_settings limit 1`);
  return toSettings(r.rows[0]);
}

export interface JudgeMeStatus {
  connected: boolean;
  shopDomain: string | null;
  hasToken: boolean;
}

async function judgeMeConn(db: Queryable): Promise<{ id: string; status: string; credential_id: string | null; shop_domain: string | null } | null> {
  const r = await db.query<{ id: string; status: string; credential_id: string | null; shop_domain: string | null }>(
    `select id, status, credential_id, config->>'shop_domain' as shop_domain from app_integrations where app = 'judgeme' limit 1`,
  );
  return r.rows[0] ?? null;
}

export interface ReviewSetup {
  settings: ReviewSettings & { enabledAt: Date | null };
  judgeme: JudgeMeStatus;
  forms: Array<{ id: string; name: string }>;
  templates: Array<{ id: string; name: string; category: string }>;
  pools: Array<{ id: string; name: string }>;
}

export async function getReviewSetup(pool: Pool, actor: Actor): Promise<ReviewSetup> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const settings = await readSettings(db);
    const j = await judgeMeConn(db);
    const forms = await db.query<{ id: string; name: string }>(
      `select id, name from wa_forms where status = 'published' and archived_at is null order by name limit 100`,
    );
    const templates = await db.query<{ id: string; name: string; category: string }>(
      `select t.id, t.name, t.category::text from templates t
        where t.channel = 'whatsapp' and t.status in ('approved', 'submitted')
          and exists (select 1 from template_versions v where v.template_id = t.id and v.status = 'approved')
        order by t.name limit 200`,
    );
    const pools = await db.query<{ id: string; name: string }>(`select id, name from discount_pools where status = 'active' order by name limit 100`);
    return {
      settings,
      judgeme: { connected: j?.status === 'active', shopDomain: j?.shop_domain ?? null, hasToken: !!(j?.status === 'active' && j.credential_id) },
      forms: forms.rows,
      templates: templates.rows,
      pools: pools.rows,
    };
  });
}

export async function saveReviewSettings(pool: Pool, actor: Actor, input: ReviewSettings): Promise<{ problems: string[] }> {
  assertCan(actor.role, 'workspace.settings.edit');
  const s: ReviewSettings = {
    ...input,
    rewardCode: input.rewardCode?.trim() || null,
    rewardMessage: input.rewardMessage?.trim() || null,
    formId: input.askMode === 'form' ? input.formId : null,
    rewardPoolId: input.rewardMode === 'unique' ? input.rewardPoolId : null,
  };
  const problems = reviewSettingsProblems(s);
  if (problems.length) return { problems };
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (s.formId) {
      const f = await db.query(`select 1 from wa_forms where id = $1 and status = 'published' and archived_at is null`, [s.formId]);
      if (!f.rowCount) return { problems: ['Publish the form first.'] };
    }
    if (s.templateId) {
      const t = await approvedTemplate(db, s.templateId);
      if (!t?.approved) return { problems: ['The template is not approved yet.'] };
    }
    if (s.publishToJudgeme) {
      const j = await judgeMeConn(db);
      if (!(j?.status === 'active' && j.credential_id)) return { problems: ['Add your Judge.me API token in Settings → Integrations first.'] };
    }
    await db.query(
      `insert into review_settings (workspace_id, enabled, delay_days, ask_mode, form_id, template_id, publish_to_judgeme, low_rating_followup,
                                    reward_mode, reward_code, reward_message, reward_pool_id, enabled_at, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, case when $2 then now() end, $13, now())
       on conflict (workspace_id) do update set enabled = excluded.enabled, delay_days = excluded.delay_days, ask_mode = excluded.ask_mode,
         form_id = excluded.form_id, template_id = excluded.template_id, publish_to_judgeme = excluded.publish_to_judgeme,
         low_rating_followup = excluded.low_rating_followup, reward_mode = excluded.reward_mode, reward_code = excluded.reward_code,
         reward_message = excluded.reward_message, reward_pool_id = excluded.reward_pool_id,
         enabled_at = case when excluded.enabled and not review_settings.enabled then now()
                           when excluded.enabled then review_settings.enabled_at else null end,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s.enabled, s.delayDays, s.askMode, s.formId, s.templateId, s.publishToJudgeme, s.lowRatingFollowup,
       s.rewardMode, s.rewardCode, s.rewardMessage, s.rewardPoolId, actor.userId],
    );
    await audit(db, actor, 'reviews.settings_updated', 'review_settings', null, { ...s });
    return { problems: [] };
  });
}

/** Store the brand's private Judge.me API token (checked first) for publishing reviews. */
export async function connectJudgeMeToken(
  pool: Pool,
  vault: CredentialVault,
  publisher: ReviewsPublisher,
  actor: Actor,
  input: { apiToken: string },
): Promise<JudgeMeStatus> {
  assertCan(actor.role, 'channels.manage');
  const apiToken = (input.apiToken ?? '').trim();
  if (apiToken.length < 10 || apiToken.length > 200 || /\s/.test(apiToken))
    throw new ReviewError('invalid', 'Paste the private API token from Judge.me: Settings → Integrations → View API token.');
  const shopDomain = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ shop_domain: string }>(
      `select shop_domain::text from stores where platform = 'shopify' and uninstalled_at is null and external_shop_id not like 'test:%'
        order by created_at desc limit 1`,
    );
    return r.rows[0]?.shop_domain ?? null;
  });
  if (!shopDomain) throw new ReviewError('invalid', 'Connect your Shopify store first: Judge.me reviews are filed under its products.');
  try {
    await publisher.verifyToken({ shopDomain, apiToken });
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'auth_expired') throw new ReviewError('rejected', 'Judge.me did not accept this token. Copy the private token (not the public one).');
    if (err instanceof ProviderError) throw new ReviewError('unavailable', 'Judge.me could not be reached just now. Try again in a minute.');
    throw err;
  }
  return withWorkspace(pool, ctx(actor), async (db) => {
    const old = await judgeMeConn(db);
    if (old?.credential_id) await vault.revoke(db, old.credential_id);
    const cred = await vault.store(db, actor.workspaceId, { provider: 'judgeme', purpose: 'api_key', secret: apiToken });
    const r = await db.query<{ id: string }>(
      `insert into app_integrations (workspace_id, app, status, webhook_key, created_by, config, credential_id)
       values ($1, 'judgeme', 'active', $2, $3, $4, $5)
       on conflict (workspace_id, app) do update set status = 'active', credential_id = excluded.credential_id,
         config = app_integrations.config || excluded.config
       returning id`,
      [actor.workspaceId, randomBytes(20).toString('hex'), actor.userId, { shop_domain: shopDomain }, cred.id],
    );
    await audit(db, actor, 'integration.judgeme_token_saved', 'app_integrations', r.rows[0]!.id, { shop_domain: shopDomain });
    return { connected: true, shopDomain, hasToken: true };
  });
}

export async function removeJudgeMeToken(pool: Pool, vault: CredentialVault, actor: Actor): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const j = await judgeMeConn(db);
    if (!j?.credential_id) return;
    await vault.revoke(db, j.credential_id);
    await db.query(`update app_integrations set credential_id = null where id = $1`, [j.id]);
    await db.query(`update review_settings set publish_to_judgeme = false, updated_at = now()`);
    await audit(db, actor, 'integration.judgeme_token_removed', 'app_integrations', j.id, {});
  });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
async function queueSession(
  db: Queryable,
  workspaceId: string,
  m: { channelAccountId: string; contactId: string; to: string; key: string; text: string; interactive?: InteractiveMessage; extra?: Record<string, unknown> },
): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
     select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
      where not exists (select 1 from messages where idempotency_key = $5)
     returning id`,
    [workspaceId, m.channelAccountId, m.contactId, m.to, `auto:${m.key}`, {
      kind: 'agent_reply', text: m.interactive ? interactivePreview(m.interactive) : m.text, ...(m.interactive ? { interactive: m.interactive } : {}), by: null, ...m.extra,
    }],
  );
  return r.rows[0]?.id ?? null;
}

/** Queue an approved template (outside the window). Returns the message id or a reason. */
export async function queueTemplateMessage(
  db: Queryable,
  workspaceId: string,
  m: { templateId: string; channelAccountId: string; contactId: string; to: string; key: string; purpose: 'marketing' | 'transactional'; values: Parameters<typeof buildSendComponents>[1]; extra?: Record<string, unknown>; preview: string },
): Promise<{ id: string } | { reason: string }> {
  const t = await approvedTemplate(db, m.templateId);
  const a = t?.approved;
  if (!a) return { reason: 'template_not_approved' };
  const { components, missing } = buildSendComponents(a.draft, m.values);
  if (missing.length) return { reason: 'template_values_missing' };
  const purpose = a.category === 'marketing' ? 'marketing' : m.purpose;
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                           idempotency_key, status, rendered)
     select $1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8, 'queued', $9
      where not exists (select 1 from messages where idempotency_key = $8)
     returning id`,
    [workspaceId, a.channelAccountId ?? m.channelAccountId, m.contactId, m.to, purpose, a.templateId, a.versionId, `auto:${m.key}`,
     { kind: 'template', template_name: a.name, language: a.language, components, category: a.category, text: m.preview, ...m.extra }],
  );
  return r.rows[0] ? { id: r.rows[0].id } : { reason: 'duplicate' };
}

async function marketingOk(db: Queryable, contactId: string): Promise<boolean> {
  const r = await db.query<{ status: string }>(
    `select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`,
    [contactId],
  );
  return r.rows[0]?.status === 'granted';
}

async function defaultAccount(db: Queryable): Promise<string | null> {
  const r = await db.query<{ id: string }>(`select id from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at limit 1`);
  return r.rows[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// Asking (worker)
// ---------------------------------------------------------------------------
interface DueOrder {
  order_id: string;
  order_number: string | null;
  contact_id: string;
  delivered_at: Date;
  item_id: string | null;
  product_id: string | null;
  product_title: string | null;
  first_name: string | null;
  phone: string | null;
}

async function askOne(db: Queryable, workspaceId: string, s: ReviewSettings, o: DueOrder, shop: string): Promise<'sent' | 'skipped'> {
  const shortId = randomBytes(5).toString('hex');
  const w = await windowFor(db, o.contact_id);
  const skip = async (reason: string) => {
    await db.query(
      `insert into review_requests (workspace_id, order_id, order_item_id, product_id, contact_id, short_id, ask_mode, status, skip_reason, delivered_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, 'buttons', 'skipped', $7, $8, now()) on conflict (workspace_id, order_id) do nothing`,
      [workspaceId, o.order_id, o.item_id, o.product_id, o.contact_id, shortId, reason, o.delivered_at],
    );
    return 'skipped' as const;
  };
  if (w.reason === 'opted_out') return skip('opted_out');
  const to = w.to ?? o.phone;
  if (!to) return skip('no_whatsapp_number');
  const accountId = w.channelAccountId ?? (await defaultAccount(db));
  if (!accountId) return skip('no_whatsapp_number_connected');
  const ins = await db.query<{ id: string }>(
    `insert into review_requests (workspace_id, order_id, order_item_id, product_id, contact_id, channel_account_id, short_id, ask_mode, status, delivered_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', $9, now() + make_interval(days => $10))
     on conflict (workspace_id, order_id) do nothing returning id`,
    [workspaceId, o.order_id, o.item_id, o.product_id, o.contact_id, accountId, shortId, w.open ? s.askMode : 'template', o.delivered_at, REVIEW_REQUEST_TTL_DAYS],
  );
  const reqId = ins.rows[0]?.id;
  if (!reqId) return 'skipped';
  let messageId: string | null = null;
  let reason: string | null = null;
  if (w.open) {
    if (s.askMode === 'form' && s.formId) {
      messageId = await queueFormAsk(db, workspaceId, { formId: s.formId, contactId: o.contact_id, channelAccountId: accountId, to, key: `review:${reqId}` });
      if (!messageId) reason = 'form_not_published';
    } else {
      const m = starListMessage({ productTitle: o.product_title, shopName: shop, firstName: o.first_name }, shortId, (n) => reviewMac(reqId, shortId, n));
      messageId = await queueSession(db, workspaceId, { channelAccountId: accountId, contactId: o.contact_id, to, key: `review:${reqId}`, text: '', interactive: m, extra: { review_request_id: reqId } });
    }
  } else if (!s.templateId) {
    reason = 'window_closed_no_template';
  } else {
    const t = await approvedTemplate(db, s.templateId);
    if (t?.approved?.category === 'marketing' && !(await marketingOk(db, o.contact_id))) reason = 'no_marketing_consent';
    // G1: a review ask on a marketing template is marketing, so the account holdout applies.
    else if (t?.approved?.category === 'marketing' && (await marketingHeldOut(db, o.contact_id))) reason = 'held_out';
    else {
      const q = await queueTemplateMessage(db, workspaceId, {
        templateId: s.templateId, channelAccountId: accountId, contactId: o.contact_id, to, key: `review:${reqId}`, purpose: 'transactional',
        values: { firstName: o.first_name, shopName: shop, orderName: o.order_number, productTitle: o.product_title },
        extra: { review_request_id: reqId }, preview: `⭐ Review request for ${o.product_title ?? 'your order'}`,
      });
      if ('id' in q) messageId = q.id;
      else reason = q.reason;
    }
  }
  if (!messageId) {
    await db.query(`update review_requests set status = 'skipped', skip_reason = $2 where id = $1`, [reqId, reason ?? 'not_sent']);
    return 'skipped';
  }
  await db.query(`update review_requests set message_id = $2 where id = $1`, [reqId, messageId]);
  return 'sent';
}

async function queueFormAsk(
  db: Queryable,
  workspaceId: string,
  m: { formId: string; contactId: string; channelAccountId: string; to: string; key: string },
): Promise<string | null> {
  const f = await db.query<{ name: string; external_flow_id: string | null; status: string; message_body: string; message_cta: string; channel_account_id: string | null; published_definition: unknown }>(
    `select name, external_flow_id, status, message_body, message_cta, channel_account_id, published_definition from wa_forms where id = $1 and archived_at is null`,
    [m.formId],
  );
  const form = f.rows[0];
  if (!form || form.status !== 'published' || !form.external_flow_id) return null;
  const live = form.published_definition ? isLiveForm(parseFormDefinition(form.published_definition)) : false;
  const token = flowToken(m.formId, randomBytes(6).toString('hex'));
  const im: InteractiveMessage = {
    kind: 'flow', body: form.message_body, flowId: form.external_flow_id, flowCta: form.message_cta, flowToken: token, formName: form.name,
    ...(live ? { live: true } : { screen: 'PAGE_A' }),
  };
  if (validateInteractive(im).length) return null;
  const id = await queueSession(db, workspaceId, { channelAccountId: m.channelAccountId, contactId: m.contactId, to: m.to, key: m.key, text: '', interactive: im, extra: { form_id: m.formId } });
  await db.query(
    `insert into wa_form_tokens (workspace_id, token, form_id, contact_id, channel_account_id) values ($1, $2, $3, $4, $5) on conflict do nothing`,
    [workspaceId, token, m.formId, m.contactId, form.channel_account_id ?? m.channelAccountId],
  );
  return id;
}

export interface ReviewWorkSummary {
  asked: number;
  skipped: number;
  expired: number;
  pushed: number;
  pushFailed: number;
  pushSkipped: number;
}

/** Signed public link to a review photo, for Judge.me to download (ingress /m/...). */
export function reviewPhotoUrl(linkBase: string, secret: string, fileId: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + REVIEW_PHOTO_LINK_TTL_HOURS * 3600;
  const sig = createHmac('sha256', secret).update(`${fileId}.${exp}`).digest('hex').slice(0, 32);
  return `${linkBase.replace(/\/+$/, '')}/m/${fileId}.${exp}.${sig}`;
}

/** One worker pass: expire old asks, ask for due orders, push reviews to Judge.me. */
export async function runReviewWork(
  pool: Pool,
  vault: CredentialVault,
  publisher: ReviewsPublisher,
  workspaceId: string,
  opts: { linkBase: string; photoSecret?: string | null; limit?: number; deadlineMs?: number },
): Promise<ReviewWorkSummary> {
  const started = Date.now();
  const sum: ReviewWorkSummary = { asked: 0, skipped: 0, expired: 0, pushed: 0, pushFailed: 0, pushSkipped: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = await readSettings(db);
    // Asks that ran out: a rating with no words still counts (submitted as is).
    const stale = await db.query<{ id: string; status: string }>(
      `select id, status from review_requests where status in ('sent', 'rated', 'collecting') and expires_at <= now() for update skip locked limit 200`,
    );
    for (const r of stale.rows) {
      if (r.status === 'sent') await db.query(`update review_requests set status = 'expired' where id = $1`, [r.id]);
      else {
        const rv = await db.query<{ id: string }>(`select id from reviews where request_id = $1 and status = 'collecting'`, [r.id]);
        if (rv.rows[0]) await submitReview(db, workspaceId, rv.rows[0].id, s, null);
        else await db.query(`update review_requests set status = 'expired' where id = $1`, [r.id]);
      }
      sum.expired++;
    }
    if (!s.enabled || !s.enabledAt) return;
    const shop = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId])).rows[0]?.name ?? '';
    const due = await db.query<DueOrder>(
      `select o.id as order_id, o.order_number, o.contact_id, f.delivered_at,
              i.id as item_id, i.product_id, coalesce(p.title, i.title) as product_title, c.first_name, c.phone_e164 as phone
         from orders o
         join lateral (select max(coalesce(f.delivered_at, f.updated_at)) as delivered_at from fulfillments f
                        where f.order_id = o.id and f.shipment_status = 'delivered') f on f.delivered_at is not null
         join contacts c on c.id = o.contact_id and c.deleted_at is null and c.pseudonymised_at is null
         left join lateral (select i.* from order_items i where i.order_id = o.id
                             order by (i.product_id is not null) desc, i.unit_price * i.quantity desc, i.id limit 1) i on true
         left join products p on p.id = i.product_id
        where o.contact_id is not null and o.cancelled_at is null and o.returned_at is null
          and f.delivered_at >= $1 and f.delivered_at <= now() - make_interval(days => $2)
          and not exists (select 1 from review_requests q where q.order_id = o.id)
        order by f.delivered_at limit $3`,
      [s.enabledAt, s.delayDays, limit],
    );
    for (const o of due.rows) {
      if (Date.now() - started > (opts.deadlineMs ?? 40_000)) break;
      if (reviewDueAt(o.delivered_at, s.delayDays).getTime() > Date.now()) continue;
      // One ask per customer per day, however many orders arrived.
      const recent = await db.query(`select 1 from review_requests where contact_id = $1 and sent_at > now() - interval '1 day' and status <> 'skipped' limit 1`, [o.contact_id]);
      if (recent.rowCount) continue;
      const out = await askOne(db, workspaceId, s, o, shop);
      sum[out === 'sent' ? 'asked' : 'skipped']++;
    }
  });
  const p = await pushPendingReviews(pool, vault, publisher, workspaceId, opts, started);
  sum.pushed = p.pushed;
  sum.pushFailed = p.failed;
  sum.pushSkipped = p.skipped;
  return sum;
}

// ---------------------------------------------------------------------------
// Inbound (inside processInboundMessage's transaction)
// ---------------------------------------------------------------------------
interface RequestRow {
  id: string;
  short_id: string;
  status: string;
  order_id: string;
  order_item_id: string | null;
  product_id: string | null;
  contact_id: string;
  channel_account_id: string | null;
  ask_mode: string;
  message_id: string | null;
}
const REQ_COLS = `id, short_id, status, order_id, order_item_id, product_id, contact_id, channel_account_id, ask_mode, message_id`;

export type ReviewInboundOutcome = 'rated' | 'asked' | 'details' | 'photo' | 'submitted' | null;

export interface ReviewInboundInput {
  contactId: string;
  inboundId: string;
  channelAccountId: string;
  to: string | null;
  type: string;
  payload: string | null;
  text: string | null;
  contextProviderMessageId: string | null;
  mediaFileId: string | null;
}

export async function handleReviewInbound(db: Queryable, workspaceId: string, m: ReviewInboundInput): Promise<ReviewInboundOutcome> {
  const p = parseReviewPayload(m.payload);
  if (p) {
    const r = await db.query<RequestRow>(`select ${REQ_COLS} from review_requests where short_id = $1 for update`, [p.shortId]);
    const req = r.rows[0];
    if (!req || req.contact_id !== m.contactId || reviewMac(req.id, req.short_id, p.rating) !== p.mac) return null;
    if (!['sent', 'rated', 'collecting'].includes(req.status)) return null;
    await applyRating(db, workspaceId, req, p.rating, 'whatsapp_buttons', m);
    return 'rated';
  }
  // A tap on the review template's buttons (no payload of ours): stars count; anything else gets the list.
  if (m.contextProviderMessageId && (m.type === 'button' || m.type === 'interactive')) {
    const r = await db.query<RequestRow>(
      `select ${REQ_COLS.split(', ').map((c) => `q.${c}`).join(', ')} from review_requests q
         join messages msg on msg.id = q.message_id and msg.provider_message_id = $1
        where q.contact_id = $2 and q.status = 'sent' for update of q`,
      [m.contextProviderMessageId, m.contactId],
    );
    const req = r.rows[0];
    if (req) {
      const rating = parseRating(m.text) ?? parseRating(m.payload);
      if (rating) {
        await applyRating(db, workspaceId, req, rating, 'whatsapp_template', m);
        return 'rated';
      }
      if (m.to) {
        const shop = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId])).rows[0]?.name ?? '';
        const info = await db.query<{ title: string | null; first_name: string | null }>(
          `select (select coalesce(p.title, i.title) from order_items i left join products p on p.id = i.product_id where i.id = $1) as title,
                  (select first_name from contacts where id = $2) as first_name`,
          [req.order_item_id, m.contactId],
        );
        const list = starListMessage({ productTitle: info.rows[0]?.title ?? null, shopName: shop, firstName: info.rows[0]?.first_name ?? null }, req.short_id, (n) => reviewMac(req.id, req.short_id, n));
        await queueSession(db, workspaceId, { channelAccountId: m.channelAccountId, contactId: m.contactId, to: m.to, key: `review-list:${req.id}`, text: '', interactive: list });
        return 'asked';
      }
    }
  }
  // Words and photos while the review is collecting.
  const c = await db.query<RequestRow & { review_id: string }>(
    `select ${REQ_COLS.split(', ').map((x) => `q.${x}`).join(', ')}, r.id as review_id from review_requests q
       join reviews r on r.request_id = q.id and r.status = 'collecting'
      where q.contact_id = $1 and q.status = 'collecting' and q.rated_at > now() - make_interval(hours => $2)
      order by q.rated_at desc limit 1 for update of q`,
    [m.contactId, REVIEW_DETAILS_TTL_HOURS],
  );
  const open = c.rows[0];
  if (open) {
    if (m.mediaFileId && m.type !== 'audio') {
      await addPhoto(db, open.review_id, m.mediaFileId);
      // A caption is their words.
      if (!m.text?.trim()) return 'photo';
    }
    const t = m.text?.trim();
    if (!t) return m.mediaFileId ? 'photo' : null;
    const s = await readSettings(db);
    if (isSkipReply(t)) await submitReview(db, workspaceId, open.review_id, s, m);
    else {
      await db.query(`update reviews set body = $2, updated_at = now() where id = $1`, [open.review_id, t.slice(0, 2000)]);
      await submitReview(db, workspaceId, open.review_id, s, m);
    }
    return 'submitted';
  }
  // A photo just after the words: it still joins the review before it goes to Judge.me.
  if (m.mediaFileId && m.type !== 'audio') {
    const late = await db.query<{ id: string }>(
      `select id from reviews where contact_id = $1 and status = 'submitted' and push_status in ('pending', 'not_sent')
          and submitted_at > now() - make_interval(mins => $2) order by submitted_at desc limit 1`,
      [m.contactId, REVIEW_PHOTO_GRACE_MINUTES],
    );
    if (late.rows[0]) {
      await addPhoto(db, late.rows[0].id, m.mediaFileId);
      return 'photo';
    }
  }
  // A typed rating ("5") right after the star list.
  const rating = m.text ? parseRating(m.text) : null;
  if (rating && !m.payload) {
    const r = await db.query<RequestRow>(
      `select ${REQ_COLS} from review_requests where contact_id = $1 and status = 'sent' and ask_mode <> 'form'
          and sent_at > now() - interval '3 days' order by sent_at desc limit 1 for update`,
      [m.contactId],
    );
    if (r.rows[0]) {
      await applyRating(db, workspaceId, r.rows[0], rating, r.rows[0].ask_mode === 'template' ? 'whatsapp_template' : 'whatsapp_buttons', m);
      return 'rated';
    }
  }
  return null;
}

async function addPhoto(db: Queryable, reviewId: string, fileId: string) {
  await db.query(
    `update reviews set photo_file_ids = array_append(photo_file_ids, $2::uuid), updated_at = now()
      where id = $1 and cardinality(photo_file_ids) < $3 and not ($2::uuid = any(photo_file_ids))`,
    [reviewId, fileId, REVIEW_MAX_PHOTOS],
  );
}

async function upsertReview(
  db: Queryable,
  workspaceId: string,
  req: RequestRow,
  rating: number,
  source: 'whatsapp_buttons' | 'whatsapp_form' | 'whatsapp_template',
  body: string | null,
): Promise<string | null> {
  const line = await db.query<{ external_line_id: string | null; verified: boolean }>(
    `select i.external_line_id, (o.cancelled_at is null and o.returned_at is null and o.contact_id = $3) as verified
       from orders o left join order_items i on i.id = $2 where o.id = $1`,
    [req.order_id, req.order_item_id, req.contact_id],
  );
  const lineKey = reviewLineKey({ orderId: req.order_id, lineExternalId: line.rows[0]?.external_line_id ?? null, productId: req.product_id });
  // Dedupe by order line: a second rating for the same line updates it while still collecting.
  const r = await db.query<{ id: string }>(
    `insert into reviews (workspace_id, request_id, order_id, order_item_id, product_id, contact_id, line_key, rating, body, verified_buyer, source)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (workspace_id, line_key) do update set rating = excluded.rating, body = coalesce(excluded.body, reviews.body), updated_at = now()
       where reviews.status = 'collecting'
     returning id`,
    [workspaceId, req.id, req.order_id, req.order_item_id, req.product_id, req.contact_id, lineKey, rating, body, line.rows[0]?.verified ?? false, source],
  );
  return r.rows[0]?.id ?? null;
}

async function applyRating(
  db: Queryable,
  workspaceId: string,
  req: RequestRow,
  rating: number,
  source: 'whatsapp_buttons' | 'whatsapp_template',
  m: ReviewInboundInput,
) {
  const id = await upsertReview(db, workspaceId, req, rating, source, null);
  if (!id) return;
  await db.query(`update review_requests set status = 'collecting', rated_at = now() where id = $1`, [req.id]);
  if (m.to)
    await queueSession(db, workspaceId, { channelAccountId: m.channelAccountId, contactId: m.contactId, to: m.to, key: `review-details:${req.id}:${rating}`, text: detailsPrompt(rating) });
}

/** A submitted Form that is the brand's review form, for a customer with an open ask. */
export async function handleReviewForm(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; formId: string; answers: Array<{ key: string; label: string; text: string }>; channelAccountId: string; to: string | null },
): Promise<boolean> {
  const s = await readSettings(db);
  if (s.askMode !== 'form' || s.formId !== m.formId) return false;
  const r = await db.query<RequestRow>(
    `select ${REQ_COLS} from review_requests where contact_id = $1 and status in ('sent', 'collecting') and expires_at > now()
      order by sent_at desc limit 1 for update`,
    [m.contactId],
  );
  const req = r.rows[0];
  if (!req) return false;
  const { rating, body } = reviewFromFormAnswers(m.answers);
  if (!rating) return false;
  const id = await upsertReview(db, workspaceId, req, rating, 'whatsapp_form', body);
  if (!id) return false;
  await db.query(`update review_requests set status = 'collecting', rated_at = now() where id = $1`, [req.id]);
  await submitReview(db, workspaceId, id, s, { channelAccountId: m.channelAccountId, contactId: m.contactId, to: m.to });
  return true;
}

/**
 * Optional reward after a review. `unique` takes one code from the brand's G2 discount code pool;
 * replace this hook (setReviewRewardIssuer) to issue codes another way.
 */
export type ReviewRewardIssuer = (db: Queryable, input: { poolId: string; contactId: string; reviewId: string }) => Promise<string | null>;
let rewardIssuer: ReviewRewardIssuer = async (db, input) => {
  const r = await assignDiscountCode(db, input.poolId, input.contactId, { type: 'other', id: input.reviewId });
  return r.ok ? r.code : null;
};
export function setReviewRewardIssuer(fn: ReviewRewardIssuer): void {
  rewardIssuer = fn;
}

async function submitReview(
  db: Queryable,
  workspaceId: string,
  reviewId: string,
  s: ReviewSettings,
  m: { channelAccountId: string; contactId: string; to: string | null } | null,
) {
  const r = await db.query<{ id: string; rating: number; body: string | null; contact_id: string | null; request_id: string | null; product_title: string | null; order_number: string | null }>(
    `update reviews v set status = 'submitted', submitted_at = now(), updated_at = now(),
            push_status = case when $2 then 'pending' else 'not_sent' end,
            push_after = now() + make_interval(mins => $3)
       from reviews old
       left join products p on p.id = old.product_id
       left join orders o on o.id = old.order_id
      where v.id = $1 and old.id = v.id and v.status = 'collecting'
      returning v.id, v.rating, v.body, v.contact_id, v.request_id, p.title as product_title, o.order_number`,
    [reviewId, s.publishToJudgeme, REVIEW_PHOTO_GRACE_MINUTES],
  );
  const rv = r.rows[0];
  if (!rv) return;
  if (rv.request_id) await db.query(`update review_requests set status = 'submitted' where id = $1`, [rv.request_id]);
  const low = isLowRating(rv.rating) && s.lowRatingFollowup;
  if (low && rv.contact_id) {
    const note = `Low review: ${rv.rating}★ for ${rv.product_title ?? 'their order'}${rv.order_number ? ` (order ${rv.order_number})` : ''}.` +
      `${rv.body ? ` They wrote: “${rv.body.slice(0, 600)}”` : ''} Please follow up with them here.`;
    await db.query(`insert into conversation_notes (workspace_id, contact_id, author_id, body) values ($1, $2, null, $3)`, [workspaceId, rv.contact_id, note.slice(0, 2000)]);
    // Reopen the chat for the team.
    await db.query(
      `insert into conversation_states (workspace_id, contact_id, closed_at, updated_at) values ($1, $2, null, now())
       on conflict (workspace_id, contact_id) do update set closed_at = null, closed_by = null, updated_at = now()`,
      [workspaceId, rv.contact_id],
    );
    await autoAssignConversation(db, workspaceId, rv.contact_id);
    await db.query(`update reviews set followup_status = 'open' where id = $1`, [rv.id]);
  }
  let reward: { code: string; message: string | null } | null = null;
  if (rv.contact_id && s.rewardMode !== 'none') {
    let code: string | null = null;
    if (s.rewardMode === 'static') code = s.rewardCode;
    else if (s.rewardPoolId) code = await rewardIssuer(db, { poolId: s.rewardPoolId, contactId: rv.contact_id, reviewId: rv.id }).catch(() => null);
    if (code) {
      reward = { code, message: s.rewardMessage };
      await db.query(`update reviews set reward_code = $2, reward_sent_at = now() where id = $1`, [rv.id, code]);
    }
  }
  if (m?.to && rv.contact_id)
    await queueSession(db, workspaceId, { channelAccountId: m.channelAccountId, contactId: rv.contact_id, to: m.to, key: `review-thanks:${rv.id}`, text: thankYouText(rv.rating, reward, s.lowRatingFollowup) });
}

// ---------------------------------------------------------------------------
// Judge.me (worker, outside transactions)
// ---------------------------------------------------------------------------
async function pushPendingReviews(
  pool: Pool,
  vault: CredentialVault,
  publisher: ReviewsPublisher,
  workspaceId: string,
  opts: { linkBase: string; photoSecret?: string | null; limit?: number; deadlineMs?: number },
  started: number,
): Promise<{ pushed: number; failed: number; skipped: number }> {
  const out = { pushed: 0, failed: 0, skipped: 0 };
  const loaded = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const rows = await db.query<{
      id: string; rating: number; title: string | null; body: string | null; photo_file_ids: string[]; push_attempts: number;
      product_external_id: string | null; email: string | null; first_name: string | null; last_name: string | null; photos_pending: number;
    }>(
      `select r.id, r.rating, r.title, r.body, r.photo_file_ids, r.push_attempts, p.external_id as product_external_id,
              c.email::text as email, c.first_name, c.last_name,
              (select count(*)::int from media_files f where f.id = any(r.photo_file_ids) and f.status = 'pending') as photos_pending
         from reviews r left join products p on p.id = r.product_id left join contacts c on c.id = r.contact_id
        where r.push_status = 'pending' and (r.push_after is null or r.push_after <= now())
        order by r.push_after nulls first limit $1 for update of r skip locked`,
      [Math.min(opts.limit ?? 50, 100)],
    );
    if (!rows.rows.length) return null;
    const j = await judgeMeConn(db);
    if (!(j?.status === 'active' && j.credential_id && j.shop_domain)) {
      await db.query(`update reviews set push_status = 'failed', push_error = 'Judge.me is not connected. Add the API token in Settings → Integrations.' where id = any($1::uuid[])`, [rows.rows.map((x) => x.id)]);
      out.failed += rows.rowCount ?? 0;
      return null;
    }
    const token = await vault.use(db, workspaceId, j.credential_id, async (b) => b.toString('utf8')).catch(() => null);
    if (!token) return null;
    return { rows: rows.rows, token, shopDomain: j.shop_domain };
  });
  if (!loaded) return out;
  for (const r of loaded.rows) {
    if (Date.now() - started > (opts.deadlineMs ?? 45_000)) break;
    const reason = judgeMeSkipReason({ email: r.email, productExternalId: r.product_external_id });
    if (reason) {
      await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update reviews set push_status = 'skipped', push_error = $2 where id = $1`, [r.id, reason]));
      out.skipped++;
      continue;
    }
    // Wait (a little) for photos still downloading from Meta.
    if (r.photos_pending > 0 && r.push_attempts < 3) {
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update reviews set push_attempts = push_attempts + 1, push_after = now() + interval '5 minutes' where id = $1`, [r.id]));
      continue;
    }
    const stored = r.photos_pending > 0
      ? await withWorkspace(pool, sys(workspaceId), async (db) =>
          (await db.query<{ id: string }>(`select id from media_files where id = any($1::uuid[]) and status = 'stored' and kind = 'image'`, [r.photo_file_ids])).rows.map((x) => x.id))
      : r.photo_file_ids;
    const pictureUrls = opts.photoSecret ? stored.map((f) => reviewPhotoUrl(opts.linkBase, opts.photoSecret!, f)) : [];
    const name = [r.first_name, r.last_name].filter(Boolean).join(' ') || 'Customer';
    const payload = judgeMePayload({ shopDomain: loaded.shopDomain, productExternalId: r.product_external_id!, name, email: r.email!, rating: r.rating, title: r.title, body: r.body, pictureUrls });
    try {
      const res = await publisher.createReview({ apiToken: loaded.token, payload });
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update reviews set push_status = 'sent', judgeme_review_id = $2, pushed_at = now(), push_error = null, push_attempts = push_attempts + 1 where id = $1`, [r.id, res.id]));
      out.pushed++;
    } catch (err) {
      const pe = err instanceof ProviderError ? err : null;
      // A timeout may have created the review: Judge.me has no dedupe, so never resend it blindly.
      const ambiguous = pe?.kind === 'provider_unavailable' && pe.providerCode === 'network';
      const retry = !ambiguous && (pe?.kind === 'rate_limited' || pe?.kind === 'provider_unavailable') && r.push_attempts < 5;
      const message = pe?.kind === 'auth_expired'
        ? 'Judge.me refused the API token. Add a current token in Settings → Integrations, then resend.'
        : ambiguous
          ? 'Judge.me did not answer. Check whether the review is on Judge.me before sending it again.'
          : pe?.kind === 'bad_request'
            ? `Judge.me refused it: ${pe.providerCode ?? 'bad request'}`
            : 'Judge.me could not be reached; retrying.';
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(
          `update reviews set push_status = case when $3 then 'pending' else 'failed' end, push_error = $2, push_attempts = push_attempts + 1,
                  push_after = now() + make_interval(mins => (push_attempts + 1) * (push_attempts + 1) * 5) where id = $1`,
          [r.id, message.slice(0, 300), retry],
        ));
      if (!retry) out.failed++;
      if (pe?.kind === 'auth_expired') break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Report and list (web)
// ---------------------------------------------------------------------------
export interface ReviewRow {
  id: string;
  rating: number;
  body: string | null;
  photoFileIds: string[];
  verifiedBuyer: boolean;
  status: 'collecting' | 'submitted';
  pushStatus: string;
  pushError: string | null;
  followupStatus: 'none' | 'open' | 'done';
  rewardCode: string | null;
  productTitle: string | null;
  orderNumber: string | null;
  contactId: string | null;
  contactName: string | null;
  createdAt: Date;
}

export async function reviewsReport(pool: Pool, actor: Actor, days = 30): Promise<ReviewReport> {
  assertCan(actor.role, 'analytics.read');
  const d = Math.min(Math.max(Math.round(days), 1), 365);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const q = await db.query<{ n: number }>(
      `select count(*)::int as n from review_requests where status <> 'skipped' and sent_at > now() - make_interval(days => $1)`,
      [d],
    );
    const r = await db.query<{ rating: number; photos: number; push_status: string; followup_status: string }>(
      `select r.rating, cardinality(r.photo_file_ids) as photos, r.push_status, r.followup_status from reviews r
        where r.status = 'submitted' and r.created_at > now() - make_interval(days => $1)`,
      [d],
    );
    return reviewReport(q.rows[0]?.n ?? 0, r.rows.map((x) => ({ rating: x.rating, photos: x.photos, pushStatus: x.push_status, followupStatus: x.followup_status })));
  });
}

export async function listReviews(
  pool: Pool,
  actor: Actor,
  opts: { rating?: number | null; followup?: boolean; limit?: number } = {},
): Promise<ReviewRow[]> {
  assertCan(actor.role, 'analytics.read');
  const pii = can(actor.role, 'contacts.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; rating: number; body: string | null; photo_file_ids: string[]; verified_buyer: boolean; status: ReviewRow['status'];
      push_status: string; push_error: string | null; followup_status: ReviewRow['followupStatus']; reward_code: string | null;
      product_title: string | null; order_number: string | null; contact_id: string | null; contact_name: string | null; created_at: Date;
    }>(
      `select r.id, r.rating, r.body, r.photo_file_ids, r.verified_buyer, r.status, r.push_status, r.push_error, r.followup_status, r.reward_code,
              p.title as product_title, o.order_number, r.contact_id,
              nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, r.created_at
         from reviews r left join products p on p.id = r.product_id left join orders o on o.id = r.order_id left join contacts c on c.id = r.contact_id
        where ($1::int is null or r.rating = $1) and (not $2 or r.followup_status = 'open')
        order by r.created_at desc limit $3`,
      [opts.rating && opts.rating >= 1 && opts.rating <= 5 ? opts.rating : null, Boolean(opts.followup), Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    return r.rows.map((x) => ({
      id: x.id, rating: x.rating, body: pii ? x.body : null, photoFileIds: pii ? x.photo_file_ids : [], verifiedBuyer: x.verified_buyer, status: x.status,
      pushStatus: x.push_status, pushError: x.push_error, followupStatus: x.followup_status, rewardCode: x.reward_code,
      productTitle: x.product_title, orderNumber: x.order_number, contactId: pii ? x.contact_id : null, contactName: pii ? x.contact_name : null, createdAt: x.created_at,
    }));
  });
}

export async function markReviewFollowedUp(pool: Pool, actor: Actor, reviewId: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(reviewId)) throw new ReviewError('not_found', 'Review not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(
      `update reviews set followup_status = 'done', followup_done_by = $2, followup_done_at = now(), updated_at = now() where id = $1 and followup_status = 'open'`,
      [reviewId, actor.userId],
    );
    if (!r.rowCount) throw new ReviewError('not_found', 'This follow-up is already done.');
    await audit(db, actor, 'reviews.followup_done', 'reviews', reviewId, {});
  });
}

/** Send a failed or not-sent review to Judge.me again (owner/admin, after checking Judge.me). */
export async function resendReview(pool: Pool, actor: Actor, reviewId: string): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(reviewId)) throw new ReviewError('not_found', 'Review not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(
      `update reviews set push_status = 'pending', push_after = now(), push_error = null, push_attempts = 0, updated_at = now()
        where id = $1 and status = 'submitted' and push_status in ('failed', 'not_sent')`,
      [reviewId],
    );
    if (!r.rowCount) throw new ReviewError('not_found', 'Only a failed or not-sent review can be sent.');
    await audit(db, actor, 'reviews.resent', 'reviews', reviewId, {});
  });
}

export async function workspacesWithReviewWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_review_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}
