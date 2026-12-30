import {
  assertCan,
  cloudApiMarketingBlock,
  effectiveMarketingRoute,
  mmApiReadinessWarning,
  type CloudApiMarketingBlock,
  type WorkspaceRole,
} from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Channel accounts (doc 03 F-05/F-06). Real WhatsApp numbers arrive through Embedded Signup
 * (needs a Meta app, not built). The sandbox number is a simulated WhatsApp account for local
 * runs and demos: the web app offers it only when ENABLE_SANDBOX_CHANNEL=1, and nothing sent
 * through it leaves the platform.
 */
export class ChannelError extends Error {
  constructor(
    public readonly code: 'exists' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface ChannelAccount {
  id: string;
  channel: 'whatsapp' | 'email' | 'sms';
  provider: string;
  displayName: string;
  status: 'pending' | 'active' | 'restricted' | 'disconnected' | 'error';
  phone: string | null;
  qualityRating: string | null;
  messagingLimitTier: string | null;
  throughputMps: number | null;
  sandbox: boolean;
  connectedAt: Date | null;
  lastCheckAt: Date | null;
  /** Last problem seen by a health check (auth_expired, webhook_subscribe_failed ...). */
  lastError: string | null;
  /** WhatsApp account billing currency as Meta reports it (INR required in India from 2027). */
  billingCurrency: string | null;
  /** Service (customer-care) replies sent from this number this calendar month (UTC). */
  serviceRepliesThisMonth: number;
  /** How it was connected: pasted ids, Meta's popup, or the popup keeping the Business app. */
  onboarding: 'manual' | 'embedded_signup' | 'coexistence' | 'sandbox' | null;
  /** Coexistence: the number also works in the WhatsApp Business app. */
  coexistence: AppSync | null;
  /** Meta's Marketing Messages API for this number's marketing templates (BUILD-PLAN B1). */
  marketing: {
    route: 'mm_api' | 'cloud_api';
    status: 'unknown' | 'not_eligible' | 'eligible' | 'requested' | 'onboarded';
    checkedAt: Date | null;
    requestedAt: Date | null;
    /** We know the brand's business portfolio, so we can send Meta's onboarding request. */
    canRequest: boolean;
    /** Marketing messages sent in the last 30 days, and how many went through the API. */
    sent30d: number;
    viaApi30d: number;
    /** The route in force now (a stored 'cloud_api' that Meta no longer allows reads 'mm_api'). */
    effectiveRoute: 'mm_api' | 'cloud_api';
    /** Why the plain Cloud API fallback cannot be chosen for this number (null: it can). */
    cloudApiBlocked: CloudApiMarketingBlock | null;
    /** Plain warning when this number's marketing is not ready for the MM API (null: fine). */
    warning: string | null;
  };
}

export interface AppSync {
  dueAt: Date | null;
  contacts: 'pending' | 'requested' | 'done' | 'failed' | 'expired' | null;
  history: 'pending' | 'requested' | 'importing' | 'done' | 'declined' | 'failed' | 'expired' | null;
  historyProgress: number | null;
  messagesImported: number;
  contactsImported: number;
  error: string | null;
}

const SANDBOX_PHONE = '+910000000000';

type Row = {
  id: string;
  channel: ChannelAccount['channel'];
  provider: string;
  display_name: string;
  status: ChannelAccount['status'];
  phone_e164: string | null;
  quality_rating: string | null;
  messaging_limit_tier: string | null;
  throughput_mps: number | null;
  connected_at: Date | null;
  last_health_check_at: Date | null;
  last_error: string | null;
  billing_currency: string | null;
  service_month: number;
  onboarding_method: ChannelAccount['onboarding'];
  coexistence: boolean;
  app_sync_due_at: Date | null;
  contacts_sync_status: AppSync['contacts'];
  history_sync_status: AppSync['history'];
  history_progress: number | null;
  app_messages_imported: number;
  app_contacts_imported: number;
  app_sync_error: string | null;
  marketing_route: 'mm_api' | 'cloud_api';
  mm_status: ChannelAccount['marketing']['status'];
  mm_checked_at: Date | null;
  mm_requested_at: Date | null;
  has_business: boolean;
  mkt_30d: number;
  mkt_api_30d: number;
  since: Date | null;
};
const COLS = `id, channel::text as channel, provider, display_name, status, phone_e164, quality_rating, messaging_limit_tier, throughput_mps, connected_at, last_health_check_at, config->>'last_error' as last_error, billing_currency,
  onboarding_method, coexistence, app_sync_due_at, contacts_sync_status, history_sync_status, history_progress,
  app_messages_imported, app_contacts_imported, app_sync_error,
  marketing_route, mm_status, mm_checked_at, mm_requested_at, business_portfolio_id is not null as has_business,
  coalesce(connected_at, created_at) as since,
  (select count(*)::int from messages m where m.channel_account_id = channel_accounts.id and m.pricing_category = 'marketing'
      and m.sent_at > now() - interval '30 days') as mkt_30d,
  (select count(*)::int from messages m where m.channel_account_id = channel_accounts.id and m.pricing_category = 'marketing'
      and m.send_route = 'mm_api' and m.sent_at > now() - interval '30 days') as mkt_api_30d,
  (select count(*)::int from messages m where m.channel_account_id = channel_accounts.id and m.pricing_category = 'service'
     and m.sent_at is not null and m.created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC') as service_month`;
const toAccount = (r: Row, now = new Date()): ChannelAccount => ({
  id: r.id,
  channel: r.channel,
  provider: r.provider,
  displayName: r.display_name,
  status: r.status,
  phone: r.phone_e164,
  qualityRating: r.quality_rating,
  messagingLimitTier: r.messaging_limit_tier,
  throughputMps: r.throughput_mps,
  sandbox: r.provider === 'sandbox',
  connectedAt: r.connected_at,
  lastCheckAt: r.last_health_check_at,
  lastError: r.last_error,
  billingCurrency: r.billing_currency,
  serviceRepliesThisMonth: r.service_month ?? 0,
  onboarding: r.onboarding_method ?? null,
  coexistence: r.coexistence
    ? {
        dueAt: r.app_sync_due_at,
        contacts: r.contacts_sync_status,
        history: r.history_sync_status,
        historyProgress: r.history_progress,
        messagesImported: r.app_messages_imported ?? 0,
        contactsImported: r.app_contacts_imported ?? 0,
        error: r.app_sync_error,
      }
    : null,
  marketing: {
    route: r.marketing_route ?? 'mm_api',
    status: r.mm_status ?? 'unknown',
    checkedAt: r.mm_checked_at ?? null,
    requestedAt: r.mm_requested_at ?? null,
    canRequest: Boolean(r.has_business),
    sent30d: r.mkt_30d ?? 0,
    viaApi30d: r.mkt_api_30d ?? 0,
    effectiveRoute: effectiveMarketingRoute(r.marketing_route, r.since, now),
    cloudApiBlocked: cloudApiMarketingBlock(r.since, now),
    warning:
      r.status === 'disconnected'
        ? null
        : mmApiReadinessWarning({ provider: r.provider, route: r.marketing_route, status: r.mm_status, connectedAt: r.since, now }),
  },
});

export async function listChannelAccounts(pool: Pool, actor: Actor, now = new Date()): Promise<ChannelAccount[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<Row>(`select ${COLS} from channel_accounts where channel = 'whatsapp' order by created_at`);
    return r.rows.map((row) => toAccount(row, now));
  });
}

/** One account by id, inside a workspace transaction. */
export async function channelAccountById(db: Queryable, id: string): Promise<ChannelAccount | null> {
  const r = await db.query<Row>(`select ${COLS} from channel_accounts where id = $1`, [id]);
  return r.rows[0] ? toAccount(r.rows[0]) : null;
}

/** Active WhatsApp accounts, for pickers. Usable inside another withWorkspace transaction. */
export async function activeWhatsAppAccounts(db: Queryable): Promise<ChannelAccount[]> {
  const r = await db.query<Row>(`select ${COLS} from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at`);
  return r.rows.map((row) => toAccount(row));
}

export async function addSandboxWhatsApp(pool: Pool, actor: Actor): Promise<ChannelAccount> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where provider = 'sandbox' and channel = 'whatsapp'`);
    if (existing.rowCount) throw new ChannelError('exists', 'This workspace already has a sandbox number.');
    const r = await db.query<Row>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, whatsapp_billing_mode,
                                     phone_e164, quality_rating, messaging_limit_tier, throughput_mps, connected_at, config)
       values ($1, 'whatsapp', 'sandbox', 'Sandbox number (test only)', 'active', 'merchant_direct_meta',
               $2, 'GREEN', 'TIER_1K', 20, now(), '{"sandbox": true}')
       returning ${COLS}`,
      [actor.workspaceId, SANDBOX_PHONE],
    );
    const account = toAccount(r.rows[0]!);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'channel.sandbox_added', 'channel_accounts', $3, '{}')`,
      [actor.workspaceId, actor.userId, account.id],
    );
    return account;
  });
}
