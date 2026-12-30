import {
  assertCan,
  cloudApiBlockMessage,
  cloudApiMarketingBlock,
  type MarketingMessagesStatus,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { sendAccount } from './whatsapp';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Meta's Marketing Messages API (BUILD-PLAN B1). Marketing templates are sent to
 * /<phone>/marketing_messages; while a business has not accepted the API's terms Meta sends them
 * on the Cloud API instead. Here: read each number's sign-up state, ask Meta to offer the terms
 * to the brand (Tech Provider onboarding request), and let an owner switch a number back to the
 * plain Cloud API (until Meta's 13 October 2027 cut-off).
 */
export class MarketingMessagesError extends Error {
  constructor(
    public readonly code: 'not_found' | 'no_business' | 'already' | 'meta_error' | 'not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'MarketingMessagesError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface MarketingMessagesMeta {
  marketingMessagesStatus(ctx: AdapterContext): Promise<MarketingMessagesStatus>;
  requestMarketingMessages(ctx: AdapterContext, businessId: string): Promise<string>;
}

const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Adapter context for a Meta number from `sendAccount` (token handed over through `use`). */
export function metaAccountContext(workspaceId: string, a: { id: string; wabaId: string | null; phoneNumberId: string | null; token: string | null }): AdapterContext {
  return {
    workspaceId,
    channelAccountId: a.id,
    requestId: `mm-${a.id}`,
    account: { wabaId: a.wabaId, phoneNumberId: a.phoneNumberId },
    credentials: a.token
      ? { use: (fn) => fn(Buffer.from(a.token!, 'utf8')) }
      : { use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')) },
  };
}

/** Reads the sign-up state from Meta and stores it (hourly check and "Check now"). */
export async function refreshMarketingMessages(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  accountId: string,
  meta: Pick<MarketingMessagesMeta, 'marketingMessagesStatus'>,
): Promise<MarketingMessagesStatus | null> {
  if (!isUuid(accountId)) return null;
  const a = await sendAccount(pool, vault, workspaceId, accountId);
  if (!a || a.provider !== 'meta_cloud' || !a.token || !a.wabaId) return null;
  const status = await meta.marketingMessagesStatus(metaAccountContext(workspaceId, a));
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      // A request we sent stays "requested" while Meta still says eligible, and the terms-signed
      // webhook's "onboarded" is not undone by a lagging "eligible"; unknown keeps what we had.
      `update channel_accounts set
          mm_status = case when $2 = 'unknown' then mm_status
                           when $2 = 'eligible' and mm_status in ('requested', 'onboarded') then mm_status
                           else $2 end,
          mm_checked_at = now(), updated_at = now()
        where id = $1`,
      [accountId, status],
    ),
  );
  return status;
}

/** Asks Meta to offer the Marketing Messages API terms to the brand's business. */
export async function requestMarketingMessages(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  accountId: string,
  meta: MarketingMessagesMeta,
): Promise<'requested' | 'onboarded'> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(accountId)) throw new MarketingMessagesError('not_found', 'Number not found.');
  const row = await withWorkspace(pool, userCtx(actor), async (db) =>
    (
      await db.query<{ business_portfolio_id: string | null; mm_status: string; status: string; provider: string }>(
        `select business_portfolio_id, mm_status, status, provider from channel_accounts where id = $1`,
        [accountId],
      )
    ).rows[0],
  );
  if (!row || row.provider !== 'meta_cloud' || row.status === 'disconnected') throw new MarketingMessagesError('not_found', 'Number not found.');
  if (row.mm_status === 'onboarded') return 'onboarded';
  const a = await sendAccount(pool, vault, actor.workspaceId, accountId);
  if (!a?.token) throw new MarketingMessagesError('not_found', 'Number not found.');
  const ctx = metaAccountContext(actor.workspaceId, a);
  // Already accepted in WhatsApp Manager? Then there is nothing to request.
  try {
    if ((await meta.marketingMessagesStatus(ctx)) === 'onboarded') {
      await withWorkspace(pool, userCtx(actor), (db) =>
        db.query(`update channel_accounts set mm_status = 'onboarded', mm_checked_at = now(), updated_at = now() where id = $1`, [accountId]),
      );
      return 'onboarded';
    }
  } catch {
    // Carry on: the request itself tells us more.
  }
  if (!row.business_portfolio_id)
    throw new MarketingMessagesError(
      'no_business',
      'We do not know your Meta business portfolio for this number. Open WhatsApp Manager → Overview → Alerts and accept the Marketing Messages API terms there, then press Check now.',
    );
  try {
    await meta.requestMarketingMessages(ctx, row.business_portfolio_id);
  } catch (err) {
    throw new MarketingMessagesError(
      'meta_error',
      `Meta did not accept the request (error ${err instanceof ProviderError ? (err.providerCode ?? err.kind) : 'unknown'}). You can also accept the terms yourself in WhatsApp Manager → Overview → Alerts.`,
    );
  }
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(`update channel_accounts set mm_status = 'requested', mm_requested_at = now(), updated_at = now() where id = $1`, [accountId]);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'channel.marketing_messages_requested', 'channel_accounts', $3, '{}')`,
      [actor.workspaceId, actor.userId, accountId],
    );
  });
  return 'requested';
}

/**
 * Owner/admin: send this number's marketing through the Marketing Messages API (the default) or,
 * as an explicit fallback, the plain Cloud API. The fallback is refused for numbers added from
 * 13 Apr 2027 and for everyone from 13 Oct 2027 (Meta's sunset); switching back is always allowed.
 */
export async function setMarketingRoute(
  pool: Pool,
  actor: Actor,
  accountId: string,
  route: 'mm_api' | 'cloud_api',
  now = new Date(),
): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(accountId) || (route !== 'mm_api' && route !== 'cloud_api')) throw new MarketingMessagesError('not_found', 'Number not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    if (route === 'cloud_api') {
      const a = await db.query<{ since: Date | null }>(
        `select coalesce(connected_at, created_at) as since from channel_accounts where id = $1 and provider = 'meta_cloud'`,
        [accountId],
      );
      if (!a.rows[0]) throw new MarketingMessagesError('not_found', 'Number not found.');
      const block = cloudApiMarketingBlock(a.rows[0].since, now);
      if (block) throw new MarketingMessagesError('not_allowed', cloudApiBlockMessage(block));
    }
    const r = await db.query(
      `update channel_accounts set marketing_route = $2, updated_at = now()
        where id = $1 and provider = 'meta_cloud' and marketing_route is distinct from $2`,
      [accountId, route],
    );
    if (!r.rowCount) return;
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'channel.marketing_route_changed', 'channel_accounts', $3, $4)`,
      [actor.workspaceId, actor.userId, accountId, { route }],
    );
  });
}
