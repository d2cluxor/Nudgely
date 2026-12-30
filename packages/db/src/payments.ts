import { assertCan, chatRefundBlock, type WorkspaceRole } from '@nudgely/core';
import {
  GATEWAY_LABEL,
  ProviderError,
  cashfreeMode,
  payuKeyValid,
  razorpayMode,
  type GatewayKeys,
  type GatewayLink,
  type GatewayName,
  type GatewayRefund,
  type PaymentGatewayProvider,
} from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Payment gateway (BUILD-PLAN step 5): real COD-to-prepaid links through the merchant's own
 * Razorpay, Cashfree or PayU account (one at a time), and refunds through the same gateway.
 *
 * - Connect: the key id and secret are checked with one API call, then the secret goes into the
 *   credential vault. One live gateway per workspace; connecting again replaces it.
 * - Links: the journey runner writes the payment_links row (our token, our short URL) and the
 *   WhatsApp message goes out at once. `runPaymentLinkWork` then creates the Razorpay link
 *   (reference_id = our link id) and the pay page redirects to it.
 * - Payment: polled, quickly at first and then less often, and at once when the customer comes
 *   back from Razorpay. A paid link raises `payment_link.paid`, the same event the test page
 *   raises, so the journey, the order and Shopify's "mark as paid" follow as before.
 * - Refunds: an owner or admin refunds a paid link in full or in part. The refund row's id goes
 *   to the gateway as its idempotency key / refund reference; the worker sends what the web
 *   request could not and polls pending refunds until processed or failed.
 * - Gateway calls never run inside a database transaction.
 */
export class PaymentError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'rejected' | 'conflict',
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
  provider: GatewayName;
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
  /** Refunded or being refunded (failed refunds do not count), in paise. */
  refundedPaise: number;
  /** What can still be refunded, in paise (0 for test links and unpaid links). */
  refundablePaise: number;
  refunds: PaymentRefundRow[];
}

export interface PaymentRefundRow {
  id: string;
  amountPaise: number;
  status: 'pending' | 'processed' | 'failed';
  reason: string | null;
  lastError: string | null;
  createdAt: Date;
  processedAt: Date | null;
}

/** One adapter, or one per gateway (the worker handles links from any brand's gateway). */
export type GatewayProviders = PaymentGatewayProvider | Partial<Record<GatewayName, PaymentGatewayProvider>>;

function pickProvider(p: GatewayProviders, name: GatewayName): PaymentGatewayProvider | undefined {
  if ('createLink' in p && typeof p.createLink === 'function') {
    const one = p as PaymentGatewayProvider;
    return one.provider === name ? one : undefined;
  }
  return (p as Partial<Record<GatewayName, PaymentGatewayProvider>>)[name];
}

const label = (p: string) => GATEWAY_LABEL[p as GatewayName] ?? 'The gateway';

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>, target = 'payment_gateways') {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $6, $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after, target],
  );
}

async function liveGateway(db: Queryable) {
  const r = await db.query<{ id: string; provider: GatewayName; mode: 'test' | 'live'; key_id: string; credential_id: string; status: 'active' | 'error'; last_error: string | null; connected_at: Date }>(
    `select id, provider, mode, key_id, credential_id, status, last_error, connected_at from payment_gateways
      where status <> 'disconnected' order by connected_at desc limit 1`,
  );
  return r.rows[0];
}

export async function getPaymentGateway(pool: Pool, actor: Actor): Promise<PaymentGatewayView | null> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await liveGateway(db);
    return g ? { id: g.id, provider: g.provider, mode: g.mode, keyId: g.key_id, status: g.status, lastError: g.last_error, connectedAt: g.connected_at } : null;
  });
}

async function retire(db: Queryable, vault: CredentialVault, actor: Actor, reason: string) {
  const g = await liveGateway(db);
  if (!g) return null;
  await db.query(`update payment_gateways set status = 'disconnected', disconnected_at = now(), updated_at = now() where id = $1`, [g.id]);
  await vault.revoke(db, g.credential_id);
  await audit(db, actor, 'payment_gateway.disconnected', g.id, { provider: g.provider, key_id: g.key_id, reason });
  return g;
}

export interface ConnectGatewayInput {
  provider: GatewayName;
  keyId: string;
  keySecret: string;
  /** PayU only: its keys do not say whether they are test or live keys. */
  mode?: 'test' | 'live';
}

function checkKeys(input: ConnectGatewayInput): { keyId: string; keySecret: string; mode: 'test' | 'live' } {
  const keyId = input.keyId.trim();
  const keySecret = input.keySecret.trim();
  const secretOk = keySecret.length >= 6 && keySecret.length <= 200 && !/\s/.test(keySecret);
  if (input.provider === 'razorpay') {
    const mode = razorpayMode(keyId);
    if (!mode) throw new PaymentError('invalid', 'The key id starts with rzp_test_ or rzp_live_. Copy it from Razorpay: Account & Settings → API keys.');
    if (!secretOk || keySecret.length < 8 || keySecret.length > 128) throw new PaymentError('invalid', 'Paste the key secret exactly as Razorpay showed it.');
    return { keyId, keySecret, mode };
  }
  if (input.provider === 'cashfree') {
    const mode = cashfreeMode(keyId, keySecret);
    if (!mode) throw new PaymentError('invalid', 'Paste the App ID from Cashfree: Developers → API keys. Sandbox (test) app ids start with TEST.');
    if (!secretOk) throw new PaymentError('invalid', 'Paste the secret key exactly as Cashfree showed it.');
    return { keyId, keySecret, mode };
  }
  if (input.provider === 'payu') {
    if (!payuKeyValid(keyId)) throw new PaymentError('invalid', 'Paste the merchant key from PayU: Dashboard → Developers → API keys (letters and digits only).');
    if (!secretOk) throw new PaymentError('invalid', 'Paste the salt exactly as PayU showed it.');
    if (input.mode !== 'test' && input.mode !== 'live') throw new PaymentError('invalid', 'Choose whether these are PayU test keys or live keys.');
    return { keyId, keySecret, mode: input.mode };
  }
  throw new PaymentError('invalid', 'Choose Razorpay, Cashfree or PayU.');
}

/** Checks the keys with the gateway, then stores them. Replaces an earlier gateway (any kind). */
export async function connectPaymentGateway(
  pool: Pool,
  vault: CredentialVault,
  gateway: PaymentGatewayProvider,
  actor: Actor,
  input: ConnectGatewayInput,
): Promise<PaymentGatewayView> {
  assertCan(actor.role, 'channels.manage');
  const { keyId, keySecret, mode } = checkKeys(input);
  const provider = input.provider;
  if (gateway.provider !== provider) throw new Error('connectPaymentGateway: wrong adapter');
  const name = GATEWAY_LABEL[provider];
  try {
    await gateway.verifyKeys({ keyId, keySecret, mode });
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'auth_expired')
      throw new PaymentError('rejected', `${name} did not accept these keys. Check both and try again; a regenerated key replaces the old secret.`);
    if (err instanceof ProviderError)
      throw new PaymentError('rejected', `${name} could not be reached just now. Try again in a minute.`);
    throw err;
  }
  return withWorkspace(pool, ctx(actor), async (db) => {
    await retire(db, vault, actor, 'replaced');
    const cred = await vault.store(db, actor.workspaceId, { provider, purpose: 'api_key_secret', secret: keySecret });
    const r = await db.query<{ id: string; connected_at: Date }>(
      `insert into payment_gateways (workspace_id, provider, mode, key_id, credential_id, connected_by)
       values ($1, $2, $3, $4, $5, $6) returning id, connected_at`,
      [actor.workspaceId, provider, mode, keyId, cred.id, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'payment_gateway.connected', id, { provider, mode, key_id: keyId });
    return { id, provider, mode, keyId, status: 'active', lastError: null, connectedAt: r.rows[0]!.connected_at };
  });
}

/** Checks the keys with Razorpay, then stores them. Replaces an earlier gateway. */
export async function connectRazorpay(
  pool: Pool,
  vault: CredentialVault,
  gateway: PaymentGatewayProvider,
  actor: Actor,
  input: { keyId: string; keySecret: string },
): Promise<PaymentGatewayView> {
  return connectPaymentGateway(pool, vault, gateway, actor, { provider: 'razorpay', ...input });
}

/** New links go back to the test provider. Links already sent keep working until they end. */
export async function disconnectPaymentGateway(pool: Pool, vault: CredentialVault, actor: Actor): Promise<boolean> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => Boolean(await retire(db, vault, actor, 'disconnected')));
}

const toPaiseInt = (n: string | number) => Math.round(Number(n) * 100);

export async function recentPaymentLinks(pool: Pool, actor: Actor, limit = 20): Promise<PaymentLinkRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; order_number: string | null; amount: string; discount_amount: string; provider: string; test_mode: boolean; status: PaymentLinkRow['status']; ready: boolean; last_error: string | null; created_at: Date; paid_at: Date | null; gateway_id: string | null }>(
      `select l.id, o.order_number, l.amount::text, l.discount_amount::text, l.provider::text, l.test_mode, l.status,
              (l.provider = 'test' or l.provider_url is not null) as ready, l.last_error, l.created_at, l.paid_at, l.gateway_id
         from payment_links l join orders o on o.id = l.order_id
        order by l.created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    const ids = r.rows.map((x) => x.id);
    const refunds = ids.length
      ? (
          await db.query<{ id: string; payment_link_id: string; amount: string; status: PaymentRefundRow['status']; reason: string | null; last_error: string | null; created_at: Date; processed_at: Date | null }>(
            `select id, payment_link_id, amount::text, status, reason, last_error, created_at, processed_at
               from payment_refunds where payment_link_id = any($1::uuid[]) order by created_at`,
            [ids],
          )
        ).rows
      : [];
    return r.rows.map((x) => {
      const mine = refunds
        .filter((f) => f.payment_link_id === x.id)
        .map((f) => ({ id: f.id, amountPaise: toPaiseInt(f.amount), status: f.status, reason: f.reason, lastError: f.last_error, createdAt: f.created_at, processedAt: f.processed_at }));
      const refundedPaise = mine.filter((f) => f.status !== 'failed').reduce((a, f) => a + f.amountPaise, 0);
      const refundable = x.status === 'paid' && x.provider !== 'test' && x.gateway_id ? Math.max(toPaiseInt(x.amount) - refundedPaise, 0) : 0;
      return {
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
        refundedPaise,
        refundablePaise: refundable,
        refunds: mine,
      };
    });
  });
}

/** For the journey runner: the gateway new links go through, or null for test links. */
export async function activeGatewayFor(db: Queryable): Promise<{ id: string; provider: GatewayName; mode: 'test' | 'live' } | null> {
  const r = await db.query<{ id: string; provider: GatewayName; mode: 'test' | 'live' }>(
    `select id, provider, mode from payment_gateways where status = 'active' order by connected_at desc limit 1`,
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
  provider: GatewayName;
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

interface GatewayUse {
  provider: GatewayName;
  keys: GatewayKeys;
}

/** How long until the next payment check: often while the customer is likely paying. */
export function nextCheckDelayMs(createdAt: Date, now = Date.now()): number {
  const age = now - createdAt.getTime();
  if (age < 30 * 60_000) return 60_000;
  if (age < 3 * 3600_000) return 5 * 60_000;
  if (age < 24 * 3600_000) return 15 * 60_000;
  return 30 * 60_000;
}

/** Refunds take days at the bank: check often at first, then a few times a day. */
export function nextRefundCheckDelayMs(createdAt: Date, now = Date.now()): number {
  const age = now - createdAt.getTime();
  if (age < 3600_000) return 5 * 60_000;
  if (age < 24 * 3600_000) return 30 * 60_000;
  return 3 * 3600_000;
}

const MAX_PROVISION_ATTEMPTS = 5;
const MAX_REFUND_ATTEMPTS = 5;

export interface PaymentWorkSummary {
  created: number;
  paid: number;
  closed: number;
  failed: number;
  refundsSent: number;
  refundsDone: number;
  refundsFailed: number;
}

async function markPaid(db: Queryable, link: WorkLink, g: GatewayLink): Promise<boolean> {
  const r = await db.query<{ workspace_id: string; order_id: string; contact_id: string | null; journey_enrollment_id: string | null; amount: string; discount_amount: string }>(
    `update payment_links set status = 'paid', paid_at = now(), provider_status = $2, checked_at = now(), check_requested_at = null,
            provider_payment_ref = coalesce($3, provider_payment_ref)
      where id = $1 and status in ('created', 'expired')
      returning workspace_id, order_id, contact_id, journey_enrollment_id, amount::text, discount_amount::text`,
    [link.id, g.status, g.paymentRef ?? null],
  );
  const l = r.rows[0];
  if (!l) return false;
  await db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
     values ($1, 'payment_link.paid', 'order', $2, $3, $4)`,
    [l.workspace_id, l.order_id, l.contact_id, { payment_link_id: link.id, enrollment_id: l.journey_enrollment_id, amount: Number(l.amount), discount: Number(l.discount_amount), provider: link.provider }],
  );
  return true;
}

async function applyStatus(db: Queryable, link: WorkLink, g: GatewayLink): Promise<'paid' | 'closed' | 'open'> {
  if (g.status === 'paid') return (await markPaid(db, link, g)) ? 'paid' : 'open';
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

/** The keys of one gateway row, or null when it is disconnected, failing or its secret is gone. */
async function gatewayKeys(db: Queryable, vault: CredentialVault, workspaceId: string, gatewayId: string): Promise<GatewayUse | null> {
  const g = await db.query<{ provider: GatewayName; mode: 'test' | 'live'; key_id: string; credential_id: string; status: string }>(
    `select provider, mode, key_id, credential_id, status from payment_gateways where id = $1`,
    [gatewayId],
  );
  const row = g.rows[0];
  if (!row || row.status !== 'active') return null;
  const keySecret = await vault.use(db, workspaceId, row.credential_id, async (s) => s.toString('utf8')).catch(() => null);
  return keySecret ? { provider: row.provider, keys: { keyId: row.key_id, keySecret, mode: row.mode } } : null;
}

async function gatewayRefused(db: Queryable, gatewayId: string, provider: string) {
  // The keys stopped working (regenerated or the account closed): stop until reconnected.
  const name = label(provider);
  await db.query(
    `update payment_gateways set status = 'error', last_error = $2, updated_at = now() where id = $1 and status = 'active'`,
    [gatewayId, `${name} refused the API keys. Connect ${name} again with a current key id and secret.`],
  );
}

/**
 * One pass for a workspace: create the gateway links still missing, check the open ones that
 * are due (or that the customer just came back from), then send and check refunds.
 */
export async function runPaymentLinkWork(
  pool: Pool,
  vault: CredentialVault,
  providers: GatewayProviders,
  workspaceId: string,
  opts: { limit?: number; deadlineMs?: number; linkBase: string },
): Promise<PaymentWorkSummary> {
  const started = Date.now();
  const deadline = opts.deadlineMs ?? 45_000;
  const sum: PaymentWorkSummary = { created: 0, paid: 0, closed: 0, failed: 0, refundsSent: 0, refundsDone: 0, refundsFailed: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const loaded = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const links = await db.query<WorkLink>(
      `select l.id, l.gateway_id, l.provider::text as provider, l.provider_link_id, l.provider_ref, l.amount::text, l.currency, l.expires_at, l.created_at, l.provision_attempts,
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
    const gateways = new Map<string, GatewayUse | null>();
    for (const gid of new Set(links.rows.map((l) => l.gateway_id))) gateways.set(gid, await gatewayKeys(db, vault, workspaceId, gid));
    return { links: links.rows, gateways };
  });

  for (const link of loaded.links) {
    if (Date.now() - started > deadline) break;
    const gw = loaded.gateways.get(link.gateway_id);
    const provider = gw ? pickProvider(providers, gw.provider) : undefined;
    if (!gw || !provider) continue;
    const keys = gw.keys;
    const name = label(gw.provider);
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
          await gatewayRefused(db, link.gateway_id, gw.provider);
          loaded.gateways.set(link.gateway_id, null);
          return;
        }
        const message = pe?.kind === 'bad_request' ? (pe.providerCode ?? `${name} refused the link.`) : `${name} could not be reached; retrying.`;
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

  // Refunds: send the ones the web request could not, then check pending ones that are due.
  const refunds = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<{ id: string }>(
        `select id from payment_refunds
          where status = 'pending' and created_at > now() - interval '30 days'
            and (check_after is null or check_after <= now())
            and (provider_refund_id is not null or attempts < $2)
          order by check_after nulls first, created_at limit $1`,
        [limit, MAX_REFUND_ATTEMPTS],
      )
    ).rows,
  );
  for (const r of refunds) {
    if (Date.now() - started > deadline) break;
    const outcome = await advanceRefund(pool, vault, providers, workspaceId, r.id);
    if (outcome === 'sent') sum.refundsSent++;
    if (outcome === 'processed') sum.refundsDone++;
    if (outcome === 'failed') sum.refundsFailed++;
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

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------
export interface RefundInput {
  linkId: string;
  /** In paise; at most what was paid minus what is already refunded or being refunded. */
  amountPaise: number;
  reason?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An owner or admin refunds a paid link, fully or partly. The refund is recorded (and audited)
 * first, then sent to the gateway at once; if the gateway cannot be reached the worker retries.
 */
export async function requestRefund(
  pool: Pool,
  vault: CredentialVault,
  providers: GatewayProviders,
  actor: Actor,
  input: RefundInput,
): Promise<PaymentRefundRow> {
  assertCan(actor.role, 'channels.manage');
  if (actor.role !== 'owner' && actor.role !== 'admin') throw new PaymentError('invalid', 'Only owners and admins can refund payments.');
  if (!UUID_RE.test(input.linkId)) throw new PaymentError('not_found', 'That payment was not found.');
  const amountPaise = Number(input.amountPaise);
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 100)
    throw new PaymentError('invalid', 'Refund at least ₹1, in rupees and paise (for example 249.50).');
  const reason = input.reason?.trim().slice(0, 200) || null;

  const refund = await withWorkspace(pool, ctx(actor), async (db) => {
    // Locking the link makes two refunds at the same moment wait for each other.
    const l = (
      await db.query<{ id: string; status: string; provider: string; gateway_id: string | null; amount: string; test_mode: boolean }>(
        `select id, status, provider::text, gateway_id, amount::text, test_mode from payment_links where id = $1 for update`,
        [input.linkId],
      )
    ).rows[0];
    if (!l) throw new PaymentError('not_found', 'That payment was not found.');
    if (l.provider === 'test' || !l.gateway_id) throw new PaymentError('invalid', 'This was a test link: no money was taken, so there is nothing to refund.');
    if (l.status !== 'paid') throw new PaymentError('invalid', 'Only paid links can be refunded.');
    const done = (
      await db.query<{ n: string }>(`select coalesce(sum(amount), 0)::text as n from payment_refunds where payment_link_id = $1 and status <> 'failed'`, [l.id])
    ).rows[0]!;
    const left = toPaiseInt(l.amount) - toPaiseInt(done.n);
    if (left <= 0) throw new PaymentError('conflict', 'This payment is already fully refunded.');
    if (amountPaise > left) throw new PaymentError('invalid', `You can refund at most ₹${(left / 100).toFixed(2)} on this payment.`);
    // The link's own gateway, or the same account connected again.
    const g = (
      await db.query<{ id: string }>(
        `select g.id from payment_gateways g, payment_gateways orig
          where orig.id = $1 and g.status = 'active' and g.provider = orig.provider and g.key_id = orig.key_id
          order by (g.id = orig.id) desc, g.connected_at desc limit 1`,
        [l.gateway_id],
      )
    ).rows[0];
    if (!g) throw new PaymentError('invalid', `Connect ${label(l.provider)} again with the same account to refund this payment.`);
    const r = await db.query<{ id: string; created_at: Date }>(
      `insert into payment_refunds (workspace_id, payment_link_id, gateway_id, provider, amount, reason, test_mode, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, created_at`,
      [actor.workspaceId, l.id, g.id, l.provider, (amountPaise / 100).toFixed(2), reason, l.test_mode, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'payment.refund_requested', id, { payment_link_id: l.id, provider: l.provider, amount_paise: amountPaise, reason, test_mode: l.test_mode }, 'payment_refunds');
    return { id, createdAt: r.rows[0]!.created_at };
  });

  await advanceRefund(pool, vault, providers, actor.workspaceId, refund.id);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = (
      await db.query<{ id: string; amount: string; status: PaymentRefundRow['status']; reason: string | null; last_error: string | null; created_at: Date; processed_at: Date | null }>(
        `select id, amount::text, status, reason, last_error, created_at, processed_at from payment_refunds where id = $1`,
        [refund.id],
      )
    ).rows[0]!;
    return { id: r.id, amountPaise: toPaiseInt(r.amount), status: r.status, reason: r.reason, lastError: r.last_error, createdAt: r.created_at, processedAt: r.processed_at };
  });
}

interface RefundWork {
  id: string;
  gateway_id: string;
  provider: GatewayName;
  amount: string;
  reason: string | null;
  attempts: number;
  provider_refund_id: string | null;
  created_at: Date;
  link_id: string;
  link_ref: string | null;
  payment_ref: string | null;
}

/**
 * Sends one refund to the gateway, or asks about one already sent. Gateway calls happen outside
 * any transaction; the row is updated afterwards.
 */
async function advanceRefund(
  pool: Pool,
  vault: CredentialVault,
  providers: GatewayProviders,
  workspaceId: string,
  refundId: string,
): Promise<'sent' | 'processed' | 'failed' | 'pending' | 'skipped'> {
  const loaded = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = (
      await db.query<RefundWork>(
        `select f.id, f.gateway_id, f.provider, f.amount::text, f.reason, f.attempts, f.provider_refund_id, f.created_at,
                coalesce(l.id, w.id) as link_id, l.provider_ref as link_ref, coalesce(l.provider_payment_ref, w.pg_transaction_id) as payment_ref
           from payment_refunds f
           left join payment_links l on l.id = f.payment_link_id
           left join wa_payment_requests w on w.id = f.wa_payment_request_id
          where f.id = $1 and f.status = 'pending'`,
        [refundId],
      )
    ).rows[0];
    if (!r) return null;
    return { r, gw: await gatewayKeys(db, vault, workspaceId, r.gateway_id) };
  });
  if (!loaded) return 'skipped';
  const { r, gw } = loaded;
  const provider = gw ? pickProvider(providers, gw.provider) : undefined;
  const name = label(r.provider);
  if (!gw || !provider) return 'skipped';
  if (!provider.createRefund || !provider.fetchRefund) {
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(`update payment_refunds set status = 'failed', last_error = $2, updated_at = now() where id = $1`, [r.id, `Refunds through ${name} are not available.`]),
    );
    return 'failed';
  }

  const apply = async (g: GatewayRefund, sent: boolean) => {
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(
        `update payment_refunds set provider_refund_id = $2, status = $3, provider_status = $4, last_error = null,
                attempts = attempts + $5, check_after = $6, updated_at = now(),
                processed_at = case when $3 = 'processed' then coalesce(processed_at, now()) else processed_at end
          where id = $1 and status = 'pending'`,
        [r.id, g.id, g.status, g.providerStatus?.slice(0, 60) ?? null, sent ? 1 : 0, new Date(Date.now() + nextRefundCheckDelayMs(r.created_at))],
      ),
    );
  };

  try {
    if (r.provider_refund_id) {
      const g = await provider.fetchRefund(gw.keys, { paymentRef: r.payment_ref ?? '', refundId: r.id, providerRefundId: r.provider_refund_id });
      await apply(g, false);
      return g.status === 'pending' ? 'pending' : g.status;
    }
    let paymentRef = r.payment_ref;
    // (An in-chat payment, G12, has no link: its payment id came from WhatsApp's payment status.)
    if (!paymentRef && r.link_ref) {
      // Paid before we kept the payment reference: ask the gateway for it once.
      paymentRef = (await provider.fetchLink(gw.keys, r.link_ref)).paymentRef ?? null;
      if (paymentRef)
        await withWorkspace(pool, sys(workspaceId), (db) =>
          db.query(`update payment_links set provider_payment_ref = $2 where id = $1 and provider_payment_ref is null`, [r.link_id, paymentRef]),
        );
    }
    if (!paymentRef) throw new ProviderError('bad_request', false, `${name} has no payment for this link to refund.`);
    const g = await provider.createRefund(gw.keys, { paymentRef, refundId: r.id, amount: Number(r.amount), note: r.reason });
    await apply(g, true);
    return g.status === 'pending' ? 'sent' : g.status;
  } catch (err) {
    const pe = err instanceof ProviderError ? err : null;
    return withWorkspace(pool, sys(workspaceId), async (db) => {
      if (pe?.kind === 'auth_expired') {
        await gatewayRefused(db, r.gateway_id, r.provider);
        await db.query(`update payment_refunds set last_error = $2, updated_at = now() where id = $1`, [r.id, `${name} refused the API keys; connect it again to finish this refund.`]);
        return 'pending' as const;
      }
      const attempts = r.attempts + 1;
      // A refusal is final (for example "refund amount exceeds"); an outage is retried.
      // Once the gateway has the refund, only the gateway can say it failed: keep asking.
      const final = !r.provider_refund_id && (pe?.kind === 'bad_request' || attempts >= MAX_REFUND_ATTEMPTS);
      const message = pe?.kind === 'bad_request' ? (pe.providerCode ?? `${name} refused the refund.`) : `${name} could not be reached; retrying.`;
      await db.query(
        `update payment_refunds set attempts = attempts + $5, last_error = $2, updated_at = now(),
                status = case when $3 then 'failed' else status end,
                check_after = now() + make_interval(mins => $4)
          where id = $1 and status = 'pending'`,
        [r.id, message.slice(0, 300), final, Math.min(attempts * 2, 60), r.provider_refund_id ? 0 : 1],
      );
      return final ? ('failed' as const) : ('pending' as const);
    });
  }
}

// ---------------------------------------------------------------------------
// G12: refunds of payments taken inside WhatsApp (Meta Payments API India)
// ---------------------------------------------------------------------------

export interface ChatRefundInput {
  requestId: string;
  amountPaise: number;
  reason?: string | null;
}

/**
 * An owner or admin refunds an in-chat payment through the brand's connected gateway (E1), when
 * that gateway (Razorpay or PayU) took the payment: the refund is made against the gateway payment
 * id WhatsApp reported (pg_transaction_id), with the same idempotency and retries as link refunds.
 * BillDesk, Zaakpay and UPI payments are refunded from the brand's own dashboard.
 */
export async function requestChatPaymentRefund(
  pool: Pool,
  vault: CredentialVault,
  providers: GatewayProviders,
  actor: Actor,
  input: ChatRefundInput,
): Promise<PaymentRefundRow> {
  assertCan(actor.role, 'channels.manage');
  if (actor.role !== 'owner' && actor.role !== 'admin') throw new PaymentError('invalid', 'Only owners and admins can refund payments.');
  if (!UUID_RE.test(input.requestId)) throw new PaymentError('not_found', 'That payment was not found.');
  const amountPaise = Number(input.amountPaise);
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 100)
    throw new PaymentError('invalid', 'Refund at least ₹1, in rupees and paise (for example 249.50).');
  const reason = input.reason?.trim().slice(0, 200) || null;
  const refund = await withWorkspace(pool, ctx(actor), async (db) => {
    const w = (
      await db.query<{ id: string; status: string; provider: string; pg_transaction_id: string | null; total_paise: string; account_provider: string }>(
        `select r.id, r.status, r.provider, r.pg_transaction_id, r.total_paise::text, a.provider as account_provider
           from wa_payment_requests r join channel_accounts a on a.id = r.channel_account_id where r.id = $1 for update of r`,
        [input.requestId],
      )
    ).rows[0];
    if (!w) throw new PaymentError('not_found', 'That payment was not found.');
    const gw = (
      await db.query<{ id: string; provider: string; mode: 'test' | 'live' }>(
        `select id, provider, mode from payment_gateways where status = 'active' order by connected_at desc limit 1`,
      )
    ).rows[0];
    const block = chatRefundBlock({
      provider: w.provider,
      status: w.status,
      pgTransactionId: w.pg_transaction_id,
      connectedGateway: gw?.provider ?? null,
      sandbox: w.account_provider === 'sandbox',
    });
    if (block) throw new PaymentError('invalid', block);
    const done = (
      await db.query<{ n: string }>(`select coalesce(sum(amount), 0)::text as n from payment_refunds where wa_payment_request_id = $1 and status <> 'failed'`, [w.id])
    ).rows[0]!;
    const left = Number(w.total_paise) - toPaiseInt(done.n);
    if (left <= 0) throw new PaymentError('conflict', 'This payment is already fully refunded.');
    if (amountPaise > left) throw new PaymentError('invalid', `You can refund at most ₹${(left / 100).toFixed(2)} on this payment.`);
    const r = await db.query<{ id: string }>(
      `insert into payment_refunds (workspace_id, wa_payment_request_id, gateway_id, provider, amount, reason, test_mode, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [actor.workspaceId, w.id, gw!.id, w.provider, (amountPaise / 100).toFixed(2), reason, gw!.mode === 'test', actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'payment.refund_requested', id, { wa_payment_request_id: w.id, provider: w.provider, amount_paise: amountPaise, reason }, 'payment_refunds');
    return { id };
  });
  await advanceRefund(pool, vault, providers, actor.workspaceId, refund.id);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = (
      await db.query<{ id: string; amount: string; status: PaymentRefundRow['status']; reason: string | null; last_error: string | null; created_at: Date; processed_at: Date | null }>(
        `select id, amount::text, status, reason, last_error, created_at, processed_at from payment_refunds where id = $1`,
        [refund.id],
      )
    ).rows[0]!;
    return { id: r.id, amountPaise: toPaiseInt(r.amount), status: r.status, reason: r.reason, lastError: r.last_error, createdAt: r.created_at, processedAt: r.processed_at };
  });
}
