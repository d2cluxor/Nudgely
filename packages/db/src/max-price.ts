import {
  DEFAULT_MAX_PRICE_SETTINGS,
  LIKELY_BUYER,
  assertCan,
  bidMultiplier,
  capForBidAmount,
  countryOfPhone,
  effectiveCaps,
  effectiveMarketingRoute,
  isLikelyBuyer,
  maxPriceApplies,
  maxPriceDecision,
  maxPriceEstimate,
  templateBidFor,
  validateCaps,
  type CampaignMaxPrice,
  type CampaignMaxPriceMode,
  type MaxPriceEstimate,
  type MaxPriceSettings,
  type MaxPriceUnavailableAction,
  type WorkspaceRole,
} from '@nudgely/core';
import { LIVE_CONTACT, segmentAudienceWhere } from './segments';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Max price per marketing message (G11). Brand default and per-campaign caps; before a capped
 * campaign sends, the worker sets the template's cap at Meta (ensureRunTemplateCaps); each
 * message then carries a multiplier (maxPricePlanIn, called from the campaign sender). 131065
 * answers are remembered per country (maxPriceUnavailable). See packages/core/src/max-price.ts.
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

export class MaxPriceError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'locked',
    message: string,
  ) {
    super(message);
    this.name = 'MaxPriceError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Brand settings
// ---------------------------------------------------------------------------

export interface MaxPriceSettingsView extends MaxPriceSettings {
  updatedAt: Date | null;
}

export async function maxPriceSettingsIn(db: Queryable): Promise<MaxPriceSettingsView> {
  const r = await db.query<{
    enabled: boolean; default_cap_paise: number | null; unavailable_action: MaxPriceUnavailableAction;
    buyer_cap_paise: number | null; unsupported_countries: string[]; updated_at: Date;
  }>(`select enabled, default_cap_paise, unavailable_action, buyer_cap_paise, unsupported_countries, updated_at from max_price_settings limit 1`);
  const s = r.rows[0];
  if (!s) return { ...DEFAULT_MAX_PRICE_SETTINGS, updatedAt: null };
  return {
    enabled: s.enabled,
    defaultCapPaise: s.default_cap_paise,
    unavailableAction: s.unavailable_action,
    buyerCapPaise: s.buyer_cap_paise,
    unsupportedCountries: s.unsupported_countries ?? [],
    updatedAt: s.updated_at,
  };
}

export async function getMaxPriceSettings(pool: Pool, actor: Actor): Promise<MaxPriceSettingsView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), maxPriceSettingsIn);
}

export interface MaxPriceSettingsInput {
  enabled: boolean;
  defaultCapPaise: number | null;
  unavailableAction: string;
  buyerCapPaise: number | null;
}

export async function saveMaxPriceSettings(pool: Pool, actor: Actor, input: MaxPriceSettingsInput): Promise<MaxPriceSettingsView> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (input.unavailableAction !== 'send_uncapped' && input.unavailableAction !== 'skip')
    throw new MaxPriceError('invalid', 'Choose what happens where WhatsApp does not offer max price.');
  const errs = validateCaps(input.defaultCapPaise, input.buyerCapPaise, { required: input.enabled });
  if (errs.length) throw new MaxPriceError('invalid', errs[0]!);
  return withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into max_price_settings (workspace_id, enabled, default_cap_paise, unavailable_action, buyer_cap_paise, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (workspace_id) do update set enabled = excluded.enabled, default_cap_paise = excluded.default_cap_paise,
         unavailable_action = excluded.unavailable_action, buyer_cap_paise = excluded.buyer_cap_paise,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, input.enabled, input.defaultCapPaise, input.unavailableAction, input.buyerCapPaise, actor.userId],
    );
    await audit(db, actor, 'max_price.settings_saved', 'workspaces', actor.workspaceId, {
      enabled: input.enabled, default_cap_paise: input.defaultCapPaise, unavailable_action: input.unavailableAction, buyer_cap_paise: input.buyerCapPaise,
    });
    return maxPriceSettingsIn(db);
  });
}

// ---------------------------------------------------------------------------
// Per campaign
// ---------------------------------------------------------------------------

async function campaignCapsIn(db: Queryable, campaignId: string): Promise<CampaignMaxPrice | null> {
  const r = await db.query<{ max_price_mode: CampaignMaxPriceMode; max_price_paise: number | null; max_price_buyer_paise: number | null }>(
    `select max_price_mode, max_price_paise, max_price_buyer_paise from campaigns where id = $1`,
    [campaignId],
  );
  const c = r.rows[0];
  return c ? { mode: c.max_price_mode, capPaise: c.max_price_paise, buyerCapPaise: c.max_price_buyer_paise } : null;
}

export async function setCampaignMaxPrice(pool: Pool, actor: Actor, campaignId: string, input: CampaignMaxPrice): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(campaignId)) throw new MaxPriceError('not_found', 'Campaign not found.');
  if (!['default', 'off', 'custom'].includes(input.mode)) throw new MaxPriceError('invalid', 'Choose a max price option.');
  const custom = input.mode === 'custom';
  const errs = custom ? validateCaps(input.capPaise, input.buyerCapPaise, { required: true }) : [];
  if (errs.length) throw new MaxPriceError('invalid', errs[0]!);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ status: string; channel: string }>(`select status::text, channel::text from campaigns where id = $1 for update`, [campaignId]);
    const row = c.rows[0];
    if (!row) throw new MaxPriceError('not_found', 'Campaign not found.');
    if (row.channel !== 'whatsapp') throw new MaxPriceError('invalid', 'Max price is for WhatsApp campaigns.');
    if (!['draft', 'scheduled', 'paused'].includes(row.status)) throw new MaxPriceError('locked', 'This campaign already sent; its max price cannot change.');
    await db.query(
      `update campaigns set max_price_mode = $2, max_price_paise = $3, max_price_buyer_paise = $4, updated_at = now() where id = $1`,
      [campaignId, input.mode, custom ? input.capPaise : null, custom ? input.buyerCapPaise : null],
    );
    await audit(db, actor, 'campaign.max_price_set', 'campaigns', campaignId, {
      mode: input.mode, cap_paise: custom ? input.capPaise : null, buyer_cap_paise: custom ? input.buyerCapPaise : null,
    });
  });
}

/** Likely buyers among `where` (contacts alias c), in SQL with the same thresholds as isLikelyBuyer. */
export const LIKELY_BUYER_SQL = `((c.p_alive >= ${LIKELY_BUYER.minPAlive} and c.expected_orders_90d >= ${LIKELY_BUYER.minExpectedOrders90d})
  or (c.next_order_on is not null and c.next_order_on <= current_date + ${LIKELY_BUYER.dueWithinDays}
      and (c.p_alive is null or c.p_alive >= ${LIKELY_BUYER.minPAlive / 2})))`;

export interface CampaignMaxPriceView {
  mode: CampaignMaxPriceMode;
  capPaise: number | null;
  buyerCapPaise: number | null;
  brand: MaxPriceSettingsView;
  /** The caps that will be used, or null (Meta's published rate). */
  effective: { capPaise: number; buyerCapPaise: number | null } | null;
  /** Why no cap will be sent even though one is set (null when it will be). */
  notApplied: string | null;
  estimate: MaxPriceEstimate | null;
  templateCapPaise: number | null;
  /** What Meta reported paying per delivered message (from pricing webhooks). */
  actual: { delivered: number; priced: number; totalInr: number; avgInr: number | null; capped: number; skipped: number; notOffered: number };
}

/**
 * The campaign page's max price panel: caps, whether they apply, "up to ₹X" for `sendable`
 * people (likely buyers counted in the segment), and what Meta actually charged so far.
 */
export async function campaignMaxPriceView(pool: Pool, actor: Actor, campaignId: string, sendable: number): Promise<CampaignMaxPriceView | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{
      max_price_mode: CampaignMaxPriceMode; max_price_paise: number | null; max_price_buyer_paise: number | null; channel: string;
      segment_id: string | null; template_id: string | null; category: string | null; max_price_bid: number | null;
      provider: string | null; marketing_route: string | null; since: Date | null;
    }>(
      `select c.max_price_mode, c.max_price_paise, c.max_price_buyer_paise, c.channel::text, c.segment_id, c.template_id,
              t.category, t.max_price_bid, a.provider, a.marketing_route, coalesce(a.connected_at, a.created_at) as since
         from campaigns c left join templates t on t.id = c.template_id
         left join channel_accounts a on a.id = coalesce(t.channel_account_id, c.channel_account_id)
        where c.id = $1`,
      [campaignId],
    );
    const row = c.rows[0];
    if (!row || row.channel !== 'whatsapp') return null;
    const brand = await maxPriceSettingsIn(db);
    const campaign = { mode: row.max_price_mode, capPaise: row.max_price_paise, buyerCapPaise: row.max_price_buyer_paise };
    const effective = effectiveCaps(brand, campaign);
    let notApplied: string | null = null;
    if (effective) {
      const route = effectiveMarketingRoute(row.marketing_route, row.since, new Date());
      if (row.provider !== 'meta_cloud') notApplied = 'The test number has no real WhatsApp charges, so no cap is sent.';
      else if (row.category && row.category !== 'marketing') notApplied = 'Max price is only for marketing templates.';
      else if (!maxPriceApplies({ provider: row.provider, category: row.category ?? 'marketing', route, toPhone: true }))
        notApplied = 'This number sends marketing on the plain Cloud API, which does not take a max price. Turn on the Marketing Messages API in Settings → Channels.';
    }
    let buyers = 0;
    if (effective?.buyerCapPaise && row.segment_id) {
      const params: unknown[] = [];
      const aud = await segmentAudienceWhere(db, row.segment_id, params);
      if (aud) {
        const r = await db.query<{ total: number; buyers: number }>(
          `select count(*)::int as total, count(*) filter (where ${LIKELY_BUYER_SQL})::int as buyers
             from contacts c where ${LIVE_CONTACT} and c.phone_e164 is not null and (${aud.where})`,
          params,
        );
        const t = r.rows[0];
        // The segment's share of likely buyers, applied to the people who can be messaged.
        if (t && t.total) buyers = Math.round((t.buyers / t.total) * sendable);
      }
    }
    const a = await db.query<{ delivered: number; priced: number; total: string | null; capped: number; skipped: number; not_offered: number }>(
      `select count(*) filter (where delivered_at is not null)::int as delivered,
              count(*) filter (where cost_amount is not null and coalesce(cost_currency, 'INR') = 'INR')::int as priced,
              sum(cost_amount) filter (where coalesce(cost_currency, 'INR') = 'INR')::text as total,
              count(*) filter (where max_price_paise is not null)::int as capped,
              count(*) filter (where skip_reason = 'max_price_unavailable')::int as skipped,
              count(*) filter (where error_message = '131065')::int as not_offered
         from messages where campaign_id = $1`,
      [campaignId],
    );
    const x = a.rows[0]!;
    const totalInr = Math.round(Number(x.total ?? 0) * 100) / 100;
    return {
      ...campaign,
      brand,
      effective,
      notApplied,
      estimate: effective && !notApplied ? maxPriceEstimate({ sendable, buyers, caps: effective }) : null,
      templateCapPaise: row.max_price_bid ? capForBidAmount(row.max_price_bid) : null,
      actual: {
        delivered: x.delivered,
        priced: x.priced,
        totalInr,
        avgInr: x.priced ? Math.round((Number(x.total ?? 0) / x.priced) * 10_000) / 10_000 : null,
        capped: x.capped,
        skipped: x.skipped,
        notOffered: x.not_offered,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface RunTemplateCap {
  templateId: string;
  externalTemplateId: string;
  channelAccountId: string;
  /** null = back to the rate card. */
  bidAmount: number | null;
}

/**
 * Templates of a campaign run whose cap at Meta must change before sending: set to the highest
 * cap the run needs, or cleared when the campaign has max price off. Nothing for the test number,
 * non-marketing templates, or a number on the Cloud API fallback (Meta refuses capped templates
 * there).
 */
export async function runTemplateCapChanges(pool: Pool, workspaceId: string, runId: string): Promise<RunTemplateCap[]> {
  if (!isUuid(runId)) return [];
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ campaign_id: string }>(`select campaign_id from campaign_runs where id = $1`, [runId]);
    const campaignId = r.rows[0]?.campaign_id;
    if (!campaignId) return [];
    const campaign = await campaignCapsIn(db, campaignId);
    if (!campaign) return [];
    const caps = effectiveCaps(await maxPriceSettingsIn(db), campaign);
    const t = await db.query<{ id: string; external_template_id: string | null; category: string; max_price_bid: number | null; channel_account_id: string; provider: string; marketing_route: string | null; since: Date | null }>(
      `select t.id, t.external_template_id, t.category, t.max_price_bid, t.channel_account_id, a.provider, a.marketing_route,
              coalesce(a.connected_at, a.created_at) as since
         from templates t join channel_accounts a on a.id = t.channel_account_id
        where t.id in (select distinct m.template_id from messages m where m.campaign_run_id = $1 and m.status = 'queued' and m.template_id is not null)`,
      [runId],
    );
    const out: RunTemplateCap[] = [];
    for (const x of t.rows) {
      if (!x.external_template_id) continue;
      const route = effectiveMarketingRoute(x.marketing_route, x.since, new Date());
      if (!maxPriceApplies({ provider: x.provider, category: x.category, route, toPhone: true })) continue;
      const want = caps ? templateBidFor(caps, x.max_price_bid) : null;
      if (want === x.max_price_bid) continue;
      out.push({ templateId: x.id, externalTemplateId: x.external_template_id, channelAccountId: x.channel_account_id, bidAmount: want });
    }
    return out;
  });
}

/** After Meta accepted a template cap change (or it was cleared). */
export async function markTemplateBid(pool: Pool, workspaceId: string, templateId: string, bidAmount: number | null): Promise<void> {
  if (!isUuid(templateId)) return;
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(`update templates set max_price_bid = $2, max_price_set_at = now(), updated_at = now() where id = $1`, [templateId, bidAmount]);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, action, target_type, target_id, after)
       values ($1, 'system', 'template.max_price_synced', 'templates', $2, $3)`,
      [workspaceId, templateId, { bid_amount: bidAmount }],
    );
  });
}

export interface MaxPricePlan {
  /** Per message: the multiplier to send (undefined = template cap as is) and the cap used. */
  capped: Map<string, { multiplier: number | undefined; capPaise: number }>;
  /** Messages skipped because Meta does not offer max price in their country (brand chose skip). */
  skipped: string[];
}

/**
 * Inside the campaign sender's claim transaction: the cap for each message about to go out.
 * Only marketing templates with a cap at Meta (templates.max_price_bid), on a Meta number using
 * the Marketing Messages API. Likely buyers get the buyer cap. Records the cap on the message and
 * skips known-unsupported countries when the brand chose to skip.
 */
export async function maxPricePlanIn(
  db: Queryable,
  input: { workspaceId: string; campaignId: string; provider: string; messages: Array<{ id: string; to_address: string; template_id: string }> },
): Promise<MaxPricePlan> {
  const plan: MaxPricePlan = { capped: new Map(), skipped: [] };
  if (input.provider !== 'meta_cloud' || !input.messages.length) return plan;
  const campaign = await campaignCapsIn(db, input.campaignId);
  if (!campaign) return plan;
  const settings = await maxPriceSettingsIn(db);
  const caps = effectiveCaps(settings, campaign);
  if (!caps) return plan;
  const tids = [...new Set(input.messages.map((m) => m.template_id))];
  const t = await db.query<{ id: string; category: string; max_price_bid: number | null; marketing_route: string | null; since: Date | null }>(
    `select t.id, t.category, t.max_price_bid, a.marketing_route, coalesce(a.connected_at, a.created_at) as since
       from templates t join channel_accounts a on a.id = t.channel_account_id where t.id = any($1::uuid[])`,
    [tids],
  );
  const now = new Date();
  const bids = new Map<string, number>();
  for (const x of t.rows) {
    const route = effectiveMarketingRoute(x.marketing_route, x.since, now);
    if (x.max_price_bid && maxPriceApplies({ provider: input.provider, category: x.category, route, toPhone: true })) bids.set(x.id, x.max_price_bid);
  }
  if (!bids.size) return plan;
  const ids = input.messages.filter((m) => bids.has(m.template_id)).map((m) => m.id);
  const sig = await db.query<{ id: string; p_alive: string | null; expected_orders_90d: string | null; next_order_on: Date | null }>(
    `select m.id, c.p_alive::text, c.expected_orders_90d::text, c.next_order_on
       from messages m left join contacts c on c.id = m.contact_id where m.id = any($1::uuid[])`,
    [ids],
  );
  const signals = new Map(sig.rows.map((r) => [r.id, r]));
  const updates: Array<{ id: string; cap: number }> = [];
  for (const m of input.messages) {
    const bid = bids.get(m.template_id);
    if (!bid) continue;
    const s = signals.get(m.id);
    const buyer = caps.buyerCapPaise
      ? isLikelyBuyer({ pAlive: s?.p_alive != null ? Number(s.p_alive) : null, expectedOrders90d: s?.expected_orders_90d != null ? Number(s.expected_orders_90d) : null, nextOrderOn: s?.next_order_on ?? null }, now)
      : false;
    const d = maxPriceDecision({ caps, likelyBuyer: buyer, country: countryOfPhone(m.to_address), settings });
    if (d.kind === 'skip') plan.skipped.push(m.id);
    else if (d.kind === 'cap') {
      plan.capped.set(m.id, { multiplier: bidMultiplier(d.capPaise, bid) ?? undefined, capPaise: d.capPaise });
      updates.push({ id: m.id, cap: d.capPaise });
    }
    // 'uncapped' (a country Meta refused before, brand chose the normal rate): sent as is; if Meta
    // refuses it again (131065) the sender clears the template cap and retries once.
  }
  if (updates.length)
    await db.query(
      `update messages m set max_price_paise = x.cap from unnest($1::uuid[], $2::int[]) as x(id, cap) where m.id = x.id and m.status = 'sending'`,
      [updates.map((u) => u.id), updates.map((u) => u.cap)],
    );
  if (plan.skipped.length)
    await db.query(
      `with u as (update messages set status = 'skipped', skip_reason = 'max_price_unavailable', updated_at = now()
                   where id = any($1::uuid[]) and status = 'sending' returning id, created_at)
       insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
       select $2, now(), id, created_at, 'skipped', 'max_price_unavailable' from u`,
      [plan.skipped, input.workspaceId],
    );
  return plan;
}

/**
 * Meta answered 131065 for a message: remember the customer's country, and say what the brand
 * wants (retry at the normal rate after the template cap is cleared, or leave it failed).
 */
export async function maxPriceUnavailable(
  pool: Pool,
  workspaceId: string,
  messageId: string,
): Promise<{ action: MaxPriceUnavailableAction; templateId: string | null; externalTemplateId: string | null; country: string | null }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const m = await db.query<{ to_address: string | null; template_id: string | null; external_template_id: string | null }>(
      `select m.to_address, m.template_id, t.external_template_id from messages m left join templates t on t.id = m.template_id where m.id = $1 limit 1`,
      [isUuid(messageId) ? messageId : null],
    );
    const row = m.rows[0];
    const country = countryOfPhone(row?.to_address ?? null);
    if (country)
      await db.query(
        `insert into max_price_settings (workspace_id, unsupported_countries) values ($1, array[$2]::text[])
         on conflict (workspace_id) do update set unsupported_countries =
           case when $2 = any (max_price_settings.unsupported_countries) then max_price_settings.unsupported_countries
                else max_price_settings.unsupported_countries || $2::text end`,
        [workspaceId, country],
      );
    const s = await maxPriceSettingsIn(db);
    await db.query(`update messages set max_price_paise = null where id = $1`, [isUuid(messageId) ? messageId : null]);
    return { action: s.unavailableAction, templateId: row?.template_id ?? null, externalTemplateId: row?.external_template_id ?? null, country };
  });
}

/** What Meta says a delivered/read max-price message cost (pricing.cost, in rupees). */
export async function recordMessageCostIn(db: Queryable, providerMessageId: string, cost: { amount: number; currency: string }): Promise<void> {
  await db.query(
    `update messages set cost_amount = $2, cost_currency = $3 where provider_message_id = $1
        and (cost_amount is distinct from $2 or cost_currency is distinct from $3)`,
    [providerMessageId, cost.amount, cost.currency],
  );
}
