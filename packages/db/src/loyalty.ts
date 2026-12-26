import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  LOYALTY_DOMAIN_EVENTS,
  assertCan,
  normalizeEmail,
  normalizePhone,
  parseNectorWebhook,
  type LoyaltyEvent,
  type LoyaltyEventKind,
  type WorkspaceRole,
} from '@nudgely/core';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Loyalty programs (BUILD-PLAN C4; migration 070), Nector first.
 *
 * The brand connects Nector in Settings → Loyalty: we make a webhook address with a long random
 * key and a secret for the x-nudgely-secret header, shown once. The ingress stores each webhook
 * (with a hash of the header it got) in inbound_events (provider 'nector'); this file checks the
 * secret, reads the event, keeps the contact's points, tier and referral link up to date, and
 * turns points earned / expiring / coupon / tier / referral events into domain events that
 * start the loyalty journeys.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export class LoyaltyError extends Error {
  constructor(
    readonly code: 'exists' | 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

export interface LoyaltyConnection {
  id: string;
  provider: 'nector';
  status: 'active' | 'disconnected';
  webhookKey: string;
  createdAt: Date;
  lastEventAt: Date | null;
  eventsReceived: number;
}

export interface LoyaltyEventRow {
  id: string;
  topic: string | null;
  kind: LoyaltyEventKind | null;
  status: 'applied' | 'no_contact' | 'ignored' | 'rejected' | 'duplicate';
  reason: string | null;
  contactId: string | null;
  contactName: string | null;
  summary: Record<string, unknown>;
  receivedAt: Date;
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'loyalty_connections', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

function rowToConnection(r: {
  id: string;
  provider: 'nector';
  status: 'active' | 'disconnected';
  webhook_key: string;
  created_at: Date;
  last_event_at: Date | null;
  events_received: number;
}): LoyaltyConnection {
  return {
    id: r.id,
    provider: r.provider,
    status: r.status,
    webhookKey: r.webhook_key,
    createdAt: r.created_at,
    lastEventAt: r.last_event_at,
    eventsReceived: r.events_received,
  };
}

export async function loyaltyConnection(pool: Pool, actor: Actor): Promise<LoyaltyConnection | null> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`select id, provider, status, webhook_key, created_at, last_event_at, events_received from loyalty_connections limit 1`);
    return r.rows[0] ? rowToConnection(r.rows[0]) : null;
  });
}

/**
 * Connect (or reconnect) Nector. Returns the secret for the header: it is stored only as a
 * hash, so it is shown once. Reconnecting makes a new address and secret, so the old ones stop.
 */
export async function connectNector(pool: Pool, actor: Actor): Promise<{ connection: LoyaltyConnection; secret: string }> {
  assertCan(actor.role, 'channels.manage');
  const key = randomBytes(24).toString('base64url');
  const secret = `nls_${randomBytes(24).toString('base64url')}`;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(
      `insert into loyalty_connections (workspace_id, provider, status, webhook_key, secret_hash, created_by)
       values ($1, 'nector', 'active', $2, $3, $4)
       on conflict (workspace_id) do update set status = 'active', webhook_key = excluded.webhook_key, secret_hash = excluded.secret_hash,
         created_by = excluded.created_by, created_at = now()
       returning id, provider, status, webhook_key, created_at, last_event_at, events_received`,
      [actor.workspaceId, key, sha256(secret), actor.userId],
    );
    const c = rowToConnection(r.rows[0]);
    await audit(db, actor, 'loyalty.connected', c.id, { provider: 'nector' });
    return { connection: c, secret };
  });
}

export async function disconnectLoyalty(pool: Pool, actor: Actor): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(`update loyalty_connections set status = 'disconnected' where status = 'active' returning id`);
    if (!r.rows[0]) throw new LoyaltyError('not_found', 'Nector is not connected.');
    await audit(db, actor, 'loyalty.disconnected', r.rows[0].id, {});
  });
}

export async function recentLoyaltyEvents(pool: Pool, actor: Actor, limit = 30): Promise<LoyaltyEventRow[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string;
      topic: string | null;
      kind: LoyaltyEventKind | null;
      status: LoyaltyEventRow['status'];
      reason: string | null;
      contact_id: string | null;
      contact_name: string | null;
      summary: Record<string, unknown>;
      received_at: Date;
    }>(
      `select e.id, e.topic, e.kind, e.status, e.reason, e.contact_id,
              nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, e.summary, e.received_at
         from loyalty_events e left join contacts c on c.id = e.contact_id
        order by e.received_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      topic: x.topic,
      kind: x.kind,
      status: x.status,
      reason: x.reason,
      contactId: x.contact_id,
      contactName: x.contact_name,
      summary: x.summary,
      receivedAt: x.received_at,
    }));
  });
}

export interface ContactLoyalty {
  points: number | null;
  tier: string | null;
  referralCode: string | null;
  referralLink: string | null;
  pointsName: string | null;
  updatedAt: Date;
}

/** The contact page's loyalty card (null when Nector has sent nothing for them). */
export async function contactLoyalty(pool: Pool, actor: Actor, contactId: string): Promise<ContactLoyalty | null> {
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      points: string | null;
      tier: string | null;
      referral_code: string | null;
      referral_link: string | null;
      points_name: string | null;
      updated_at: Date;
    }>(`select points::text, tier, referral_code, referral_link, points_name, updated_at from contact_loyalty where contact_id = $1`, [contactId]);
    const x = r.rows[0];
    return x
      ? {
          points: x.points == null ? null : Number(x.points),
          tier: x.tier,
          referralCode: x.referral_code,
          referralLink: x.referral_link,
          pointsName: x.points_name,
          updatedAt: x.updated_at,
        }
      : null;
  });
}

// ---------------------------------------------------------------------------
// Webhooks (inbound_events provider 'nector')
// ---------------------------------------------------------------------------
interface StoredWebhook {
  key?: string;
  body?: unknown;
  topic_header?: string | null;
  secret_sha256?: string | null;
}

function sameHash(a: string, b: string | null | undefined): boolean {
  if (!b || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

async function findContact(db: Queryable, e: LoyaltyEvent): Promise<string | null> {
  const ph = e.customer.phone ? normalizePhone(e.customer.phone) : null;
  if (ph?.ok) {
    const r = await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null limit 1`, [ph.e164]);
    if (r.rows[0]) return r.rows[0].id;
  }
  const em = e.customer.email ? normalizeEmail(e.customer.email) : null;
  if (em) {
    const r = await db.query<{ id: string }>(`select id from contacts where email = $1::citext and deleted_at is null and pseudonymised_at is null limit 1`, [em]);
    if (r.rows[0]) return r.rows[0].id;
  }
  return null;
}

/** What the settings page shows for an event (no names, phones or emails). */
function summaryOf(e: LoyaltyEvent): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  if (e.points != null) s.points = e.points;
  if (e.balance != null) s.balance = e.balance;
  if (e.couponCode) s.coupon_code = e.couponCode;
  if (e.expiresOn) s.expires_on = e.expiresOn;
  if (e.tier) s.tier = e.tier;
  if (e.tierDirection) s.tier_direction = e.tierDirection;
  return s;
}

async function recordEvent(
  db: Queryable,
  workspaceId: string,
  v: { topic: string | null; kind: LoyaltyEventKind | null; status: LoyaltyEventRow['status']; reason?: string | null; contactId?: string | null; dedupe?: string | null; summary?: Record<string, unknown> },
): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `insert into loyalty_events (workspace_id, provider, topic, kind, status, reason, contact_id, dedupe_key, summary)
     values ($1, 'nector', $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, dedupe_key) where dedupe_key is not null do nothing returning id`,
    [workspaceId, v.topic?.slice(0, 80) ?? null, v.kind, v.status, v.reason?.slice(0, 80) ?? null, v.contactId ?? null, v.dedupe ?? null, v.summary ?? {}],
  );
  return r.rows[0]?.id ?? null;
}

async function applyEvent(db: Queryable, workspaceId: string, raw: StoredWebhook): Promise<'applied' | 'no_contact' | 'ignored' | 'duplicate'> {
  const parsed = parseNectorWebhook(raw.body, raw.topic_header ?? null);
  if (!parsed.ok) {
    await recordEvent(db, workspaceId, { topic: parsed.topic, kind: null, status: 'ignored', reason: parsed.reason });
    return 'ignored';
  }
  const e = parsed.event;
  const dedupe = sha256(e.dedupeParts.join('|')).slice(0, 40);
  const contactId = await findContact(db, e);
  const id = await recordEvent(db, workspaceId, {
    topic: e.topic,
    kind: e.kind,
    status: contactId ? 'applied' : 'no_contact',
    contactId,
    dedupe,
    summary: summaryOf(e),
  });
  if (!id) return 'duplicate';
  if (!contactId) return 'no_contact';
  // Keep the latest known values (a field Nector left empty keeps what we had).
  await db.query(
    `insert into contact_loyalty (workspace_id, contact_id, provider, points, tier, referral_code, referral_link, points_name, updated_at)
     values ($1, $2, 'nector', $3, $4, $5, $6, $7, now())
     on conflict (workspace_id, contact_id) do update set
       points = coalesce(excluded.points, contact_loyalty.points), tier = coalesce(excluded.tier, contact_loyalty.tier),
       referral_code = coalesce(excluded.referral_code, contact_loyalty.referral_code),
       referral_link = coalesce(excluded.referral_link, contact_loyalty.referral_link),
       points_name = coalesce(excluded.points_name, contact_loyalty.points_name), updated_at = now()`,
    [
      workspaceId,
      contactId,
      e.balance,
      e.tier?.slice(0, 60) ?? null,
      e.referralCode?.slice(0, 60) ?? null,
      e.referralLink?.slice(0, 500) ?? null,
      e.pointsName?.slice(0, 60) ?? null,
    ],
  );
  const eventType = LOYALTY_DOMAIN_EVENTS[e.kind];
  if (eventType)
    await db.query(
      `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
       values ($1, $2, 'loyalty', $3, $4, $5)`,
      [
        workspaceId,
        eventType,
        id,
        contactId,
        {
          provider: 'nector',
          topic: e.topic,
          points: e.points,
          balance: e.balance,
          coupon_code: e.couponCode,
          coupon_expiry: e.couponExpiry,
          expires_on: e.expiresOn,
          tier: e.tier,
          tier_direction: e.tierDirection,
          referral_link: e.referralLink,
          points_name: e.pointsName,
        },
      ],
    );
  return 'applied';
}

/** Process stored Nector webhooks for one brand: secret checked first, then applied. */
export async function processLoyaltyEvents(pool: Pool, workspaceId: string, limit = 200): Promise<Record<'applied' | 'no_contact' | 'ignored' | 'duplicate' | 'rejected' | 'failed', number>> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const out = { applied: 0, no_contact: 0, ignored: 0, duplicate: 0, rejected: 0, failed: 0 };
    const conn = (
      await db.query<{ id: string; webhook_key: string; secret_hash: string; status: string }>(
        `select id, webhook_key, secret_hash, status from loyalty_connections limit 1`,
      )
    ).rows[0];
    const r = await db.query<{ id: string; payload: StoredWebhook }>(
      `select id, payload from inbound_events
        where provider = 'nector' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
          and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))
        order by received_at limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    for (const ev of r.rows) {
      const p = ev.payload ?? {};
      // The address must be the current one and the header must carry the current secret.
      const okKey = !!conn && conn.status === 'active' && p.key === conn.webhook_key;
      if (!okKey || !sameHash(conn.secret_hash, p.secret_sha256)) {
        await db.query(`update inbound_events set status = 'ignored', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [
          ev.id,
          okKey ? 'bad_secret' : 'old_address',
        ]);
        if (okKey) await recordEvent(db, workspaceId, { topic: null, kind: null, status: 'rejected', reason: 'wrong_or_missing_secret_header' });
        out.rejected++;
        continue;
      }
      try {
        const res = await applyEvent(db, workspaceId, p);
        await db.query(`update inbound_events set status = 'processed', attempts = attempts + 1, processed_at = now(), last_error = null where id = $1`, [ev.id]);
        out[res]++;
      } catch (err) {
        await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [
          ev.id,
          String(err).slice(0, 200),
        ]);
        out.failed++;
      }
    }
    const seen = r.rows.length - out.rejected;
    if (conn && seen > 0)
      await db.query(`update loyalty_connections set last_event_at = now(), events_received = events_received + $2 where id = $1`, [conn.id, seen]);
    return out;
  });
}

export async function workspacesWithPendingLoyaltyEvents(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('nector', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}
