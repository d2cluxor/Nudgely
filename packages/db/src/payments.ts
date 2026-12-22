import { assertCan, type WorkspaceRole } from '@nudgely/core';
import { ProviderError, razorpayMode, type GatewayKeys, type GatewayLink, type PaymentGatewayProvider } from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Payment gateway (BUILD-PLAN step 5): real COD-to-prepaid links through the merchant's own
 * Razorpay account.
 *
 * - Connect: the key id and secret are checked with one API call, then the secret goes into the
 *   credential vault. One live gateway per workspace; connecting again replaces it.
 * - Links: the journey runner writes the payment_links row (our token, our short URL) and the
 *   WhatsApp message goes out at once. `runPaymentLinkWork` then creates the Razorpay link
 *   (reference_id = our link id) and the pay page redirects to it.
 * - Payment: polled, quickly at first and then less often, and at once when the customer comes
 *   back from Razorpay. A paid link raises `payment_link.paid`, the same event the test page
 *   raises, so the journey, the order and Shopify's "mark as paid" follow as before.
 * - Gateway calls never run inside a database transaction.
 */
export class PaymentError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'rejected',
    message: string,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });

export interface PaymentGatewayView {
  id: string;
  provider: 'razorpay';
  mode: 'test' | 'live';
  keyId: string;
  status: 'active' | 'error';
  lastError: string | null;
  connectedAt: Date;
}

export interface PaymentLinkRow {
  id: string;
  orderNumber: string | null;
  amount: number;
  discount: number;
  provider: string;
  testMode: boolean;
  status: 'created' | 'paid' | 'expired' | 'cancelled';
  ready: boolean;
  lastError: string | null;
  createdAt: Date;
  paidAt: Date | null;
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'payment_gateways', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

async function liveGateway(db: Queryable) {
  const r = await db.query<{ id: string; mode: 'test' | 'live'; key_id: string; credential_id: string; status: 'active' | 'error'; last_error: string | null; connected_at: Date }>(
    `select id, mode, key_id, credential_id, status, last_error, connected_at from payment_gateways
      where status <> 'disconnected' order by connected_at desc limit 1`,
  );
  return r.rows[0];
}

export async function getPaymentGateway(pool: Pool, actor: Actor): Promise<PaymentGatewayView | null> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await liveGateway(db);
    return g ? { id: g.id, provider: 'razorpay', mode: g.mode, keyId: g.key_id, status: g.status, lastError: g.last_error, connectedAt: g.connected_at } : null;
  });
}

async function retire(db: Queryable, vault: CredentialVault, actor: Actor, reason: string) {
  const g = await liveGateway(db);
  if (!g) return null;
  await db.query(`update payment_gateways set status = 'disconnected', disconnected_at = now(), updated_at = now() where id = $1`, [g.id]);
  await vault.revoke(db, g.credential_id);
  await audit(db, actor, 'payment_gateway.disconnected', g.id, { key_id: g.key_id, reason });
  return g;
}

/** Checks the keys with Razorpay, then stores them. Replaces an earlier gateway. */
export async function connectRazorpay(
  pool: Pool,
  vault: CredentialVault,
  gateway: PaymentGatewayProvider,
  actor: Actor,
  input: { keyId: string; keySecret: string },
): Promise<PaymentGatewayView> {
  assertCan(actor.role, 'channels.manage');
  const keyId = input.keyId.trim();
  const keySecret = input.keySecret.trim();
  const mode = razorpayMode(keyId);
  if (!mode) throw new PaymentError('invalid', 'The key id starts with rzp_test_ or rzp_live_. Copy it from Razorpay: Account & Settings → API keys.');
  if (keySecret.length < 8 || keySecret.length > 128 || /\s/.test(keySecret))
    throw new PaymentError('invalid', 'Paste the key secret exactly as Razorpay showed it.');
  try {
    await gateway.verifyKeys({ keyId, keySecret });
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'auth_expired')
      throw new PaymentError('rejected', 'Razorpay did not accept this key id and secret. Check both and try again; a regenerated key replaces the old secret.');
    if (err instanceof ProviderError)
      throw new PaymentError('rejected', 'Razorpay could not be reached just now. Try again in a minute.');
    throw err;
  }
  return withWorkspace(pool, ctx(actor), async (db) => {
    await retire(db, vault, actor, 'replaced');
    const cred = await vault.store(db, actor.workspaceId, { provider: 'razorpay', purpose: 'api_key_secret', secret: keySecret });
    const r = await db.query<{ id: string; connected_at: Date }>(
      `insert into payment_gateways (workspace_id, provider, mode, key_id, credential_id, connected_by)
       values ($1, 'razorpay', $2, $3, $4, $5) returning id, connected_at`,
      [actor.workspaceId, mode, keyId, cred.id, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'payment_gateway.connected', id, { provider: 'razorpay', mode, key_id: keyId });
    return { id, provider: 'razorpay', mode, keyId, status: 'active', lastError: null, connectedAt: r.rows[0]!.connected_at };
  });
}

/** New links go back to the test provider. Links already sent keep working until they end. */
export async function disconnectPaymentGateway(pool: Pool, vault: CredentialVault, actor: Actor): Promise<boolean> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => Boolean(await retire(db, vault, actor, 'disconnected')));
}

export async function recentPaymentLinks(pool: Pool, actor: Actor, limit = 20): Promise<PaymentLinkRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; order_number: string | null; amount: string; discount_amount: string; provider: string; test_mode: boolean; status: PaymentLinkRow['status']; ready: boolean; last_error: string | null; created_at: Date; paid_at: Date | null }>(
      `select l.id, o.order_number, l.amount::text, l.discount_amount::text, l.provider::text, l.test_mode, l.status,
              (l.provider = 'test' or l.provider_url is not null) as ready, l.last_error, l.created_at, l.paid_at
         from payment_links l join orders o on o.id = l.order_id
        order by l.created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      orderNumber: x.order_number,
      amount: Number(x.amount),
      discount: Number(x.discount_amount),
      provider: x.provider,
      testMode: x.test_mode,
      status: x.status,
      ready: x.ready,
      lastError: x.last_error,
      createdAt: x.created_at,
      paidAt: x.paid_at,
    }));
  });
}

/** For the journey runner: the gateway new links go through, or null for test links. */
export async function activeGatewayFor(db: Queryable): Promise<{ id: string; mode: 'test' | 'live' } | null> {
  const r = await db.query<{ id: string; mode: 'test' | 'live' }>(
    `select id, mode from payment_gateways where status = 'active' order by connected_at desc limit 1`,
  );
  return r.rows[0] ?? null;
}

export async function workspacesWithPaymentWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_payment_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// The worker pass
// ---------------------------------------------------------------------------
interface WorkLink {
  id: string;
  gateway_id: string;
  provider_link_id: string;
  provider_ref: string | null;
  amount: string;
  currency: string;
  expires_at: Date | null;
  created_at: Date;
  provision_attempts: number;
  order_number: string | null;
  shop: string;
  first_name: string | null;
  phone: string | null;
}

/** How long until the next payment check: often while the customer is likely paying. */
export function nextCheckDelayMs(createdAt: Date, now = Date.now()): number {
  const age = now - createdAt.getTime();
  if (age < 30 * 60_000) return 60_000;
  if (age < 3 * 3600_000) return 5 * 60_000;
  if (age < 24 * 3600_000) return 15 * 60_000;
  return 30 * 60_000;
}

const MAX_PROVISION_ATTEMPTS = 5;

export interface PaymentWorkSummary {
  created: number;
  paid: number;
  closed: number;
  failed: number;
}

async function markPaid(db: Queryable, linkId: string, providerStatus: string): Promise<boolean> {
  const r = await db.query<{ workspace_id: string; order_id: string; contact_id: string | null; journey_enrollment_id: string | null; amount: string; discount_amount: string }>(
    `update payment_links set status = 'paid', paid_at = now(), provider_status = $2, checked_at = now(), check_requested_at = null
      where id = $1 and status in ('created', 'expired')
      returning workspace_id, order_id, contact_id, journey_enrollment_id, amount::text, discount_amount::text`,
    [linkId, providerStatus],
  );
  const l = r.rows[0];
  if (!l) return false;
  await db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
     values ($1, 'payment_link.paid', 'order', $2, $3, $4)`,
    [l.workspace_id, l.order_id, l.contact_id, { payment_link_id: linkId, enrollment_id: l.journey_enrollment_id, amount: Number(l.amount), discount: Number(l.discount_amount), provider: 'razorpay' }],
  );
  return true;
}

async function applyStatus(db: Queryable, link: WorkLink, g: GatewayLink): Promise<'paid' | 'closed' | 'open'> {
  if (g.status === 'paid') return (await markPaid(db, link.id, g.status)) ? 'paid' : 'open';
  if (g.status === 'expired' || g.status === 'cancelled') {
    await db.query(
      `update payment_links set status = $2, provider_status = $3, checked_at = now(), check_requested_at = null where id = $1 and status = 'created'`,
      [link.id, g.status === 'expired' ? 'expired' : 'cancelled', g.status],
    );
    return 'closed';
  }
  await db.query(
    `update payment_links set provider_status = $2, checked_at = now(), check_requested_at = null, check_after = $3 where id = $1`,
    [link.id, g.status, new Date(Date.now() + nextCheckDelayMs(link.created_at))],
  );
  return 'open';
}

/**
 * One pass for a workspace: create the Razorpay links still missing, then check the open ones
 * that are due (or that the customer just came back from).
 */
export async function runPaymentLinkWork(
  pool: Pool,
  vault: CredentialVault,
  provider: PaymentGatewayProvider,
  workspaceId: string,
  opts: { limit?: number; deadlineMs?: number; linkBase: string },
): Promise<PaymentWorkSummary> {
  const started = Date.now();
  const sum: PaymentWorkSummary = { created: 0, paid: 0, closed: 0, failed: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const loaded = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const links = await db.query<WorkLink>(
      `select l.id, l.gateway_id, l.provider_link_id, l.provider_ref, l.amount::text, l.currency, l.expires_at, l.created_at, l.provision_attempts,
              o.order_number, w.name as shop, c.first_name, c.phone_e164 as phone
         from payment_links l
         join orders o on o.id = l.order_id
         join workspaces w on w.id = l.workspace_id
         left join contacts c on c.id = l.contact_id
        where l.gateway_id is not null and l.status = 'created'
          and (l.expires_at is null or l.expires_at > now() - interval '1 hour')
          and ((l.provider_ref is null and l.provision_attempts < $2)
               or (l.provider_ref is not null and (l.check_requested_at is not null or l.check_after is null or l.check_after <= now())))
        order by l.check_requested_at nulls last, l.provider_ref nulls first, l.created_at
        limit $1`,
      [limit, MAX_PROVISION_ATTEMPTS],
    );
    if (!links.rows.length) return null;
    const gateways = new Map<string, GatewayKeys | null>();
    for (const gid of new Set(links.rows.map((l) => l.gateway_id))) {
      const g = await db.query<{ key_id: string; credential_id: string; status: string }>(
        `select key_id, credential_id, status from payment_gateways where id = $1`,
        [gid],
      );
      const row = g.rows[0];
      // A disconnected or failing gateway's links are left alone (its secret may be gone).
      if (!row || row.status !== 'active') {
        gateways.set(gid, null);
        continue;
      }
      const keySecret = await vault.use(db, workspaceId, row.credential_id, async (s) => s.toString('utf8')).catch(() => null);
      gateways.set(gid, keySecret ? { keyId: row.key_id, keySecret } : null);
    }
    return { links: links.rows, gateways };
  });
  if (!loaded) return sum;

  for (const link of loaded.links) {
    if (Date.now() - started > (opts.deadlineMs ?? 45_000)) break;
    const keys = loaded.gateways.get(link.gateway_id);
    if (!keys) continue;
    try {
      if (!link.provider_ref) {
        const g = await provider.createLink(keys, {
          referenceId: link.id,
          amount: Number(link.amount),
          currency: link.currency.trim() || 'INR',
          description: `${link.shop}: ${link.order_number ? `order ${link.order_number}` : 'your order'}`,
          expiresAt: link.expires_at ?? new Date(Date.now() + 24 * 3600_000),
          callbackUrl: `${opts.linkBase}/pay/${link.provider_link_id}`,
          customer: { name: link.first_name, phone: link.phone },
        });
        await withWorkspace(pool, sys(workspaceId), async (db) => {
          await db.query(
            `update payment_links set provider_ref = $2, provider_url = $3, provider_status = $4, last_error = null,
                    provision_attempts = provision_attempts + 1, check_after = $5 where id = $1`,
            [link.id, g.id, g.url, g.status, new Date(Date.now() + nextCheckDelayMs(link.created_at))],
          );
          if (g.status !== 'created') await applyStatus(db, link, g);
        });
        sum.created++;
        continue;
      }
      const g = await provider.fetchLink(keys, link.provider_ref);
      const outcome = await withWorkspace(pool, sys(workspaceId), (db) => applyStatus(db, link, g));
      if (outcome === 'paid') sum.paid++;
      if (outcome === 'closed') sum.closed++;
    } catch (err) {
      sum.failed++;
      const pe = err instanceof ProviderError ? err : null;
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        if (pe?.kind === 'auth_expired') {
          // The keys stopped working (regenerated or the account closed): stop until reconnected.
          await db.query(
            `update payment_gateways set status = 'error', last_error = $2, updated_at = now() where id = $1 and status = 'active'`,
            [link.gateway_id, 'Razorpay refused the API keys. Connect Razorpay again with a current key id and secret.'],
          );
          loaded.gateways.set(link.gateway_id, null);
          return;
        }
        const message = pe?.kind === 'bad_request' ? (pe.providerCode ?? 'Razorpay refused the link.') : 'Razorpay could not be reached; retrying.';
        if (!link.provider_ref) {
          const attempts = link.provision_attempts + 1;
          await db.query(
            `update payment_links set provision_attempts = $2, last_error = $3,
                    status = case when $2 >= $4 or $5 then 'cancelled' else status end,
                    check_after = now() + make_interval(mins => $2 * 2)
              where id = $1`,
            [link.id, attempts, message.slice(0, 300), MAX_PROVISION_ATTEMPTS, pe?.kind === 'bad_request'],
          );
        } else {
          await db.query(
            `update payment_links set last_error = $2, check_after = now() + interval '5 minutes', check_requested_at = null where id = $1`,
            [link.id, message.slice(0, 300)],
          );
        }
      });
    }
  }
  return sum;
}

/** After journeys ran: are there gateway links waiting to be created? (Then run the pass now.) */
export async function hasGatewayLinksToCreate(pool: Pool, workspaceId: string): Promise<boolean> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query(
      `select 1 from payment_links where gateway_id is not null and status = 'created' and provider_ref is null and provision_attempts < $1 limit 1`,
      [MAX_PROVISION_ATTEMPTS],
    );
    return Boolean(r.rowCount);
  });
}
