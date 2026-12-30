import { randomBytes } from 'node:crypto';
import {
  assertCan,
  batches,
  describePool,
  discountCreateInput,
  DiscountPoolInputError,
  generateCodes,
  orderDiscountCodes,
  parsePoolSpec,
  poolUsable,
  POOL_LIMITS,
  topUpCount,
  type DiscountCodeProvider,
  type DiscountPoolSpec,
  type PoolState,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Unique discount codes (G2). A pool is one Shopify discount with many single-use codes; this
 * module keeps the pool in Postgres, hands one code to each contact (the same contact and pool
 * always get the same code), fills the pool through Shopify in the worker, and marks codes
 * redeemed from orders.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class DiscountPoolError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'no_store',
    message: string,
  ) {
    super(message);
    this.name = 'DiscountPoolError';
  }
}

export interface DiscountPoolSummary {
  id: string;
  name: string;
  title: string;
  prefix: string;
  description: string;
  status: PoolState;
  sandbox: boolean;
  lastError: string | null;
  startsAt: Date;
  endsAt: Date | null;
  targetSize: number;
  lowWater: number;
  createdAt: Date;
  codes: { free: number; pending: number; failed: number; issued: number; redeemed: number };
  revenue: number;
}

interface PoolRow {
  id: string;
  name: string;
  title: string;
  prefix: string;
  value_type: DiscountPoolSpec['valueType'];
  value: string;
  min_subtotal: string | null;
  applies_to: 'all' | 'collections';
  collection_ids: string[];
  once_per_customer: boolean;
  starts_at: Date;
  ends_at: Date | null;
  target_size: number;
  low_water: number;
  status: PoolState;
  sandbox: boolean;
  external_discount_id: string | null;
  last_error: string | null;
  store_id: string | null;
  created_at: Date;
}

const POOL_COLS = `p.id, p.name, p.title, p.prefix, p.value_type, p.value::text, p.min_subtotal::text, p.applies_to, p.collection_ids,
  p.once_per_customer, p.starts_at, p.ends_at, p.target_size, p.low_water, p.status, p.sandbox, p.external_discount_id,
  p.last_error, p.store_id, p.created_at`;

function specOf(r: PoolRow): DiscountPoolSpec {
  return {
    name: r.name,
    title: r.title,
    prefix: r.prefix,
    valueType: r.value_type,
    value: Number(r.value),
    minSubtotal: r.min_subtotal == null ? null : Number(r.min_subtotal),
    appliesTo: r.applies_to,
    collectionIds: r.collection_ids,
    oncePerCustomer: r.once_per_customer,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    targetSize: r.target_size,
    lowWater: r.low_water,
  };
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'discount_pools', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

async function summaries(db: Queryable, where: string, params: unknown[]): Promise<DiscountPoolSummary[]> {
  const r = await db.query<PoolRow & { free: number; pending: number; failed: number; issued: number; redeemed: number; revenue: string }>(
    `select ${POOL_COLS},
            coalesce(c.free, 0)::int as free, coalesce(c.pending, 0)::int as pending, coalesce(c.failed, 0)::int as failed,
            coalesce(c.issued, 0)::int as issued, coalesce(c.redeemed, 0)::int as redeemed, coalesce(c.revenue, 0)::text as revenue
       from discount_pools p
       left join lateral (
         select count(*) filter (where status = 'available' and contact_id is null) as free,
                count(*) filter (where status = 'pending') as pending,
                count(*) filter (where status = 'failed') as failed,
                count(*) filter (where assigned_at is not null) as issued,
                count(*) filter (where redeemed_order_id is not null) as redeemed,
                sum(redeemed_total) as revenue
           from discount_codes d where d.pool_id = p.id) c on true
      ${where}
      order by p.created_at desc`,
    params,
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    title: x.title,
    prefix: x.prefix,
    description: describePool(specOf(x)),
    status: x.status,
    sandbox: x.sandbox,
    lastError: x.last_error,
    startsAt: x.starts_at,
    endsAt: x.ends_at,
    targetSize: x.target_size,
    lowWater: x.low_water,
    createdAt: x.created_at,
    codes: { free: x.free, pending: x.pending, failed: x.failed, issued: x.issued, redeemed: x.redeemed },
    revenue: Number(x.revenue),
  }));
}

/** Every code pool with its counts (issued, redeemed, revenue). */
export async function listDiscountPools(pool: Pool, actor: Actor): Promise<DiscountPoolSummary[]> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), (db) => summaries(db, '', []));
}

/** Pools a campaign or journey step can use (not ended, not failed). */
export async function usableDiscountPools(pool: Pool, actor: Actor): Promise<Array<{ id: string; name: string; description: string; status: PoolState }>> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<PoolRow>(`select ${POOL_COLS} from discount_pools p where p.status in ('creating', 'active', 'paused') order by p.created_at desc limit 100`);
    return r.rows.map((x) => ({ id: x.id, name: x.name, description: describePool(specOf(x)), status: x.status }));
  });
}

export interface DiscountPoolReport extends DiscountPoolSummary {
  /** Codes issued and redeemed per campaign or journey. */
  bySource: Array<{ sourceType: string; sourceId: string | null; name: string | null; issued: number; redeemed: number; revenue: number }>;
  recent: Array<{ code: string; contactId: string | null; assignedAt: Date | null; redeemedAt: Date | null; orderNumber: string | null; total: number | null }>;
}

export async function getDiscountPool(pool: Pool, actor: Actor, id: string): Promise<DiscountPoolReport> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) throw new DiscountPoolError('not_found', 'Code pool not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const [s] = await summaries(db, 'where p.id = $1', [id]);
    if (!s) throw new DiscountPoolError('not_found', 'Code pool not found.');
    const by = await db.query<{ source_type: string | null; source_id: string | null; name: string | null; issued: number; redeemed: number; revenue: string }>(
      `select d.source_type, d.source_id,
              coalesce((select c.name from campaigns c where c.id = d.source_id), (select j.name from journeys j where j.id = d.source_id)) as name,
              count(*)::int as issued, count(d.redeemed_order_id)::int as redeemed, coalesce(sum(d.redeemed_total), 0)::text as revenue
         from discount_codes d where d.pool_id = $1 and d.assigned_at is not null
        group by d.source_type, d.source_id order by count(*) desc limit 50`,
      [id],
    );
    const recent = await db.query<{ code: string; contact_id: string | null; assigned_at: Date | null; redeemed_at: Date | null; order_number: string | null; total: string | null }>(
      `select d.code, d.contact_id, d.assigned_at, d.redeemed_at, o.order_number, d.redeemed_total::text as total
         from discount_codes d left join orders o on o.id = d.redeemed_order_id
        where d.pool_id = $1 and (d.assigned_at is not null or d.redeemed_at is not null)
        order by coalesce(d.redeemed_at, d.assigned_at) desc limit 50`,
      [id],
    );
    return {
      ...s,
      bySource: by.rows.map((x) => ({ sourceType: x.source_type ?? 'other', sourceId: x.source_id, name: x.name, issued: x.issued, redeemed: x.redeemed, revenue: Number(x.revenue) })),
      recent: recent.rows.map((x) => ({ code: x.code, contactId: x.contact_id, assignedAt: x.assigned_at, redeemedAt: x.redeemed_at, orderNumber: x.order_number, total: x.total == null ? null : Number(x.total) })),
    };
  });
}

/**
 * New pool: saved now, created in Shopify by the worker within a minute. Needs a connected
 * store; on the test store codes are made locally (sandbox).
 */
export async function createDiscountPool(pool: Pool, actor: Actor, raw: Record<string, unknown>): Promise<{ id: string }> {
  assertCan(actor.role, 'campaigns.write');
  let spec: DiscountPoolSpec;
  try {
    spec = parsePoolSpec(raw);
  } catch (e) {
    if (e instanceof DiscountPoolInputError) throw new DiscountPoolError('invalid', e.message);
    throw e;
  }
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await db.query<{ id: string; test: boolean; credential_id: string | null }>(
      `select id, external_shop_id like 'test:%' as test, credential_id from stores
        where platform = 'shopify' and uninstalled_at is null and status in ('active', 'error')
        order by created_at desc limit 1`,
    );
    const store = s.rows[0];
    if (!store) throw new DiscountPoolError('no_store', 'Connect your Shopify store first: codes are created in Shopify.');
    const r = await db.query<{ id: string }>(
      `insert into discount_pools (workspace_id, store_id, name, title, prefix, value_type, value, min_subtotal, applies_to, collection_ids,
                                   once_per_customer, starts_at, ends_at, target_size, low_water, sandbox, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) returning id`,
      [actor.workspaceId, store.id, spec.name, spec.title, spec.prefix, spec.valueType, spec.value, spec.minSubtotal, spec.appliesTo,
       spec.collectionIds, spec.oncePerCustomer, spec.startsAt, spec.endsAt, spec.targetSize, spec.lowWater,
       store.test || !store.credential_id, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'discount_pool.created', id, { name: spec.name, description: describePool(spec), target_size: spec.targetSize });
    return { id };
  });
}

/** Pause (no new codes handed out), resume, or end (the Shopify discount is turned off). */
export async function setDiscountPoolStatus(pool: Pool, actor: Actor, id: string, status: 'active' | 'paused' | 'ended'): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(id)) throw new DiscountPoolError('not_found', 'Code pool not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ status: PoolState }>(`select status from discount_pools where id = $1 for update`, [id]);
    const from = cur.rows[0]?.status;
    if (!from) throw new DiscountPoolError('not_found', 'Code pool not found.');
    if (from === 'ended') throw new DiscountPoolError('invalid', 'This offer has ended. Make a new code pool instead.');
    if (status === 'active' && from === 'creating') return;
    if (status === 'active' && from === 'error') throw new DiscountPoolError('invalid', 'This pool could not be created in Shopify. Make a new one.');
    await db.query(
      `update discount_pools set status = $2, next_sync_at = case when $2 in ('active', 'ended') then now() else next_sync_at end, updated_at = now() where id = $1`,
      [id, status],
    );
    await audit(db, actor, `discount_pool.${status === 'active' ? 'resumed' : status}`, id, { from, to: status });
  });
}

// ---------------------------------------------------------------------------
// Send time: one code per contact
// ---------------------------------------------------------------------------

export type AssignResult =
  | { ok: true; code: string; fresh: boolean }
  | { ok: false; reason: 'pool_not_found' | 'pool_not_active' | 'pool_empty' };

/**
 * The contact's code from this pool, handing out a free one the first time. Safe under
 * concurrency: a transaction-scoped advisory lock on (pool, contact) makes two sends to the same
 * person wait for each other, so both get the same code; different people claim different free
 * codes with SKIP LOCKED. Runs inside the caller's transaction (the code is only theirs if the
 * send's transaction commits).
 */
export async function assignDiscountCode(
  db: Queryable,
  poolId: string,
  contactId: string,
  source: { type: 'campaign' | 'journey' | 'api' | 'preview' | 'other'; id?: string | null },
  now: Date = new Date(),
): Promise<AssignResult> {
  if (!isUuid(poolId) || !isUuid(contactId)) return { ok: false, reason: 'pool_not_found' };
  await db.query(`select pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 95))`, [poolId, contactId]);
  const have = await db.query<{ code: string }>(`select code from discount_codes where pool_id = $1 and contact_id = $2`, [poolId, contactId]);
  if (have.rows[0]) return { ok: true, code: have.rows[0].code, fresh: false };
  const p = await db.query<{ status: PoolState; starts_at: Date; ends_at: Date | null; low_water: number }>(
    `select status, starts_at, ends_at, low_water from discount_pools where id = $1`,
    [poolId],
  );
  const row = p.rows[0];
  if (!row) return { ok: false, reason: 'pool_not_found' };
  if (!poolUsable({ status: row.status, startsAt: row.starts_at, endsAt: row.ends_at }, now)) return { ok: false, reason: 'pool_not_active' };
  const r = await db.query<{ code: string }>(
    `with pick as (
       select id from discount_codes where pool_id = $1 and contact_id is null and status = 'available'
        order by id limit 1 for update skip locked)
     update discount_codes d set contact_id = $2, assigned_at = now(), source_type = $3, source_id = $4
       from pick where d.id = pick.id returning d.code`,
    [poolId, contactId, source.type, isUuid(source.id) ? source.id : null],
  );
  // Running low (or out): ask the worker to top up now.
  const free = await db.query<{ n: number }>(
    `select count(*)::int as n from (select 1 from discount_codes where pool_id = $1 and contact_id is null and status = 'available' limit $2) x`,
    [poolId, row.low_water],
  );
  if ((free.rows[0]?.n ?? 0) < row.low_water)
    await db.query(`update discount_pools set next_sync_at = now() where id = $1 and status = 'active' and (next_sync_at is null or next_sync_at > now())`, [poolId]);
  const code = r.rows[0]?.code;
  return code ? { ok: true, code, fresh: true } : { ok: false, reason: 'pool_empty' };
}

/** A sample code for previews (never handed out). */
export async function sampleDiscountCode(db: Queryable, poolId: string): Promise<string | null> {
  if (!isUuid(poolId)) return null;
  const r = await db.query<{ prefix: string }>(`select prefix from discount_pools where id = $1`, [poolId]);
  return r.rows[0] ? `${r.rows[0].prefix}-SAMPLE12`.slice(0, 15) : null;
}

// ---------------------------------------------------------------------------
// Orders: redemptions
// ---------------------------------------------------------------------------

/**
 * Marks this order's codes as redeemed (first order wins), with the order total as revenue.
 * Called for every order webhook; a cancelled order gives its codes' revenue back (the code
 * stays used in Shopify).
 */
export async function noteDiscountRedemptions(
  db: Queryable,
  order: { id: string; payload: unknown; total: number; placedAt: Date; cancelled: boolean; test: boolean },
): Promise<number> {
  const codes = orderDiscountCodes(order.payload);
  if (!codes.length || order.test) return 0;
  if (order.cancelled) {
    await db.query(`update discount_codes set redeemed_total = 0 where redeemed_order_id = $1`, [order.id]);
    return 0;
  }
  const r = await db.query(
    `update discount_codes set redeemed_order_id = $1, redeemed_at = $2, redeemed_total = $3
      where code = any($4::text[]) and (redeemed_order_id is null or redeemed_order_id = $1)`,
    [order.id, order.placedAt, order.total, codes],
  );
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Worker: create in Shopify, top up, poll bulk jobs
// ---------------------------------------------------------------------------

export async function workspacesWithDuePools(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.discount_pools_due($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export interface PoolSyncSummary {
  pools: number;
  created: number;
  codesQueued: number;
  codesReady: number;
  codesFailed: number;
  errors: number;
}

/** How the worker reaches Shopify for one pool (sandbox for the test store). */
export type DiscountProviderFor = (p: { storeId: string | null; sandbox: boolean }) => Promise<DiscountCodeProvider | null>;

const random = (n: number) => randomBytes(n);
const ERR = (e: unknown) => (e instanceof ProviderError ? (e.providerCode ?? e.kind) : e instanceof Error ? e.message : 'error').slice(0, 300);

/**
 * One pass over a workspace's pools that are due: create the discount in Shopify, finish bulk
 * jobs (codes become available, refused ones failed), and add codes when the pool runs low.
 * Network calls happen outside transactions; each step records its result before the next.
 */
export async function syncDiscountPools(pool: Pool, workspaceId: string, providerFor: DiscountProviderFor): Promise<PoolSyncSummary> {
  const sum: PoolSyncSummary = { pools: 0, created: 0, codesQueued: 0, codesReady: 0, codesFailed: 0, errors: 0 };
  const due = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<PoolRow>(
      `select ${POOL_COLS} from discount_pools p
        where p.status in ('creating', 'active', 'ended') and p.next_sync_at is not null and p.next_sync_at <= now()
        order by p.next_sync_at limit 20`,
    );
    return r.rows;
  });
  for (const p of due) {
    sum.pools++;
    const provider = await providerFor({ storeId: p.store_id, sandbox: p.sandbox });
    try {
      if (!provider) {
        await setPoolState(pool, workspaceId, p.id, { error: 'Shopify is not connected. Reconnect the store, then make a new pool.', status: p.status === 'creating' ? 'error' : p.status, nextMinutes: p.status === 'creating' ? null : 60 });
        sum.errors++;
        continue;
      }
      if (p.status === 'ended') {
        if (p.external_discount_id) await provider.deactivate(p.external_discount_id);
        await setPoolState(pool, workspaceId, p.id, { nextMinutes: null });
        continue;
      }
      let discountId = p.external_discount_id;
      if (p.status === 'creating' || !discountId) {
        const [first] = generateCodes(p.prefix, 1, random, await takenCodes(pool, workspaceId, p.id));
        const created = await provider.createDiscount(discountCreateInput(specOf(p), first!));
        discountId = created.discountId;
        await withWorkspace(pool, sys(workspaceId), async (db) => {
          await db.query(
            `insert into discount_codes (workspace_id, pool_id, code, status) values ($1, $2, $3, 'available') on conflict do nothing`,
            [workspaceId, p.id, first],
          );
          await db.query(
            `update discount_pools set external_discount_id = $2, status = case when status = 'creating' then 'active' else status end, last_error = null, updated_at = now() where id = $1`,
            [p.id, discountId],
          );
        });
        sum.created++;
        sum.codesReady++;
      }
      // Finish bulk jobs.
      const running = await withWorkspace(pool, sys(workspaceId), async (db) =>
        (await db.query<{ id: string; external_job_id: string | null }>(`select id, external_job_id from discount_pool_batches where pool_id = $1 and status = 'running'`, [p.id])).rows,
      );
      let stillRunning = 0;
      for (const b of running) {
        if (!b.external_job_id) {
          await finishBatch(pool, workspaceId, b.id, { failedAll: 'never started' });
          continue;
        }
        const st = await provider.jobStatus(b.external_job_id);
        if (!st.done) {
          stillRunning++;
          continue;
        }
        const r = await finishBatch(pool, workspaceId, b.id, { failedCodes: st.failedCodes });
        sum.codesReady += r.ready;
        sum.codesFailed += r.failed;
      }
      // Top up.
      const counts = await withWorkspace(pool, sys(workspaceId), async (db) =>
        (await db.query<{ free: number; pending: number }>(
          `select count(*) filter (where status = 'available' and contact_id is null)::int as free,
                  count(*) filter (where status = 'pending')::int as pending
             from discount_codes where pool_id = $1`,
          [p.id],
        )).rows[0]!,
      );
      const need = p.ends_at && p.ends_at.getTime() <= Date.now() ? 0 : topUpCount({ targetSize: p.target_size, lowWater: p.low_water }, counts.free, counts.pending);
      const want = Math.min(need, POOL_LIMITS.batchSize * POOL_LIMITS.batchesPerPass);
      if (want > 0) {
        const codes = generateCodes(p.prefix, want, random, await takenCodes(pool, workspaceId, p.id));
        for (const chunk of batches(codes)) {
          const batchId = await withWorkspace(pool, sys(workspaceId), async (db) => {
            const b = await db.query<{ id: string }>(
              `insert into discount_pool_batches (workspace_id, pool_id, size) values ($1, $2, $3) returning id`,
              [workspaceId, p.id, chunk.length],
            );
            const id = b.rows[0]!.id;
            await db.query(
              `insert into discount_codes (workspace_id, pool_id, code, status, batch_id)
               select $1, $2, c, 'pending', $3 from unnest($4::text[]) c on conflict do nothing`,
              [workspaceId, p.id, id, chunk],
            );
            return id;
          });
          try {
            const job = await provider.addCodes(discountId, chunk);
            await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update discount_pool_batches set external_job_id = $2 where id = $1`, [batchId, job.jobId]));
            sum.codesQueued += chunk.length;
            stillRunning++;
          } catch (e) {
            await finishBatch(pool, workspaceId, batchId, { failedAll: ERR(e) });
            throw e;
          }
        }
      }
      // Sandbox jobs finish at once: settle them in this pass.
      if (provider.sandbox && stillRunning) {
        const rows = await withWorkspace(pool, sys(workspaceId), async (db) =>
          (await db.query<{ id: string; external_job_id: string }>(`select id, external_job_id from discount_pool_batches where pool_id = $1 and status = 'running' and external_job_id is not null`, [p.id])).rows,
        );
        for (const b of rows) {
          const st = await provider.jobStatus(b.external_job_id);
          const r = await finishBatch(pool, workspaceId, b.id, { failedCodes: st.failedCodes });
          sum.codesReady += r.ready;
          sum.codesFailed += r.failed;
        }
        stillRunning = 0;
      }
      // Poll soon while Shopify works; otherwise look again in a while (assignments that run
      // the pool low bring this forward).
      await setPoolState(pool, workspaceId, p.id, { error: null, nextMinutes: stillRunning || want < need ? 0.5 : 30 });
    } catch (e) {
      sum.errors++;
      const kind = e instanceof ProviderError ? e.kind : 'unknown';
      const fatal = kind === 'auth_expired' || (kind === 'bad_request' && p.status === 'creating');
      const message =
        kind === 'auth_expired'
          ? 'Shopify refused our access. Reconnect the store (it needs permission to create discounts).'
          : `Shopify said: ${ERR(e)}`;
      await setPoolState(pool, workspaceId, p.id, {
        error: message,
        status: fatal && p.status === 'creating' ? 'error' : undefined,
        nextMinutes: fatal && p.status === 'creating' ? null : 5,
      });
    }
  }
  return sum;
}

async function takenCodes(pool: Pool, workspaceId: string, poolId: string): Promise<Set<string>> {
  // Codes are random (31^8 ≈ 850 billion per prefix); a clash is caught by the unique key anyway.
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ code: string }>(`select code from discount_codes where pool_id = $1 order by id desc limit 5000`, [poolId]);
    return new Set(r.rows.map((x) => x.code));
  });
}

async function finishBatch(
  pool: Pool,
  workspaceId: string,
  batchId: string,
  r: { failedCodes?: string[]; failedAll?: string },
): Promise<{ ready: number; failed: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    if (r.failedAll !== undefined) {
      const f = await db.query(`update discount_codes set status = 'failed' where batch_id = $1 and status = 'pending'`, [batchId]);
      await db.query(`update discount_pool_batches set status = 'failed', failed = $2, error = $3, finished_at = now() where id = $1`, [batchId, f.rowCount ?? 0, r.failedAll.slice(0, 300)]);
      return { ready: 0, failed: f.rowCount ?? 0 };
    }
    const failed = await db.query(`update discount_codes set status = 'failed' where batch_id = $1 and status = 'pending' and code = any($2::text[])`, [batchId, r.failedCodes ?? []]);
    const ready = await db.query(`update discount_codes set status = 'available' where batch_id = $1 and status = 'pending'`, [batchId]);
    await db.query(`update discount_pool_batches set status = 'done', imported = $2, failed = $3, finished_at = now() where id = $1`, [batchId, ready.rowCount ?? 0, failed.rowCount ?? 0]);
    return { ready: ready.rowCount ?? 0, failed: failed.rowCount ?? 0 };
  });
}

async function setPoolState(
  pool: Pool,
  workspaceId: string,
  poolId: string,
  s: { error?: string | null; status?: PoolState; nextMinutes: number | null },
): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update discount_pools set last_error = case when $2::boolean then $3 else last_error end,
              status = coalesce($4, status),
              next_sync_at = case when $5::float8 is null then null else now() + make_interval(secs => $5::float8 * 60) end,
              updated_at = now()
        where id = $1`,
      [poolId, s.error !== undefined, s.error ?? null, s.status ?? null, s.nextMinutes],
    ),
  );
}

/**
 * The shop and token a pool's store uses, for the worker. Null for the test store or a store
 * without a credential (the caller uses the sandbox then) or a disconnected store.
 */
export async function poolShopifyAccess(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  storeId: string,
): Promise<{ shop: string; token: string } | null> {
  if (!isUuid(storeId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ shop_domain: string; credential_id: string | null; test: boolean }>(
      `select shop_domain::text, credential_id, external_shop_id like 'test:%' as test from stores where id = $1 and uninstalled_at is null`,
      [storeId],
    );
    const s = r.rows[0];
    if (!s || s.test || !s.credential_id) return null;
    const token = await vault.use(db, workspaceId, s.credential_id, async (secret) => secret.toString('utf8'));
    return { shop: s.shop_domain, token };
  });
}

// ---------------------------------------------------------------------------
// Campaign option
// ---------------------------------------------------------------------------

/** The campaign's code pool (null = none). */
export async function campaignDiscountPool(pool: Pool, actor: Actor, campaignId: string): Promise<string | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ discount_pool_id: string | null }>(`select discount_pool_id from campaigns where id = $1`, [campaignId]);
    return r.rows[0]?.discount_pool_id ?? null;
  });
}

/** Give every recipient of a campaign a code from a pool (only before it sends). */
export async function setCampaignDiscountPool(pool: Pool, actor: Actor, campaignId: string, poolId: string | null): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(campaignId)) throw new DiscountPoolError('not_found', 'Campaign not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ status: string; discount_pool_id: string | null }>(`select status::text, discount_pool_id from campaigns where id = $1 for update`, [campaignId]);
    const row = c.rows[0];
    if (!row) throw new DiscountPoolError('not_found', 'Campaign not found.');
    if (!['draft', 'scheduled', 'pending_approval', 'changes_requested'].includes(row.status))
      throw new DiscountPoolError('invalid', 'The code pool can only be changed before the campaign sends.');
    if (poolId !== null) {
      if (!isUuid(poolId)) throw new DiscountPoolError('not_found', 'Code pool not found.');
      const p = await db.query<{ status: PoolState }>(`select status from discount_pools where id = $1`, [poolId]);
      if (!p.rows[0]) throw new DiscountPoolError('not_found', 'Code pool not found.');
      if (p.rows[0].status === 'ended' || p.rows[0].status === 'error') throw new DiscountPoolError('invalid', 'That code pool cannot hand out codes.');
    }
    await db.query(`update campaigns set discount_pool_id = $2, updated_at = now() where id = $1`, [campaignId, poolId]);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'campaign.discount_pool_set', 'campaigns', $3, $4, $5)`,
      [actor.workspaceId, actor.userId, campaignId, { discount_pool_id: row.discount_pool_id }, { discount_pool_id: poolId }],
    );
  });
}
