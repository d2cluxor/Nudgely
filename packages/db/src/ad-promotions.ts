import { createHash } from 'node:crypto';
import {
  AD_ATTRIBUTION_DAYS,
  AD_AUDIENCE_REMOVAL_GIVE_UP_DAYS,
  AD_AUDIENCE_REMOVE_BATCH,
  AD_LIMITS,
  AD_VIDEO_LIMITS,
  adVideoProblem,
  audienceRemovalRetryMinutes,
  DEFAULT_ADS_DAILY_CAP_INR,
  adCopyFromTemplate,
  assertCan,
  canLaunchAdSpend,
  maxPromotionSpend,
  metaAdSetBody,
  metaCampaignBody,
  metaCreativeBody,
  metaTargeting,
  normalizePhoneForMeta,
  parseTargeting,
  promotionProblems,
  type AdInsightDay,
  type AdPlacement,
  type AdPromotionStatus,
  type MetaLaunchInput,
  type PromotionInput,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type AdsContext, type AdsProvider, type GeoOption, type MetaAdAccount, type MetaPage } from '@nudgely/core/ports';
import { approvedTemplate } from './campaigns';
import type { CredentialVault } from './credentials';
import { accountHeldOutSql } from './holdouts';
import { LIVE_CONTACT } from './segments';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Promote a winning message (Phase H1). A finished campaign, or its A/B winner, becomes a paid
 * Meta ad (Click-to-WhatsApp on Facebook/Instagram, or WhatsApp Status with Instagram Stories).
 *
 *   draft -> pending_approval -> launching -> live | paused -> completed
 *                     \-> (rejected) draft          \-> failed (retry by approving again)
 *
 * Money is never spent without an owner or admin approving in Nudgely and typing the most the
 * promotion can spend. The brand's daily cap covers all running promotions together. Ads are
 * built paused and switched on only as the last step, and only when "start right away" was chosen.
 * A launch that fails half-way keeps the Meta ids it made, so a retry carries on from there.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class AdPromotionError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid' | 'forbidden' | 'locked' | 'not_connected' | 'meta',
    message: string,
  ) {
    super(message);
    this.name = 'AdPromotionError';
  }
}

export type AdAccountProvider = 'meta' | 'sandbox';
/** Picks the adapter for an ad account's provider (adsProviderFor in @nudgely/adapters). */
export type AdsResolver = (provider: AdAccountProvider) => AdsProvider;

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const META_ID = /^\d{5,30}$/;
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function audit(db: Queryable, actor: Actor | null, workspaceId: string, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, $2, $3, (select email::text from users where id = $3), $4, $5, $6, $7)`,
    [workspaceId, actor ? 'user' : 'system', actor?.userId ?? null, action, targetType, id, after],
  );
}

/** Plain words for a Meta error. */
export function adsMetaMessage(err: unknown, what: string): string {
  if (err instanceof AdPromotionError) return err.message;
  if (err instanceof ProviderError) {
    if (err.providerCode === 'meta_app_not_configured') return 'Meta ads are not set up on this server yet (Meta app id and secret).';
    if (err.kind === 'auth_expired' || err.providerCode?.startsWith('190'))
      return 'Meta did not accept the connection. Reconnect the ad account in Settings → Ads.';
    if (err.providerCode?.startsWith('200') || err.providerCode?.startsWith('10/') || err.providerCode === '10')
      return 'Meta refused: the connection is missing an ads permission (ads_management) or access to this ad account or Page.';
    if (err.kind === 'rate_limited') return 'Meta is limiting requests right now. Try again in a few minutes.';
    if (err.kind === 'provider_unavailable') return 'Could not reach Meta. Try again in a minute.';
    return `Meta could not ${what} (error ${err.providerCode ?? err.kind}).`;
  }
  return `Something went wrong while we tried to ${what}.`;
}

// ---------------------------------------------------------------------------
// Ad account
// ---------------------------------------------------------------------------
export interface AdAccountView {
  id: string;
  provider: AdAccountProvider;
  status: 'pending' | 'connected' | 'error';
  credentialShared: boolean;
  adAccountId: string | null;
  adAccountName: string | null;
  currency: string | null;
  pageId: string | null;
  pageName: string | null;
  lastError: string | null;
  connectedAt: Date | null;
  connectedBy: string | null;
}

interface AccountRow {
  id: string;
  provider: AdAccountProvider;
  status: 'pending' | 'connected' | 'error';
  credential_id: string | null;
  credential_shared: boolean;
  meta_ad_account_id: string | null;
  ad_account_name: string | null;
  currency: string | null;
  page_id: string | null;
  page_name: string | null;
  last_error: string | null;
  connected_at: Date | null;
  connected_by_email: string | null;
}

const ACCOUNT_SQL = `select a.id, a.provider, a.status, a.credential_id, a.credential_shared, a.meta_ad_account_id, a.ad_account_name, a.currency,
       a.page_id, a.page_name, a.last_error, a.connected_at, u.email::text as connected_by_email
  from ad_accounts a left join users u on u.id = a.connected_by where a.status <> 'disconnected' limit 1`;

const toView = (r: AccountRow): AdAccountView => ({
  id: r.id,
  provider: r.provider,
  status: r.status,
  credentialShared: r.credential_shared,
  adAccountId: r.meta_ad_account_id,
  adAccountName: r.ad_account_name,
  currency: r.currency,
  pageId: r.page_id,
  pageName: r.page_name,
  lastError: r.last_error,
  connectedAt: r.connected_at,
  connectedBy: r.connected_by_email,
});

async function capIn(db: Queryable): Promise<number> {
  const r = await db.query<{ cap: number }>(`select ads_daily_cap_inr as cap from workspace_settings limit 1`);
  return r.rows[0]?.cap ?? DEFAULT_ADS_DAILY_CAP_INR;
}

async function runningDailyIn(db: Queryable, exceptId: string | null): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select coalesce(sum(daily_budget_inr), 0)::int as n from ad_promotions
      where status in ('launching', 'live') and end_at > now() and ($1::uuid is null or id <> $1)`,
    [exceptId],
  );
  return r.rows[0]?.n ?? 0;
}

export interface AdsSetup {
  account: AdAccountView | null;
  capInr: number;
  runningDailyInr: number;
}

export async function getAdsSetup(pool: Pool, actor: Actor): Promise<AdsSetup> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const a = await db.query<AccountRow>(ACCOUNT_SQL);
    return { account: a.rows[0] ? toView(a.rows[0]) : null, capInr: await capIn(db), runningDailyInr: await runningDailyIn(db, null) };
  });
}

/** Owner/admin: the brand's cap on the daily budget of all running ads. */
export async function saveAdsCap(pool: Pool, actor: Actor, capInr: number): Promise<number> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!Number.isInteger(capInr) || capInr < AD_LIMITS.minDailyInr || capInr > AD_LIMITS.maxCapInr)
    throw new AdPromotionError('invalid', 'The daily cap must be a whole number of rupees from ₹100 to ₹5,00,000.');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `insert into workspace_settings (workspace_id, ads_daily_cap_inr, updated_by) values ($1, $2, $3)
       on conflict (workspace_id) do update set ads_daily_cap_inr = excluded.ads_daily_cap_inr, updated_by = excluded.updated_by
        where workspace_settings.ads_daily_cap_inr is distinct from excluded.ads_daily_cap_inr`,
      [actor.workspaceId, capInr, actor.userId],
    );
    return capIn(db);
  });
}

export type AdsTokenSource = { kind: 'code'; code: string } | { kind: 'whatsapp'; channelAccountId: string } | { kind: 'sandbox' };

/**
 * Step 1 of connecting: get a token that can manage ads and keep it (status 'pending'). From
 * Facebook Login for Business (a code), from the WhatsApp number's Embedded Signup token (when its
 * Meta login also granted the ads permissions), or a sandbox account.
 */
export async function connectAdsToken(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver, source: AdsTokenSource): Promise<AdAccountView> {
  assertCan(actor.role, 'channels.manage');
  const provider: AdAccountProvider = source.kind === 'sandbox' ? 'sandbox' : 'meta';
  const ads = resolve(provider);
  let token: string | null = null;
  let sharedCredential: string | null = null;
  if (source.kind === 'code') {
    const code = source.code.trim();
    if (!code || code.length > 2000 || /\s/.test(code)) throw new AdPromotionError('invalid', 'Meta did not send a sign-in code. Click Connect again.');
    try {
      token = await ads.exchangeCode(code);
    } catch (err) {
      throw new AdPromotionError('meta', adsMetaMessage(err, 'confirm the Facebook sign-in'));
    }
  } else if (source.kind === 'whatsapp') {
    if (!isUuid(source.channelAccountId)) throw new AdPromotionError('not_found', 'WhatsApp number not found.');
    const r = await withWorkspace(pool, userCtx(actor), async (db) => {
      const c = await db.query<{ credential_id: string | null }>(
        `select credential_id from channel_accounts where id = $1 and provider = 'meta_cloud' and status <> 'disconnected'`,
        [source.channelAccountId],
      );
      const id = c.rows[0]?.credential_id;
      if (!id) return null;
      return { id, token: await vault.use(db, actor.workspaceId, id, async (s) => s.toString('utf8')).catch(() => null) };
    });
    if (!r?.token) throw new AdPromotionError('not_found', 'That WhatsApp number has no Meta connection to use.');
    token = r.token;
    sharedCredential = r.id;
  } else token = 'sandbox';

  let accounts: MetaAdAccount[];
  try {
    accounts = await ads.listAdAccounts(token);
  } catch (err) {
    throw new AdPromotionError(
      'meta',
      source.kind === 'whatsapp'
        ? 'Your WhatsApp connection cannot manage ads (it was not given the ads_management permission). Use Connect with Facebook instead.'
        : adsMetaMessage(err, 'list your ad accounts'),
    );
  }
  if (!accounts.length) throw new AdPromotionError('meta', 'This Facebook login has no ad accounts. Create one in Meta Business Suite, or log in with a person who can advertise for the brand.');

  return withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await db.query<AccountRow>(ACCOUNT_SQL + ' for update of a');
    const old = cur.rows[0];
    if (old?.status === 'connected') throw new AdPromotionError('locked', 'An ad account is already connected. Disconnect it first.');
    if (old) {
      if (old.credential_id && !old.credential_shared) await vault.revoke(db, old.credential_id);
      await db.query(`update ad_accounts set status = 'disconnected', disconnected_at = now() where id = $1`, [old.id]);
    }
    const credentialId = sharedCredential ?? (await vault.store(db, actor.workspaceId, { provider: provider === 'sandbox' ? 'sandbox_ads' : 'meta_ads', purpose: 'ads_token', secret: token! })).id;
    const ins = await db.query<{ id: string }>(
      `insert into ad_accounts (workspace_id, provider, status, credential_id, credential_shared, connected_by)
       values ($1, $2, 'pending', $3, $4, $5) returning id`,
      [actor.workspaceId, provider, credentialId, sharedCredential !== null, actor.userId],
    );
    await audit(db, actor, actor.workspaceId, 'ads.token_saved', 'ad_accounts', ins.rows[0]!.id, { provider, source: source.kind });
    return toView((await db.query<AccountRow>(ACCOUNT_SQL)).rows[0]!);
  });
}

async function accountToken(db: Queryable, vault: CredentialVault, workspaceId: string, credentialId: string | null): Promise<string> {
  if (!credentialId) throw new AdPromotionError('not_connected', 'The ad account connection was removed. Reconnect it in Settings → Ads.');
  try {
    return await vault.use(db, workspaceId, credentialId, async (s) => s.toString('utf8'));
  } catch {
    throw new AdPromotionError('not_connected', 'The ad account connection was removed. Reconnect it in Settings → Ads.');
  }
}

/** Step 2 of connecting: the ad accounts and Pages the saved token can use. */
export async function adAccountChoices(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver): Promise<{ adAccounts: MetaAdAccount[]; pages: MetaPage[] } | null> {
  assertCan(actor.role, 'channels.manage');
  const got = await withWorkspace(pool, userCtx(actor), async (db) => {
    const a = (await db.query<AccountRow>(ACCOUNT_SQL)).rows[0];
    if (!a || a.status !== 'pending') return null;
    return { provider: a.provider, token: await accountToken(db, vault, actor.workspaceId, a.credential_id) };
  });
  if (!got) return null;
  const ads = resolve(got.provider);
  try {
    const [adAccounts, pages] = await Promise.all([ads.listAdAccounts(got.token), ads.listPages(got.token)]);
    return { adAccounts, pages };
  } catch (err) {
    throw new AdPromotionError('meta', adsMetaMessage(err, 'list your ad accounts and Pages'));
  }
}

/** Step 3: pick the ad account and the Facebook Page (linked to the WhatsApp number) that runs the ads. */
export async function chooseAdAccount(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  resolve: AdsResolver,
  input: { adAccountId: string; pageId: string },
): Promise<AdAccountView> {
  assertCan(actor.role, 'channels.manage');
  if (!META_ID.test(input.adAccountId) || !META_ID.test(input.pageId)) throw new AdPromotionError('invalid', 'Choose an ad account and a Page.');
  const choices = await adAccountChoices(pool, vault, actor, resolve);
  if (!choices) throw new AdPromotionError('not_connected', 'Connect with Facebook first.');
  const acc = choices.adAccounts.find((a) => a.id === input.adAccountId);
  const page = choices.pages.find((p) => p.id === input.pageId);
  if (!acc || !page) throw new AdPromotionError('invalid', 'That ad account or Page is not available to this login.');
  if (!acc.active) throw new AdPromotionError('invalid', 'That ad account is not active on Meta (check its billing in Ads Manager).');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `update ad_accounts set status = 'connected', meta_ad_account_id = $1, ad_account_name = $2, currency = $3, page_id = $4, page_name = $5,
              last_error = null, connected_by = $6, connected_at = now()
        where status = 'pending' returning id`,
      [acc.id, acc.name, acc.currency || null, page.id, page.name, actor.userId],
    );
    if (!r.rows[0]) throw new AdPromotionError('not_connected', 'Connect with Facebook first.');
    await audit(db, actor, actor.workspaceId, 'ads.account_connected', 'ad_accounts', r.rows[0].id, {
      ad_account_id: acc.id,
      ad_account_name: acc.name,
      currency: acc.currency,
      page_id: page.id,
    });
    return toView((await db.query<AccountRow>(ACCOUNT_SQL)).rows[0]!);
  });
}

/** Removes the connection. Refused while an ad runs: pause it first, so nothing spends unseen. */
export async function disconnectAdAccount(pool: Pool, vault: CredentialVault, actor: Actor): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const a = (await db.query<AccountRow>(ACCOUNT_SQL + ' for update of a')).rows[0];
    if (!a) return;
    const live = await db.query(`select 1 from ad_promotions where ad_account_id = $1 and status in ('launching', 'live') and end_at > now() limit 1`, [a.id]);
    if (live.rowCount) throw new AdPromotionError('locked', 'An ad is still running. Pause or end it first, so nothing spends without Nudgely seeing it.');
    if (a.credential_id && !a.credential_shared) await vault.revoke(db, a.credential_id);
    await db.query(`update ad_accounts set status = 'disconnected', disconnected_at = now(), credential_id = case when credential_shared then null else credential_id end where id = $1`, [a.id]);
    await audit(db, actor, actor.workspaceId, 'ads.account_disconnected', 'ad_accounts', a.id, { ad_account_id: a.meta_ad_account_id });
  });
}

// ---------------------------------------------------------------------------
// Winners to promote
// ---------------------------------------------------------------------------
export interface SourceStats {
  sent: number;
  read: number;
  clicked: number;
  orders: number;
  revenue: number;
  /** True when orders and revenue are the whole campaign's (no per-version split). */
  ordersWholeCampaign: boolean;
}

export interface PromotableCampaign {
  id: string;
  name: string;
  status: string;
  variant: 'a' | 'b' | null;
  templateName: string | null;
  finishedAt: Date | null;
  stats: SourceStats;
}

async function statsFor(db: Queryable, campaignId: string, templateId: string | null): Promise<SourceStats> {
  const r = await db.query<{ sent: number; read: number; clicked: number; orders: number; revenue: string | null }>(
    `select count(*) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
            count(*) filter (where m.read_at is not null)::int as read,
            count(*) filter (where m.first_clicked_at is not null)::int as clicked,
            (select count(*) from conversions v left join attribution_touches t on t.id = v.attributed_touch_id
               left join messages tm on tm.id = t.message_id
              where v.campaign_id = $1 and ($2::uuid is null or tm.template_id = $2))::int as orders,
            (select sum(v.revenue) from conversions v left join attribution_touches t on t.id = v.attributed_touch_id
               left join messages tm on tm.id = t.message_id
              where v.campaign_id = $1 and ($2::uuid is null or tm.template_id = $2)) as revenue
       from messages m where m.campaign_id = $1 and ($2::uuid is null or m.template_id = $2)`,
    [campaignId, templateId],
  );
  const x = r.rows[0]!;
  return { sent: x.sent, read: x.read, clicked: x.clicked, orders: x.orders, revenue: Number(x.revenue ?? 0), ordersWholeCampaign: templateId === null };
}

/** WhatsApp campaigns that have sent, best first (revenue, then read rate), with the A/B winner. */
export async function promotableCampaigns(pool: Pool, actor: Actor, limit = 30): Promise<PromotableCampaign[]> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; status: string; ab_winner: 'a' | 'b' | null; template_id: string | null; variant_template_id: string | null;
      a_name: string | null; b_name: string | null; finished_at: Date | null;
    }>(
      `select c.id, c.name, c.status::text as status, c.ab_winner, c.template_id, c.variant_template_id, ta.name as a_name, tb.name as b_name,
              (select max(r.finished_at) from campaign_runs r where r.campaign_id = c.id) as finished_at
         from campaigns c left join templates ta on ta.id = c.template_id left join templates tb on tb.id = c.variant_template_id
        where c.channel = 'whatsapp' and c.status in ('running', 'paused', 'completed') and c.template_id is not null
          and exists (select 1 from campaign_runs r where r.campaign_id = c.id)
        order by c.updated_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    const out: PromotableCampaign[] = [];
    for (const c of r.rows) {
      const variant = c.ab_winner;
      const tpl = variant === 'b' ? c.variant_template_id : variant === 'a' ? c.template_id : null;
      out.push({
        id: c.id,
        name: c.name,
        status: c.status,
        variant,
        templateName: variant === 'b' ? c.b_name : c.a_name,
        finishedAt: c.finished_at,
        stats: await statsFor(db, c.id, tpl),
      });
    }
    return out.sort((a, b) => b.stats.revenue - a.stats.revenue || rate(b.stats) - rate(a.stats));
  });
}
const rate = (s: SourceStats) => (s.sent ? s.read / s.sent : 0);

export interface PromotionSource {
  campaignId: string;
  campaignName: string;
  variant: 'a' | 'b' | null;
  templateName: string | null;
  primaryText: string;
  headline: string | null;
  mediaFileId: string | null;
  channelAccountId: string | null;
  stats: SourceStats;
}

/** The copy, image and numbers of a campaign (its winner when it was an A/B test). */
export async function promotionSource(pool: Pool, actor: Actor, campaignId: string): Promise<PromotionSource | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const c = (
      await db.query<{ id: string; name: string; ab_winner: 'a' | 'b' | null; template_id: string | null; variant_template_id: string | null }>(
        `select id, name, ab_winner, template_id, variant_template_id from campaigns where id = $1 and channel = 'whatsapp'`,
        [campaignId],
      )
    ).rows[0];
    if (!c?.template_id) return null;
    const variant = c.ab_winner;
    const templateId = variant === 'b' && c.variant_template_id ? c.variant_template_id : c.template_id;
    const t = await approvedTemplate(db, templateId);
    const draft = t?.approved?.draft;
    const header = draft?.header;
    return {
      campaignId: c.id,
      campaignName: c.name,
      variant,
      templateName: t?.name ?? null,
      primaryText: draft ? adCopyFromTemplate(draft.body, draft.variables) : '',
      headline: header?.type === 'text' ? header.text.replace(/\{\{\s*\d+\s*\}\}/g, '').trim().slice(0, AD_LIMITS.headlineMax) || null : null,
      mediaFileId: header?.type === 'image' && header.mediaFileId ? header.mediaFileId : null,
      channelAccountId: t?.approved?.channelAccountId ?? null,
      stats: await statsFor(db, c.id, variant ? templateId : null),
    };
  });
}

/** MP4 videos the brand has uploaded (for a video ad). */
export async function adVideoChoices(pool: Pool, actor: Actor): Promise<Array<{ id: string; filename: string | null; sizeBytes: number | null; createdAt: Date }>> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) =>
    (
      await db.query<{ id: string; filename: string | null; size_bytes: number | null; created_at: Date }>(
        `select id, filename, size_bytes, created_at from media_files
          where direction = 'out' and kind = 'video' and status = 'stored' and coalesce(mime, 'video/mp4') = 'video/mp4'
          order by created_at desc limit 50`,
      )
    ).rows.map((r) => ({ id: r.id, filename: r.filename, sizeBytes: r.size_bytes, createdAt: r.created_at })),
  );
}

/** Images the brand has uploaded (for the ad picture). */
export async function adImageChoices(pool: Pool, actor: Actor): Promise<Array<{ id: string; filename: string | null; createdAt: Date }>> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) =>
    (
      await db.query<{ id: string; filename: string | null; created_at: Date }>(
        `select id, filename, created_at from media_files where direction = 'out' and kind = 'image' and status = 'stored' order by created_at desc limit 50`,
      )
    ).rows.map((r) => ({ id: r.id, filename: r.filename, createdAt: r.created_at })),
  );
}

// ---------------------------------------------------------------------------
// Custom audience (DPDP: consented contacts only, hashed here)
// ---------------------------------------------------------------------------
const AUDIENCE_WHERE = `${LIVE_CONTACT} and c.phone_e164 is not null
  and exists (select 1 from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing' and k.status = 'granted')
  and not exists (select 1 from contact_identities i
                    join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp' and (s.expires_at is null or s.expires_at > now())
                   where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164)
  and not ${accountHeldOutSql('c.id')}`;

/** Contacts a custom audience would use: WhatsApp marketing consent, not suppressed, not held out. */
export async function consentedAudienceCount(pool: Pool, actor: Actor): Promise<number> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => (await db.query<{ n: number }>(`select count(*)::int as n from contacts c where ${AUDIENCE_WHERE}`)).rows[0]!.n);
}

/** SHA-256 of each consented phone, normalised as Meta asks. Never the numbers themselves. */
export async function consentedPhoneHashes(db: Queryable, max = 500_000): Promise<string[]> {
  const r = await db.query<{ phone: string }>(`select c.phone_e164 as phone from contacts c where ${AUDIENCE_WHERE} limit $1`, [max]);
  const out = new Set<string>();
  for (const x of r.rows) {
    const n = normalizePhoneForMeta(x.phone);
    if (n) out.add(sha256(n));
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Promotions: create, edit, ask for approval, reject
// ---------------------------------------------------------------------------
export interface PromotionDraft extends PromotionInput {
  sourceCampaignId: string | null;
}

interface PromotionRow {
  id: string;
  ad_account_id: string;
  source_campaign_id: string | null;
  source_variant: 'a' | 'b' | null;
  source_stats: Partial<SourceStats>;
  placement: AdPlacement;
  name: string;
  primary_text: string;
  headline: string | null;
  welcome_text: string;
  media_file_id: string | null;
  video_file_id: string | null;
  meta_video_id: string | null;
  channel_account_id: string;
  daily_budget_inr: number;
  start_at: Date;
  end_at: Date;
  targeting: unknown;
  use_custom_audience: boolean;
  launch_as: 'PAUSED' | 'ACTIVE';
  status: AdPromotionStatus;
  meta_status: string | null;
  meta_feedback: string | null;
  estimate_lower: string | null;
  estimate_upper: string | null;
  estimated_at: Date | null;
  requested_by: string | null;
  requested_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  approved_max_inr: number | null;
  rejected_note: string | null;
  meta_campaign_id: string | null;
  meta_adset_id: string | null;
  meta_image_hash: string | null;
  meta_creative_id: string | null;
  meta_ad_id: string | null;
  meta_audience_id: string | null;
  audience_uploaded: number | null;
  audience_deleted_at: Date | null;
  last_error: string | null;
  launched_at: Date | null;
  last_synced_at: Date | null;
  created_at: Date;
  requested_by_name?: string | null;
  approved_by_name?: string | null;
  campaign_name?: string | null;
}

export interface AdPromotion {
  id: string;
  adAccountId: string;
  sourceCampaignId: string | null;
  sourceCampaignName: string | null;
  sourceVariant: 'a' | 'b' | null;
  sourceStats: Partial<SourceStats>;
  input: PromotionInput;
  status: AdPromotionStatus;
  metaStatus: string | null;
  metaFeedback: string | null;
  estimate: { lower: number; upper: number; at: Date } | null;
  requestedBy: string | null;
  requestedByName: string | null;
  requestedAt: Date | null;
  approvedByName: string | null;
  approvedAt: Date | null;
  approvedMaxInr: number | null;
  rejectedNote: string | null;
  meta: { campaignId: string | null; adSetId: string | null; creativeId: string | null; adId: string | null; audienceId: string | null; videoId: string | null };
  audienceUploaded: number | null;
  audienceDeletedAt: Date | null;
  lastError: string | null;
  launchedAt: Date | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  maxSpendInr: number;
}

const toInput = (r: PromotionRow): PromotionInput => ({
  name: r.name,
  placement: r.placement,
  primaryText: r.primary_text,
  headline: r.headline,
  welcomeText: r.welcome_text,
  mediaFileId: r.media_file_id,
  channelAccountId: r.channel_account_id,
  dailyBudgetInr: r.daily_budget_inr,
  startAt: r.start_at,
  endAt: r.end_at,
  targeting: parseTargeting(r.targeting),
  useCustomAudience: r.use_custom_audience,
  launchAs: r.launch_as,
  videoFileId: r.video_file_id ?? null,
});

const toPromotion = (r: PromotionRow): AdPromotion => ({
  id: r.id,
  adAccountId: r.ad_account_id,
  sourceCampaignId: r.source_campaign_id,
  sourceCampaignName: r.campaign_name ?? null,
  sourceVariant: r.source_variant,
  sourceStats: r.source_stats ?? {},
  input: toInput(r),
  status: r.status,
  metaStatus: r.meta_status,
  metaFeedback: r.meta_feedback,
  estimate: r.estimate_lower !== null && r.estimate_upper !== null && r.estimated_at ? { lower: Number(r.estimate_lower), upper: Number(r.estimate_upper), at: r.estimated_at } : null,
  requestedBy: r.requested_by,
  requestedByName: r.requested_by_name ?? null,
  requestedAt: r.requested_at,
  approvedByName: r.approved_by_name ?? null,
  approvedAt: r.approved_at,
  approvedMaxInr: r.approved_max_inr,
  rejectedNote: r.rejected_note,
  meta: { campaignId: r.meta_campaign_id, adSetId: r.meta_adset_id, creativeId: r.meta_creative_id, adId: r.meta_ad_id, audienceId: r.meta_audience_id, videoId: r.meta_video_id ?? null },
  audienceUploaded: r.audience_uploaded,
  audienceDeletedAt: r.audience_deleted_at,
  lastError: r.last_error,
  launchedAt: r.launched_at,
  lastSyncedAt: r.last_synced_at,
  createdAt: r.created_at,
  maxSpendInr: maxPromotionSpend(r.daily_budget_inr, r.start_at, r.end_at),
});

const PROMO_SQL = `select p.*, ru.name as requested_by_name, au.name as approved_by_name, c.name as campaign_name
  from ad_promotions p left join users ru on ru.id = p.requested_by left join users au on au.id = p.approved_by
  left join campaigns c on c.id = p.source_campaign_id`;

async function promotionIn(db: Queryable, id: string, lock = false): Promise<PromotionRow> {
  const r = await db.query<PromotionRow>(lock ? `select * from ad_promotions where id = $1 for update` : `${PROMO_SQL} where p.id = $1`, [id]);
  if (!r.rows[0]) throw new AdPromotionError('not_found', 'Promotion not found.');
  return r.rows[0];
}

/** Checks that need the database: the number, the image, and the ad account. */
async function dbProblems(db: Queryable, p: PromotionInput, provider: AdAccountProvider): Promise<string[]> {
  const out: string[] = [];
  if (isUuid(p.channelAccountId)) {
    const ch = await db.query<{ provider: string; phone_e164: string | null }>(
      `select provider, phone_e164 from channel_accounts where id = $1 and channel = 'whatsapp' and status <> 'disconnected'`,
      [p.channelAccountId],
    );
    const c = ch.rows[0];
    if (!c || !c.phone_e164) out.push('Choose a connected WhatsApp number.');
    else if (provider === 'meta' && c.provider !== 'meta_cloud') out.push('Ads can only open chats with a WhatsApp number connected through Meta (not a test number).');
  } else out.push('Choose the WhatsApp number that chats should open.');
  if (p.mediaFileId) {
    if (!isUuid(p.mediaFileId)) out.push('Choose an image for the ad.');
    else {
      const m = await db.query(`select 1 from media_files where id = $1 and kind = 'image' and status = 'stored'`, [p.mediaFileId]);
      if (!m.rowCount) out.push('The chosen image is not available. Choose another.');
    }
  }
  if (p.videoFileId) {
    if (!isUuid(p.videoFileId)) out.push('Choose a video for the ad.');
    else {
      const v = await db.query<{ bytes: Buffer | null }>(`select bytes from media_files where id = $1 and kind = 'video' and status = 'stored'`, [p.videoFileId]);
      const bytes = v.rows[0]?.bytes;
      if (!bytes) out.push('The chosen video is not available. Choose another.');
      else {
        const problem = adVideoProblem(bytes, p.placement);
        if (problem) out.push(problem);
      }
    }
  }
  return out;
}

async function connectedAccount(db: Queryable): Promise<AccountRow> {
  const a = (await db.query<AccountRow>(ACCOUNT_SQL)).rows[0];
  if (!a || a.status !== 'connected') throw new AdPromotionError('not_connected', 'Connect your Meta ad account first (Settings → Ads).');
  return a;
}

function normaliseInput(p: PromotionInput): PromotionInput {
  return {
    ...p,
    name: p.name.trim(),
    primaryText: p.primaryText.replace(/\r\n/g, '\n').trim(),
    headline: p.headline?.trim() || null,
    welcomeText: p.welcomeText.trim(),
    targeting: parseTargeting(p.targeting),
    videoFileId: p.videoFileId || null,
  };
}

/** Marketers and up: a new draft from a campaign (or from scratch). */
export async function createPromotion(pool: Pool, actor: Actor, input: PromotionDraft): Promise<string> {
  assertCan(actor.role, 'campaigns.send');
  const p = normaliseInput(input);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const acc = await connectedAccount(db);
    const problems = [...promotionProblems(p, { now: new Date(), capInr: await capIn(db) }), ...(await dbProblems(db, p, acc.provider))];
    if (problems.length) throw new AdPromotionError('invalid', problems.join(' '));
    let variant: 'a' | 'b' | null = null;
    let stats: Partial<SourceStats> = {};
    if (input.sourceCampaignId) {
      if (!isUuid(input.sourceCampaignId)) throw new AdPromotionError('not_found', 'Campaign not found.');
      const c = (await db.query<{ ab_winner: 'a' | 'b' | null; template_id: string | null; variant_template_id: string | null }>(
        `select ab_winner, template_id, variant_template_id from campaigns where id = $1`,
        [input.sourceCampaignId],
      )).rows[0];
      if (!c) throw new AdPromotionError('not_found', 'Campaign not found.');
      variant = c.ab_winner;
      stats = await statsFor(db, input.sourceCampaignId, variant === 'b' ? c.variant_template_id : variant === 'a' ? c.template_id : null);
    }
    const r = await db.query<{ id: string }>(
      `insert into ad_promotions (workspace_id, ad_account_id, source_campaign_id, source_variant, source_stats, placement, name, primary_text, headline,
                                  welcome_text, media_file_id, channel_account_id, daily_budget_inr, start_at, end_at, targeting, use_custom_audience,
                                  launch_as, created_by, video_file_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) returning id`,
      [actor.workspaceId, acc.id, input.sourceCampaignId, variant, stats, p.placement, p.name, p.primaryText, p.headline, p.welcomeText, p.mediaFileId,
       p.channelAccountId, p.dailyBudgetInr, p.startAt, p.endAt, JSON.stringify(p.targeting), p.useCustomAudience, p.launchAs, actor.userId, p.videoFileId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, actor.workspaceId, 'ad_promotion.created', 'ad_promotions', id, {
      name: p.name, placement: p.placement, source_campaign_id: input.sourceCampaignId, daily_budget_inr: p.dailyBudgetInr, video: !!p.videoFileId,
    });
    return id;
  });
}

/** Edit a draft, or one waiting for approval (it goes back to draft and must be asked for again). */
export async function updatePromotion(pool: Pool, actor: Actor, id: string, input: PromotionInput): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  const p = normaliseInput(input);
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    if (cur.status !== 'draft' && cur.status !== 'pending_approval' && cur.status !== 'failed')
      throw new AdPromotionError('locked', 'This promotion is already on Meta. Pause it there or here; its copy and budget cannot change.');
    if (cur.status === 'failed' && cur.meta_campaign_id) throw new AdPromotionError('locked', 'Part of this promotion is already on Meta. Approve it again to finish, or cancel it.');
    const acc = await connectedAccount(db);
    const problems = [...promotionProblems(p, { now: new Date(), capInr: await capIn(db) }), ...(await dbProblems(db, p, acc.provider))];
    if (problems.length) throw new AdPromotionError('invalid', problems.join(' '));
    await db.query(
      `update ad_promotions set placement = $2, name = $3, primary_text = $4, headline = $5, welcome_text = $6, media_file_id = $7, channel_account_id = $8,
              daily_budget_inr = $9, start_at = $10, end_at = $11, targeting = $12, use_custom_audience = $13, launch_as = $14,
              status = 'draft', requested_by = null, requested_at = null, estimate_lower = null, estimate_upper = null, estimated_at = null,
              meta_image_hash = null, last_error = null, video_file_id = $15, meta_video_id = null
        where id = $1`,
      [id, p.placement, p.name, p.primaryText, p.headline, p.welcomeText, p.mediaFileId, p.channelAccountId, p.dailyBudgetInr, p.startAt, p.endAt,
       JSON.stringify(p.targeting), p.useCustomAudience, p.launchAs, p.videoFileId],
    );
    await audit(db, actor, actor.workspaceId, cur.status === 'pending_approval' ? 'ad_promotion.approval_withdrawn' : 'ad_promotion.updated', 'ad_promotions', id, {
      name: p.name, daily_budget_inr: p.dailyBudgetInr, reason: 'edited',
    });
  });
}

/** Ask an owner or admin to approve the spend. Owners and admins approve on the next screen. */
export async function submitPromotion(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    if (cur.status !== 'draft') throw new AdPromotionError('locked', cur.status === 'pending_approval' ? 'This promotion is already waiting for approval.' : 'Only drafts can be sent for approval.');
    const acc = await connectedAccount(db);
    const p = toInput(cur);
    const problems = [
      ...promotionProblems(p, { now: new Date(), capInr: await capIn(db), otherDailyInr: await runningDailyIn(db, id) }),
      ...(await dbProblems(db, p, acc.provider)),
    ];
    if (problems.length) throw new AdPromotionError('invalid', problems.join(' '));
    await db.query(`update ad_promotions set status = 'pending_approval', requested_by = $2, requested_at = now(), rejected_note = null where id = $1`, [id, actor.userId]);
    const max = maxPromotionSpend(p.dailyBudgetInr, p.startAt, p.endAt);
    await audit(db, actor, actor.workspaceId, 'ad_promotion.approval_requested', 'ad_promotions', id, { name: p.name, max_spend_inr: max });
    const by = (await db.query<{ e: string | null }>(`select coalesce(name, email::text) as e from users where id = $1`, [actor.userId])).rows[0]?.e ?? null;
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select workspace_id, user_id, 'ad_promotion_approval_requested', $2 from workspace_members
        where workspace_id = $1 and role in ('owner', 'admin') and user_id is distinct from $3::uuid`,
      [actor.workspaceId, { promotion_id: id, name: p.name, by, max_spend_inr: max }, actor.userId],
    );
  });
}

/** Owner/admin sends it back to draft with a note. */
export async function rejectPromotion(pool: Pool, actor: Actor, id: string, note: string): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (!canLaunchAdSpend(actor.role)) throw new AdPromotionError('forbidden', 'Only an owner or admin can approve or reject ad spend.');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  const text = note.trim().slice(0, 500);
  if (!text) throw new AdPromotionError('invalid', 'Say what should change.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    if (cur.status !== 'pending_approval') throw new AdPromotionError('locked', 'This promotion is not waiting for approval.');
    await db.query(`update ad_promotions set status = 'draft', rejected_note = $2, requested_at = null where id = $1`, [id, text]);
    await audit(db, actor, actor.workspaceId, 'ad_promotion.rejected', 'ad_promotions', id, { name: cur.name, note: text });
    if (cur.requested_by)
      await db.query(
        `insert into notifications (workspace_id, user_id, type, payload)
         select workspace_id, user_id, 'ad_promotion_rejected', $3 from workspace_members where workspace_id = $1 and user_id = $2`,
        [actor.workspaceId, cur.requested_by, { promotion_id: id, name: cur.name, note: text }],
      );
  });
}

/** Cancel a draft, a waiting one, or a failed one (nothing on Meta is turned on). */
export async function cancelPromotion(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    if (!['draft', 'pending_approval', 'failed'].includes(cur.status)) throw new AdPromotionError('locked', 'Pause a running promotion instead.');
    await db.query(`update ad_promotions set status = 'cancelled' where id = $1`, [id]);
    await audit(db, actor, actor.workspaceId, 'ad_promotion.cancelled', 'ad_promotions', id, { name: cur.name });
  });
}

export async function getPromotion(pool: Pool, actor: Actor, id: string): Promise<AdPromotion | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<PromotionRow>(`${PROMO_SQL} where p.id = $1`, [id]);
    return r.rows[0] ? toPromotion(r.rows[0]) : null;
  });
}

// ---------------------------------------------------------------------------
// Meta calls
// ---------------------------------------------------------------------------
async function adsContext(db: Queryable, vault: CredentialVault, workspaceId: string, acc: AccountRow, requestId: string): Promise<AdsContext> {
  const token = await accountToken(db, vault, workspaceId, acc.credential_id);
  return {
    workspaceId,
    adAccountId: acc.meta_ad_account_id ?? '',
    requestId,
    credentials: { use: (fn) => fn(Buffer.from(token, 'utf8')) },
  };
}

/** Indian states or cities matching what was typed (targeting picker). */
export async function searchAdGeo(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver, query: string, type: 'region' | 'city'): Promise<GeoOption[]> {
  assertCan(actor.role, 'campaigns.write');
  const q = query.trim();
  if (q.length < 2) return [];
  const { ctx, provider } = await withWorkspace(pool, userCtx(actor), async (db) => {
    const acc = await connectedAccount(db);
    return { ctx: await adsContext(db, vault, actor.workspaceId, acc, 'geo'), provider: acc.provider };
  });
  try {
    return await resolve(provider).searchGeo(ctx, q, type === 'city' ? 'city' : 'region');
  } catch (err) {
    throw new AdPromotionError('meta', adsMetaMessage(err, 'search places'));
  }
}

/** Ask Meta how many people the targeting reaches (before a custom audience is made). */
export async function estimatePromotionReach(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver, id: string): Promise<{ lower: number; upper: number } | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  const got = await withWorkspace(pool, userCtx(actor), async (db) => {
    const p = await promotionIn(db, id);
    const acc = await connectedAccount(db);
    return { p, provider: acc.provider, ctx: await adsContext(db, vault, actor.workspaceId, acc, `reach-${id}`) };
  });
  let est: { lower: number; upper: number } | null;
  try {
    est = await resolve(got.provider).reachEstimate(got.ctx, metaTargeting({ targeting: parseTargeting(got.p.targeting), placement: got.p.placement, audienceId: got.p.meta_audience_id }));
  } catch (err) {
    throw new AdPromotionError('meta', adsMetaMessage(err, 'estimate the reach'));
  }
  if (est)
    await withWorkspace(pool, userCtx(actor), (db) =>
      db.query(`update ad_promotions set estimate_lower = $2, estimate_upper = $3, estimated_at = now() where id = $1`, [id, est.lower, est.upper]),
    );
  return est;
}

export interface LaunchResult {
  status: 'live' | 'paused' | 'failed';
  error: string | null;
}

/**
 * Owner/admin approves and launches: the typed amount must equal the most the promotion can
 * spend, the brand's daily cap must still hold, then the ads are created on Meta (paused) and
 * switched on only if "start right away" was chosen.
 */
export async function approveAndLaunchPromotion(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  resolve: AdsResolver,
  id: string,
  opts: { confirmInr: number | null; videoWaitMs?: number },
): Promise<LaunchResult> {
  assertCan(actor.role, 'campaigns.send');
  if (!canLaunchAdSpend(actor.role)) throw new AdPromotionError('forbidden', 'Only an owner or admin can approve ad spend.');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');

  const prep = await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    // A launch whose worker died (still 'launching' after 15 minutes) can be approved again.
    const stale = cur.status === 'launching' && (!cur.approved_at || cur.approved_at.getTime() < Date.now() - 15 * 60_000);
    if (cur.status !== 'pending_approval' && cur.status !== 'failed' && !stale)
      throw new AdPromotionError('locked', cur.status === 'draft' ? 'Send it for approval first.' : 'This promotion was already approved.');
    const ws = await db.query<{ status: string }>(`select status::text from workspaces where id = $1`, [actor.workspaceId]);
    if (ws.rows[0]?.status === 'suspended' || ws.rows[0]?.status === 'closed')
      throw new AdPromotionError('forbidden', 'This account is suspended, so ads cannot be launched. Contact Nudgely support.');
    const acc = await connectedAccount(db);
    const now = new Date();
    const p = toInput(cur);
    if (p.startAt < now) p.startAt = new Date(now.getTime() + 5 * 60_000);
    const problems = [
      ...promotionProblems(p, { now, capInr: await capIn(db), otherDailyInr: await runningDailyIn(db, id), forLaunch: true }),
      ...(await dbProblems(db, p, acc.provider)),
    ];
    if (problems.length) throw new AdPromotionError('invalid', problems.join(' '));
    const max = maxPromotionSpend(p.dailyBudgetInr, p.startAt, p.endAt);
    if (opts.confirmInr !== max) throw new AdPromotionError('invalid', `Type ${max} (the most this promotion can spend, in rupees) to approve it.`);
    await db.query(
      `update ad_promotions set status = 'launching', start_at = $2, approved_by = $3, approved_at = now(), approved_max_inr = $4, last_error = null where id = $1`,
      [id, p.startAt, actor.userId, max],
    );
    await audit(db, actor, actor.workspaceId, 'ad_promotion.approved', 'ad_promotions', id, {
      name: p.name, max_spend_inr: max, daily_budget_inr: p.dailyBudgetInr, launch_as: p.launchAs, requested_by: cur.requested_by, retry: cur.status === 'failed',
    });
    if (cur.requested_by && cur.requested_by !== actor.userId)
      await db.query(
        `insert into notifications (workspace_id, user_id, type, payload)
         select workspace_id, user_id, 'ad_promotion_approved', $3 from workspace_members where workspace_id = $1 and user_id = $2`,
        [actor.workspaceId, cur.requested_by, { promotion_id: id, name: p.name, max_spend_inr: max }],
      );
    return { acc, row: { ...cur, start_at: p.startAt } };
  });
  return runLaunch(pool, vault, actor.workspaceId, actor, resolve(prep.acc.provider), prep.acc, prep.row, opts.videoWaitMs);
}

async function runLaunch(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  actor: Actor | null,
  ads: AdsProvider,
  acc: AccountRow,
  row: PromotionRow,
  videoWaitMs: number = AD_VIDEO_LIMITS.processingWaitMs,
): Promise<LaunchResult> {
  const id = row.id;
  const save = (col: string, value: unknown) =>
    withWorkspace(pool, sys(workspaceId), (db) => db.query(`update ad_promotions set ${col} = $2 where id = $1`, [id, value]));
  try {
    const { ctx, phone, phoneNumberId, image } = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const ch = (
        await db.query<{ phone_e164: string | null; phone_number_id: string | null }>(`select phone_e164, phone_number_id from channel_accounts where id = $1`, [
          row.channel_account_id,
        ])
      ).rows[0];
      const m = row.meta_image_hash
        ? null
        : (await db.query<{ bytes: Buffer | null; filename: string | null }>(`select bytes, filename from media_files where id = $1 and kind = 'image' and status = 'stored'`, [row.media_file_id])).rows[0];
      return { ctx: await adsContext(db, vault, workspaceId, acc, `launch-${id}`), phone: ch?.phone_e164 ?? null, phoneNumberId: ch?.phone_number_id ?? null, image: m };
    });
    if (!phone) throw new AdPromotionError('invalid', 'The WhatsApp number is no longer connected.');

    // 1. Custom audience: consented contacts, hashed here, uploaded in batches of 10,000.
    let audienceId = row.meta_audience_id;
    if (row.use_custom_audience && !audienceId) {
      const hashes = await withWorkspace(pool, sys(workspaceId), (db) => consentedPhoneHashes(db));
      if (!hashes.length) throw new AdPromotionError('invalid', 'No contacts have WhatsApp marketing consent, so there is no audience to upload. Turn the audience off or collect opt-ins first.');
      audienceId = await ads.createCustomAudience(ctx, `Nudgely · ${row.name}`.slice(0, 200), 'Contacts with WhatsApp marketing consent, uploaded by Nudgely (SHA-256 hashed phones).');
      await save('meta_audience_id', audienceId);
      const session = Date.now() % 2_000_000_000;
      const batches = Math.ceil(hashes.length / AD_LIMITS.uploadBatch);
      for (let i = 0; i < batches; i++)
        await ads.addAudienceUsers(ctx, audienceId, hashes.slice(i * AD_LIMITS.uploadBatch, (i + 1) * AD_LIMITS.uploadBatch), {
          id: session, batch: i + 1, last: i === batches - 1, estimatedTotal: hashes.length,
        });
      await save('audience_uploaded', hashes.length);
    }

    // 2. Image.
    let imageHash = row.meta_image_hash;
    if (!imageHash) {
      if (!image?.bytes) throw new AdPromotionError('invalid', 'The ad image is not available any more. Choose another and approve again.');
      imageHash = await ads.uploadImage(ctx, image.bytes, image.filename ?? 'ad.jpg');
      await save('meta_image_hash', imageHash);
    }

    // 2b. Video (the image above is its cover picture). Upload once, then wait until Meta has
    // processed it; a launch that times out keeps the video id and carries on when approved again.
    let videoId = row.video_file_id ? row.meta_video_id : null;
    if (row.video_file_id && !row.meta_creative_id) {
      if (!videoId) {
        const v = (
          await withWorkspace(pool, sys(workspaceId), (db) =>
            db.query<{ bytes: Buffer | null; filename: string | null }>(`select bytes, filename from media_files where id = $1 and kind = 'video' and status = 'stored'`, [row.video_file_id]),
          )
        ).rows[0];
        if (!v?.bytes) throw new AdPromotionError('invalid', 'The ad video is not available any more. Choose another and approve again.');
        const problem = adVideoProblem(v.bytes, row.placement);
        if (problem) throw new AdPromotionError('invalid', problem);
        videoId = await ads.uploadVideo(ctx, v.bytes, v.filename ?? 'ad.mp4');
        await save('meta_video_id', videoId);
      }
      const deadline = Date.now() + Math.max(0, videoWaitMs);
      const step = Math.min(5_000, Math.max(50, Math.floor(videoWaitMs / 10)));
      for (;;) {
        const st = await ads.videoStatus(ctx, videoId);
        if (st === 'ready') break;
        if (st === 'error') {
          await save('meta_video_id', null);
          throw new AdPromotionError('meta', 'Meta could not process the video. Check it plays, or choose another, and approve again.');
        }
        if (Date.now() >= deadline) throw new AdPromotionError('meta', 'Meta is still processing the video. Approve again in a few minutes to finish.');
        await new Promise((r) => setTimeout(r, step));
      }
    }

    const input: MetaLaunchInput = {
      name: row.name,
      placement: row.placement,
      primaryText: row.primary_text,
      headline: row.headline,
      welcomeText: row.welcome_text,
      dailyBudgetInr: row.daily_budget_inr,
      startAt: row.start_at,
      endAt: row.end_at,
      targeting: parseTargeting(row.targeting),
      pageId: acc.page_id!,
      whatsappE164: phone,
      audienceId: audienceId ?? null,
      imageHash,
      videoId,
      phoneNumberId,
    };
    // 3-6. Campaign, ad set, creative and ad, all paused.
    let campaignId = row.meta_campaign_id;
    if (!campaignId) await save('meta_campaign_id', (campaignId = await ads.createCampaign(ctx, metaCampaignBody(input))));
    let adSetId = row.meta_adset_id;
    if (!adSetId) await save('meta_adset_id', (adSetId = await ads.createAdSet(ctx, metaAdSetBody(input, campaignId))));
    let creativeId = row.meta_creative_id;
    if (!creativeId) await save('meta_creative_id', (creativeId = await ads.createCreative(ctx, metaCreativeBody(input))));
    let adId = row.meta_ad_id;
    if (!adId) await save('meta_ad_id', (adId = await ads.createAd(ctx, { name: `Nudgely · ${row.name}`.slice(0, 200), adset_id: adSetId, creative: { creative_id: creativeId }, status: 'PAUSED' })));

    // 7. Switch on only when asked; Meta then reviews the ad before it delivers.
    const active = row.launch_as === 'ACTIVE';
    if (active) {
      await ads.setStatus(ctx, adId, 'ACTIVE');
      await ads.setStatus(ctx, adSetId, 'ACTIVE');
      await ads.setStatus(ctx, campaignId, 'ACTIVE');
    }
    const status = active ? 'live' : 'paused';
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(
        `update ad_promotions set status = $2, meta_status = $3, launched_at = coalesce(launched_at, now()), last_error = null where id = $1`,
        [id, status, active ? 'PENDING_REVIEW' : 'PAUSED'],
      );
      await audit(db, actor, workspaceId, 'ad_promotion.launched', 'ad_promotions', id, { name: row.name, status, meta_ad_id: adId, meta_campaign_id: campaignId, video: !!videoId });
    });
    return { status, error: null };
  } catch (err) {
    const msg = adsMetaMessage(err, 'create the ad').slice(0, 300);
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(`update ad_promotions set status = 'failed', last_error = $2 where id = $1`, [id, msg]);
      await audit(db, actor, workspaceId, 'ad_promotion.launch_failed', 'ad_promotions', id, { name: row.name, error: msg });
    });
    return { status: 'failed', error: msg };
  }
}

/**
 * Pause (anyone who can send campaigns: it only stops spend) or turn back on (owner/admin, within
 * the daily cap and before the end date).
 */
export async function setPromotionRunning(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver, id: string, run: boolean): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (run && !canLaunchAdSpend(actor.role)) throw new AdPromotionError('forbidden', 'Only an owner or admin can turn ad spend back on.');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  const got = await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = await promotionIn(db, id, true);
    if (run ? cur.status !== 'paused' : cur.status !== 'live') throw new AdPromotionError('locked', run ? 'This promotion is not paused.' : 'This promotion is not running.');
    if (!cur.meta_ad_id || !cur.meta_adset_id || !cur.meta_campaign_id) throw new AdPromotionError('locked', 'This promotion is not on Meta yet.');
    if (run) {
      if (cur.end_at <= new Date()) throw new AdPromotionError('locked', 'This promotion has ended. Start a new one.');
      const cap = await capIn(db);
      const other = await runningDailyIn(db, id);
      if (cur.daily_budget_inr + other > cap)
        throw new AdPromotionError('invalid', `Turning this on would pass your daily cap of ₹${cap.toLocaleString('en-IN')} (running ads already use ₹${other.toLocaleString('en-IN')} a day).`);
    }
    const acc = await connectedAccount(db);
    return { cur, acc, ctx: await adsContext(db, vault, actor.workspaceId, acc, `state-${id}`) };
  });
  const ads = resolve(got.acc.provider);
  try {
    if (run) {
      await ads.setStatus(got.ctx, got.cur.meta_ad_id!, 'ACTIVE');
      await ads.setStatus(got.ctx, got.cur.meta_adset_id!, 'ACTIVE');
      await ads.setStatus(got.ctx, got.cur.meta_campaign_id!, 'ACTIVE');
    } else await ads.setStatus(got.ctx, got.cur.meta_campaign_id!, 'PAUSED');
  } catch (err) {
    throw new AdPromotionError('meta', adsMetaMessage(err, run ? 'turn the ad on' : 'pause the ad'));
  }
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(`update ad_promotions set status = $2, meta_status = $3 where id = $1`, [id, run ? 'live' : 'paused', run ? 'ACTIVE' : 'CAMPAIGN_PAUSED']);
    await audit(db, actor, actor.workspaceId, run ? 'ad_promotion.resumed' : 'ad_promotion.paused', 'ad_promotions', id, { name: got.cur.name });
  });
}

// ---------------------------------------------------------------------------
// Daily sync (worker task `ad-promotions-sync`)
// ---------------------------------------------------------------------------
export async function adPromotionsToSync(pool: Pool, limit = 500): Promise<Array<{ workspaceId: string; promotionId: string }>> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ workspace_id: string; promotion_id: string }>(`select * from app.ad_promotions_to_sync($1)`, [limit])).rows.map((r) => ({
      workspaceId: r.workspace_id,
      promotionId: r.promotion_id,
    })),
  );
}

/**
 * India time date. Meta reports insights in the ad account's time zone (checked 2 Jan 2027:
 * .../marketing-api/insights/best-practices); we assume the account runs on IST.
 */
const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Refresh one promotion: Meta's review state, daily spend and results (last 28 days), end it after
 * its end date, and delete its custom audience from Meta once it has ended.
 */
export async function syncAdPromotion(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  promotionId: string,
  resolve: AdsResolver,
  now = new Date(),
): Promise<{ days: number; status: AdPromotionStatus; metaStatus: string | null } | null> {
  if (!isUuid(promotionId)) return null;
  const got = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = (await db.query<PromotionRow>(`select * from ad_promotions where id = $1`, [promotionId])).rows[0];
    if (!r || !r.meta_ad_id || !['launching', 'live', 'paused', 'completed'].includes(r.status)) return null;
    const acc = (await db.query<AccountRow>(`select a.*, null::text as connected_by_email from ad_accounts a where a.id = $1`, [r.ad_account_id])).rows[0];
    if (!acc) return null;
    try {
      return { r, acc, ctx: await adsContext(db, vault, workspaceId, acc, `sync-${promotionId}`) };
    } catch (err) {
      await db.query(`update ad_promotions set last_error = $2, last_synced_at = now() where id = $1`, [promotionId, (err as Error).message.slice(0, 300)]);
      return null;
    }
  });
  if (!got) return null;
  const { r, acc, ctx } = got;
  const ads = resolve(acc.provider);
  try {
    const st = await ads.adStatus(ctx, r.meta_ad_id!);
    const since = istDate(new Date(Math.max(r.start_at.getTime(), now.getTime() - 27 * 86_400_000)));
    const until = istDate(new Date(Math.min(now.getTime(), r.end_at.getTime())));
    const days: AdInsightDay[] = r.meta_campaign_id && since <= until ? await ads.insights(ctx, r.meta_campaign_id, since, until) : [];
    const ended = r.end_at <= now || st.effectiveStatus === 'DELETED' || st.effectiveStatus === 'ARCHIVED';
    let deleteAudience = false;
    if (ended && r.meta_audience_id && !r.audience_deleted_at) {
      try {
        await ads.deleteAudience(ctx, r.meta_audience_id);
        deleteAudience = true;
      } catch {
        // Retried on the next sync.
      }
    }
    const status: AdPromotionStatus = ended && r.status !== 'completed' ? 'completed' : r.status === 'launching' ? 'live' : r.status;
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      for (const d of days)
        await db.query(
          `insert into ad_promotion_stats (workspace_id, promotion_id, day, spend_inr, impressions, reach, clicks, conversations)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           on conflict (workspace_id, promotion_id, day) do update set spend_inr = excluded.spend_inr, impressions = excluded.impressions,
                  reach = excluded.reach, clicks = excluded.clicks, conversations = excluded.conversations, updated_at = now()`,
          [workspaceId, promotionId, d.day, d.spendInr, d.impressions, d.reach, d.clicks, d.conversations],
        );
      await db.query(
        `update ad_promotions set status = $2, meta_status = $3, meta_feedback = $4, last_synced_at = now(), last_error = null,
                audience_deleted_at = case when $5 then now() else audience_deleted_at end
          where id = $1`,
        [promotionId, status, st.effectiveStatus || null, st.feedback, deleteAudience],
      );
      if (status === 'completed' && r.status !== 'completed') await audit(db, null, workspaceId, 'ad_promotion.completed', 'ad_promotions', promotionId, { name: r.name });
      if (deleteAudience) await audit(db, null, workspaceId, 'ad_promotion.audience_deleted', 'ad_promotions', promotionId, { meta_audience_id: r.meta_audience_id });
    });
    return { days: days.length, status, metaStatus: st.effectiveStatus || null };
  } catch (err) {
    const msg = adsMetaMessage(err, 'read the ad results').slice(0, 300);
    await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update ad_promotions set last_error = $2, last_synced_at = now() where id = $1`, [promotionId, msg]));
    throw err;
  }
}

/** "Refresh now" on the report page. */
export async function refreshPromotion(pool: Pool, vault: CredentialVault, actor: Actor, resolve: AdsResolver, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) throw new AdPromotionError('not_found', 'Promotion not found.');
  try {
    await syncAdPromotion(pool, vault, actor.workspaceId, id, resolve);
  } catch (err) {
    throw new AdPromotionError('meta', adsMetaMessage(err, 'read the ad results'));
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
export interface PromotionReport {
  promotion: AdPromotion;
  days: Array<AdInsightDay>;
  totals: { spendInr: number; impressions: number; reach: number; clicks: number; conversations: number; chats: number; newContacts: number; orders: number; revenueInr: number };
}

/**
 * Spend and Meta's numbers per day, plus what reached Nudgely: chats that started from this ad
 * (ad_clicks with its ad id) and orders by those people within 7 days of their click.
 */
export async function promotionReport(pool: Pool, actor: Actor, id: string): Promise<PromotionReport | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = (await db.query<PromotionRow>(`${PROMO_SQL} where p.id = $1`, [id])).rows[0];
    if (!r) return null;
    const d = await db.query<{ day: string; spend_inr: string; impressions: string; reach: string; clicks: string; conversations: string }>(
      `select to_char(day, 'YYYY-MM-DD') as day, spend_inr, impressions, reach, clicks, conversations from ad_promotion_stats where promotion_id = $1 order by day`,
      [id],
    );
    const days: AdInsightDay[] = d.rows.map((x) => ({
      day: x.day,
      spendInr: Number(x.spend_inr),
      impressions: Number(x.impressions),
      reach: Number(x.reach),
      clicks: Number(x.clicks),
      conversations: Number(x.conversations),
    }));
    let chats = 0;
    let newContacts = 0;
    let orders = 0;
    let revenue = 0;
    if (r.meta_ad_id) {
      const c = await db.query<{ chats: number; new_contacts: number; orders: number; revenue: string | null }>(
        `with clicks as (select k.* from ad_clicks k where k.ad_id = $1),
              o as (select distinct on (o.id) o.id, o.total from orders o join clicks k on k.contact_id = o.contact_id
                     and k.clicked_at <= o.placed_at and k.clicked_at > o.placed_at - make_interval(days => $2)
                    where o.cancelled_at is null order by o.id)
         select (select count(*) from clicks)::int as chats,
                (select count(*) from clicks k join inbound_messages i on i.id = k.inbound_message_id where (i.payload->>'ad_new_contact')::boolean)::int as new_contacts,
                (select count(*) from o)::int as orders, (select sum(total) from o) as revenue`,
        [r.meta_ad_id, AD_ATTRIBUTION_DAYS],
      );
      const x = c.rows[0]!;
      chats = x.chats;
      newContacts = x.new_contacts;
      orders = x.orders;
      revenue = Number(x.revenue ?? 0);
    }
    const sum = (k: keyof Omit<AdInsightDay, 'day'>) => days.reduce((t, x) => t + x[k], 0);
    return {
      promotion: toPromotion(r),
      days,
      totals: {
        spendInr: Math.round(sum('spendInr') * 100) / 100,
        impressions: sum('impressions'),
        reach: sum('reach'),
        clicks: sum('clicks'),
        conversations: sum('conversations'),
        chats,
        newContacts,
        orders,
        revenueInr: Math.round(revenue * 100) / 100,
      },
    };
  });
}

export interface PromotionListItem {
  id: string;
  name: string;
  placement: AdPlacement;
  status: AdPromotionStatus;
  metaStatus: string | null;
  dailyBudgetInr: number;
  startAt: Date;
  endAt: Date;
  spendInr: number;
  conversations: number;
  sourceCampaignName: string | null;
  createdAt: Date;
}

export async function listPromotions(pool: Pool, actor: Actor): Promise<PromotionListItem[]> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; placement: AdPlacement; status: AdPromotionStatus; meta_status: string | null; daily_budget_inr: number; start_at: Date; end_at: Date;
      spend: string | null; conversations: string | null; campaign_name: string | null; created_at: Date;
    }>(
      `select p.id, p.name, p.placement, p.status, p.meta_status, p.daily_budget_inr, p.start_at, p.end_at, c.name as campaign_name, p.created_at,
              (select sum(spend_inr) from ad_promotion_stats s where s.promotion_id = p.id) as spend,
              (select sum(conversations) from ad_promotion_stats s where s.promotion_id = p.id) as conversations
         from ad_promotions p left join campaigns c on c.id = p.source_campaign_id
        order by p.created_at desc limit 200`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      name: x.name,
      placement: x.placement,
      status: x.status,
      metaStatus: x.meta_status,
      dailyBudgetInr: x.daily_budget_inr,
      startAt: x.start_at,
      endAt: x.end_at,
      spendInr: Number(x.spend ?? 0),
      conversations: Number(x.conversations ?? 0),
      sourceCampaignName: x.campaign_name,
      createdAt: x.created_at,
    }));
  });
}


// ---------------------------------------------------------------------------
// Audience removals (migration 112, worker task `ad-audience-removals`)
// ---------------------------------------------------------------------------

/**
 * Brands with people waiting to be removed from their custom audiences. Rows are queued by
 * database triggers when a contact loses WhatsApp marketing consent, is suppressed, erased,
 * deleted or changes number; each holds only the SHA-256 code Meta matches on.
 */
export async function audienceRemovalsDue(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ workspace_id: string }>(`select * from app.ad_audience_removals_due($1)`, [limit])).rows.map((r) => r.workspace_id),
  );
}

export interface AudienceRemovalResult {
  /** People removed from every live audience (their queue rows are deleted). */
  removed: number;
  audiences: number;
  /** People kept for a retry because a removal failed. */
  failed: number;
  /** Rows given up on after AD_AUDIENCE_REMOVAL_GIVE_UP_DAYS. */
  dropped: number;
}

/**
 * Remove queued people from every live custom audience of one brand: DELETE /{audience}/users
 * with their hashed phones, in batches. Rows are deleted only after every audience accepted the
 * removal; otherwise they are retried (1, 2, 4 … hours). With no live audience the rows are simply
 * deleted. While an audience is still being uploaded (a launch in progress), rows are kept one more
 * hour so they reach that audience too.
 */
export async function processAudienceRemovals(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  resolve: AdsResolver,
  now = new Date(),
): Promise<AudienceRemovalResult> {
  const result: AudienceRemovalResult = { removed: 0, audiences: 0, failed: 0, dropped: 0 };
  const got = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const dropped = await db.query(`delete from ad_audience_removals where created_at < $1::timestamptz - make_interval(days => $2)`, [
      now,
      AD_AUDIENCE_REMOVAL_GIVE_UP_DAYS,
    ]);
    result.dropped = dropped.rowCount ?? 0;
    if (result.dropped)
      await db.query(
        `insert into audit_logs (workspace_id, actor_type, action, target_type, after) values ($1, 'system', 'ad_audience.removal_dropped', 'ad_audience_removals', $2)`,
        [workspaceId, { count: result.dropped, days: AD_AUDIENCE_REMOVAL_GIVE_UP_DAYS }],
      );
    const rows = (
      await db.query<{ id: string; phone_hash: string; attempts: number }>(
        `select id, phone_hash, attempts from ad_audience_removals where next_attempt_at <= $1 order by created_at limit 50000`,
        [now],
      )
    ).rows;
    if (!rows.length) return null;
    const auds = (
      await db.query<{ promotion_id: string; meta_audience_id: string; ad_account_id: string }>(
        `select id as promotion_id, meta_audience_id, ad_account_id from ad_promotions where meta_audience_id is not null and audience_deleted_at is null`,
      )
    ).rows;
    const uploading = (await db.query(`select 1 from ad_promotions where status = 'launching' and use_custom_audience and meta_audience_id is null limit 1`)).rowCount! > 0;
    if (!auds.length) {
      if (!uploading) await db.query(`delete from ad_audience_removals where id = any($1::uuid[])`, [rows.map((r) => r.id)]);
      else await db.query(`update ad_audience_removals set next_attempt_at = $2::timestamptz + interval '1 hour' where id = any($1::uuid[])`, [rows.map((r) => r.id), now]);
      return null;
    }
    const accounts = new Map<string, { provider: AdAccountProvider; ctx: AdsContext | null; error: string | null }>();
    for (const a of new Set(auds.map((x) => x.ad_account_id))) {
      const acc = (await db.query<AccountRow>(`select a.*, null::text as connected_by_email from ad_accounts a where a.id = $1`, [a])).rows[0];
      if (!acc) continue;
      try {
        accounts.set(a, { provider: acc.provider, ctx: await adsContext(db, vault, workspaceId, acc, `audience-remove-${a}`), error: null });
      } catch (err) {
        accounts.set(a, { provider: acc.provider, ctx: null, error: (err as Error).message.slice(0, 300) });
      }
    }
    return { rows, auds, accounts, uploading };
  });
  if (!got) return result;

  const hashes = [...new Set(got.rows.map((r) => r.phone_hash))];
  let error: string | null = null;
  for (const a of got.auds) {
    const acc = got.accounts.get(a.ad_account_id);
    if (!acc?.ctx) {
      error = acc?.error ?? 'The ad account connection was removed. Reconnect it in Settings → Ads.';
      continue;
    }
    const ads = resolve(acc.provider);
    try {
      for (let i = 0; i < hashes.length; i += AD_AUDIENCE_REMOVE_BATCH)
        await ads.removeAudienceUsers(acc.ctx, a.meta_audience_id, hashes.slice(i, i + AD_AUDIENCE_REMOVE_BATCH));
      result.audiences++;
    } catch (err) {
      error = adsMetaMessage(err, 'remove people from the audience').slice(0, 300);
    }
  }

  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const ids = got.rows.map((r) => r.id);
    if (error) {
      result.failed = ids.length;
      for (const r of got.rows)
        await db.query(`update ad_audience_removals set attempts = attempts + 1, last_error = $2, next_attempt_at = $3 where id = $1`, [
          r.id,
          error,
          new Date(now.getTime() + audienceRemovalRetryMinutes(r.attempts + 1) * 60_000),
        ]);
    } else {
      result.removed = ids.length;
      if (got.uploading)
        await db.query(`update ad_audience_removals set next_attempt_at = $2::timestamptz + interval '1 hour' where id = any($1::uuid[])`, [ids, now]);
      else await db.query(`delete from ad_audience_removals where id = any($1::uuid[])`, [ids]);
    }
    // Counts only: never a phone or its code.
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, action, target_type, after) values ($1, 'system', $2, 'ad_audience_removals', $3)`,
      [workspaceId, error ? 'ad_audience.removal_failed' : 'ad_audience.people_removed', { count: ids.length, audiences: got.auds.length, ...(error ? { error } : {}) }],
    );
  });
  return result;
}

/** People waiting to be removed from the brand's audiences (shown on the ads pages). */
export async function pendingAudienceRemovals(pool: Pool, actor: Actor): Promise<number> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => (await db.query<{ n: number }>(`select count(*)::int as n from ad_audience_removals`)).rows[0]!.n);
}
