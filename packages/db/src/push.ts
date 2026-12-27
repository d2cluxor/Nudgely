import {
  PUSH_CHAT_QUIET_SECONDS,
  PUSH_MAX_DEVICES,
  PUSH_MAX_FAILURES,
  assertCan,
  assignedPushPayload,
  callPushPayload,
  deviceLabel,
  isAllowedPushEndpoint,
  messagePushPayload,
  messagePushRecipients,
  pushOutcome,
  pushPrefsFrom,
  type PushPayload,
  type PushPrefs,
  type WorkspaceRole,
} from '@nudgely/core';
import { INBOX_ROLES } from './team-inbox';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Phone notifications for the team inbox (BUILD-PLAN B10, migration 064). Members turn them on
 * per device and brand; customer messages and assignments queue `push_events`, which the worker
 * turns into Web Push messages for the right people.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class PushError extends Error {
  constructor(
    public code: 'invalid' | 'not_allowed' | 'not_found',
    message: string,
  ) {
    super(message);
  }
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface PushDevice {
  id: string;
  device: string;
  endpoint: string;
  createdAt: Date;
  lastSuccessAt: Date | null;
  lastError: string | null;
}

export interface PushSettings {
  prefs: PushPrefs;
  devices: PushDevice[];
  /** Taking chats now (the inbox switch); the "only while available" pref depends on it. */
  available: boolean;
}

async function readPrefs(db: Queryable, userId: string): Promise<PushPrefs> {
  const r = await db.query<{ mine: boolean; unassigned: boolean; all_chats: boolean; only_when_available: boolean; show_preview: boolean }>(
    `select mine, unassigned, all_chats, only_when_available, show_preview from push_prefs where user_id = $1`,
    [userId],
  );
  const p = r.rows[0];
  return pushPrefsFrom(p ? { mine: p.mine, unassigned: p.unassigned, all: p.all_chats, onlyWhenAvailable: p.only_when_available, showPreview: p.show_preview } : null);
}

/** The member's own notification settings for this brand. */
export async function getPushSettings(pool: Pool, actor: Actor): Promise<PushSettings> {
  assertCan(actor.role, 'inbox.reply');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const devices = await db.query<{ id: string; device: string; endpoint: string; created_at: Date; last_success_at: Date | null; last_error: string | null }>(
      `select id, device, case when kind = 'expo' then '' else endpoint end as endpoint, created_at, last_success_at, last_error from push_subscriptions
        where user_id = $1 order by created_at desc`,
      [actor.userId],
    );
    const av = await db.query<{ available: boolean }>(`select available from inbox_agents where user_id = $1`, [actor.userId]);
    return {
      prefs: await readPrefs(db, actor.userId),
      available: av.rows[0]?.available ?? true,
      devices: devices.rows.map((d) => ({ id: d.id, device: d.device, endpoint: d.endpoint, createdAt: d.created_at, lastSuccessAt: d.last_success_at, lastError: d.last_error })),
    };
  });
}

export async function savePushPrefs(pool: Pool, actor: Actor, prefs: PushPrefs): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const p = pushPrefsFrom(prefs);
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into push_prefs (workspace_id, user_id, mine, unassigned, all_chats, only_when_available, show_preview, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (workspace_id, user_id) do update set mine = excluded.mine, unassigned = excluded.unassigned, all_chats = excluded.all_chats,
         only_when_available = excluded.only_when_available, show_preview = excluded.show_preview, updated_at = now()`,
      [actor.workspaceId, actor.userId, p.mine, p.unassigned, p.all, p.onlyWhenAvailable, p.showPreview],
    );
  });
}

export interface SubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}

/** Saves this browser's push subscription (or refreshes it). Keeps the newest 10 devices. */
export async function savePushSubscription(pool: Pool, actor: Actor, input: SubscriptionInput, opts: { extraOrigins?: string[] } = {}): Promise<{ id: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isAllowedPushEndpoint(input.endpoint, opts.extraOrigins ?? []))
    throw new PushError('not_allowed', 'This browser uses a push service we do not support. Try Chrome, Edge, Firefox or Safari.');
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(input.p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(input.auth))
    throw new PushError('invalid', 'The browser sent keys we could not read. Turn notifications off and on again.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth, device)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (workspace_id, user_id, endpoint) do update
         set p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, failures = 0, last_error = null
       returning id`,
      [actor.workspaceId, actor.userId, input.endpoint, input.p256dh, input.auth, deviceLabel(input.userAgent).slice(0, 60)],
    );
    await db.query(
      `delete from push_subscriptions where user_id = $1 and kind = 'web' and id not in
         (select id from push_subscriptions where user_id = $1 and kind = 'web' order by created_at desc limit $2)`,
      [actor.userId, PUSH_MAX_DEVICES],
    );
    return { id: r.rows[0]!.id };
  });
}

/** Removes one of the member's devices, by id or by its endpoint ("turn off on this device"). */
export async function removePushSubscription(pool: Pool, actor: Actor, which: { id: string } | { endpoint: string }): Promise<boolean> {
  assertCan(actor.role, 'inbox.reply');
  if ('id' in which && !isUuid(which.id)) return false;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r =
      'id' in which
        ? await db.query(`delete from push_subscriptions where user_id = $1 and id = $2`, [actor.userId, which.id])
        : await db.query(`delete from push_subscriptions where user_id = $1 and endpoint = $2`, [actor.userId, which.endpoint]);
    return (r.rowCount ?? 0) > 0;
  });
}

export interface PushTarget {
  subscriptionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** `expo`: a phone running the Nudgely app (endpoint = Expo push token, no keys). */
  kind: 'web' | 'expo';
}
export interface PushSendResult {
  subscriptionId: string;
  status: number;
  error?: string;
}

/** The member's own devices with keys (for the "send a test" button). */
export async function ownPushTargets(pool: Pool, actor: Actor): Promise<{ targets: PushTarget[]; brand: string }> {
  assertCan(actor.role, 'inbox.reply');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; endpoint: string; p256dh: string; auth: string; kind: 'web' | 'expo' }>(
      `select id, endpoint, p256dh, auth, kind from push_subscriptions where user_id = $1`,
      [actor.userId],
    );
    const b = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    return { brand: b.rows[0]?.name ?? '', targets: r.rows.map((x) => ({ subscriptionId: x.id, endpoint: x.endpoint, p256dh: x.p256dh, auth: x.auth, kind: x.kind })) };
  });
}

async function applyResults(db: Queryable, results: PushSendResult[]): Promise<{ sent: number; failed: number; removed: number }> {
  const sum = { sent: 0, failed: 0, removed: 0 };
  for (const r of results) {
    const o = pushOutcome(r.status);
    if (o === 'ok') {
      sum.sent++;
      await db.query(`update push_subscriptions set last_success_at = now(), failures = 0, last_error = null where id = $1`, [r.subscriptionId]);
    } else if (o === 'gone') {
      sum.removed++;
      await db.query(`delete from push_subscriptions where id = $1`, [r.subscriptionId]);
    } else {
      sum.failed++;
      const d = await db.query(
        `update push_subscriptions set failures = failures + 1, last_error = $2 where id = $1 returning failures`,
        [r.subscriptionId, (r.error ?? `http_${r.status}`).slice(0, 80)],
      );
      if (((d.rows[0] as { failures?: number } | undefined)?.failures ?? 0) >= PUSH_MAX_FAILURES) {
        await db.query(`delete from push_subscriptions where id = $1`, [r.subscriptionId]);
        sum.removed++;
      }
    }
  }
  return sum;
}

/** Records what the push services said about the member's own devices. */
export async function recordOwnPushResults(pool: Pool, actor: Actor, results: PushSendResult[]) {
  assertCan(actor.role, 'inbox.reply');
  return withWorkspace(pool, ctx(actor), (db) => applyResults(db, results));
}

// ---------------------------------------------------------------------------
// Queueing (inside other transactions)
// ---------------------------------------------------------------------------

/**
 * Inside the inbound transaction: queue a push for a customer message when anyone in the brand
 * has notifications on. When the AI assistant may answer first, wait a little so it can.
 */
export async function queuePushForInbound(db: Queryable, workspaceId: string, m: { inboundId: string; contactId: string; aiQueued: boolean }): Promise<boolean> {
  const r = await db.query(
    `insert into push_events (workspace_id, kind, contact_id, inbound_message_id, ai_pending, run_after)
     select $1, 'message', $2, $3, $4, now() + make_interval(secs => $5)
      where exists (select 1 from push_subscriptions)`,
    [workspaceId, m.contactId, m.inboundId, m.aiQueued, m.aiQueued ? 20 : 0],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Inside the assignment transaction: tell the new owner (not when they took it themselves). */
export async function queuePushForAssignment(db: Queryable, workspaceId: string, contactId: string, targetUserId: string, actorUserId: string | null): Promise<void> {
  if (targetUserId === actorUserId) return;
  await db.query(
    `insert into push_events (workspace_id, kind, contact_id, target_user_id, actor_user_id) values ($1, 'assigned', $2, $3, $4)`,
    [workspaceId, contactId, targetUserId, actorUserId],
  );
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

export async function workspacesWithPushWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_push_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

interface Delivery {
  userId: string;
  contactId: string;
  payload: PushPayload;
  targets: PushTarget[];
}

export interface PushWorkSummary {
  events: number;
  notified: number;
  sent: number;
  failed: number;
  removed: number;
  skipped: number;
  postponed: number;
}

type InboundRow = { id: string; contact_id: string; body: string | null; intent: string | null; message_type: string | null; received_at: Date; has_order: boolean; has_form: boolean; has_media: boolean };

/** Claims due events and works out who gets what. Runs in one short transaction. */
async function claim(db: Queryable, workspaceId: string, limit: number): Promise<{ deliveries: Delivery[]; sum: PushWorkSummary }> {
  const sum: PushWorkSummary = { events: 0, notified: 0, sent: 0, failed: 0, removed: 0, skipped: 0, postponed: 0 };
  const ev = await db.query<{ id: string; kind: 'message' | 'assigned' | 'call'; contact_id: string; inbound_message_id: string | null; target_user_id: string | null; actor_user_id: string | null; ai_pending: boolean }>(
    `select id, kind, contact_id, inbound_message_id, target_user_id, actor_user_id, ai_pending from push_events
      where done_at is null and run_after <= now() order by created_at limit $1 for update skip locked`,
    [limit],
  );
  sum.events = ev.rows.length;
  if (!ev.rows.length) return { deliveries: [], sum };
  const done = new Map<string, string>(); // event id → outcome
  const contactIds = [...new Set(ev.rows.map((e) => e.contact_id))];

  const ws = await db.query<{ name: string; slug: string }>(`select name, slug from workspaces where id = $1`, [workspaceId]);
  const brand = ws.rows[0]?.name ?? '';
  const slug = ws.rows[0]?.slug ?? '';
  const contacts = await db.query<{ id: string; name: string | null }>(
    `select id, nullif(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), '') as name from contacts where id = any($1::uuid[]) and deleted_at is null`,
    [contactIds],
  );
  const contactName = new Map(contacts.rows.map((c) => [c.id, c.name]));
  const owners = await db.query<{ contact_id: string; assigned_user_id: string | null }>(
    `select contact_id, assigned_user_id from conversation_states where contact_id = any($1::uuid[])`,
    [contactIds],
  );
  const ownerOf = new Map(owners.rows.map((o) => [o.contact_id, o.assigned_user_id]));

  // Everyone who could hear anything, with their devices, prefs and availability.
  const cand = await db.query<{ user_id: string; name: string | null; available: boolean | null; mine: boolean | null; unassigned: boolean | null; all_chats: boolean | null; only_when_available: boolean | null; show_preview: boolean | null }>(
    `select m.user_id, u.name, a.available, p.mine, p.unassigned, p.all_chats, p.only_when_available, p.show_preview
       from workspace_members m
       join users u on u.id = m.user_id and u.disabled_at is null
       left join inbox_agents a on a.user_id = m.user_id
       left join push_prefs p on p.user_id = m.user_id
      where m.status = 'active' and m.role = any($1::workspace_role[])
        and exists (select 1 from push_subscriptions s where s.user_id = m.user_id)`,
    [INBOX_ROLES],
  );
  const subs = await db.query<{ id: string; user_id: string; endpoint: string; p256dh: string; auth: string; kind: 'web' | 'expo' }>(
    `select id, user_id, endpoint, p256dh, auth, kind from push_subscriptions`,
  );
  const targetsOf = new Map<string, PushTarget[]>();
  for (const s of subs.rows) targetsOf.set(s.user_id, [...(targetsOf.get(s.user_id) ?? []), { subscriptionId: s.id, endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, kind: s.kind }]);
  const candidates = cand.rows.map((c) => ({
    userId: c.user_id,
    available: c.available ?? true,
    prefs: pushPrefsFrom(c.mine === null ? null : { mine: c.mine, unassigned: c.unassigned, all: c.all_chats, onlyWhenAvailable: c.only_when_available, showPreview: c.show_preview }),
  }));
  const prefsOf = new Map(candidates.map((c) => [c.userId, c.prefs]));
  const nameOf = new Map(cand.rows.map((c) => [c.user_id, c.name]));
  const quiet = await db.query<{ user_id: string; contact_id: string }>(
    `select user_id, contact_id from push_marks where contact_id = any($1::uuid[]) and last_at > now() - make_interval(secs => $2)`,
    [contactIds, PUSH_CHAT_QUIET_SECONDS],
  );
  const isQuiet = new Set(quiet.rows.map((q) => `${q.user_id}:${q.contact_id}`));
  const deliveries: Delivery[] = [];
  const marks = new Set<string>();

  // 1. Assignments: the new owner, if they still own the chat.
  for (const e of ev.rows.filter((x) => x.kind === 'assigned')) {
    const uid = e.target_user_id!;
    if (ownerOf.get(e.contact_id) !== uid || !targetsOf.has(uid) || !prefsOf.get(uid)?.mine || !contactName.has(e.contact_id)) {
      done.set(e.id, 'nobody');
      continue;
    }
    deliveries.push({
      userId: uid,
      contactId: e.contact_id,
      targets: targetsOf.get(uid)!,
      payload: assignedPushPayload({ slug, brand, contactId: e.contact_id, contactName: contactName.get(e.contact_id) ?? null, byName: e.actor_user_id ? (nameOf.get(e.actor_user_id) ?? null) : null }),
    });
    marks.add(`${uid}:${e.contact_id}`);
    done.set(e.id, 'sent');
  }

  // 2. Incoming calls: everyone available who can answer, right away (a call rings for under a minute).
  for (const e of ev.rows.filter((x) => x.kind === 'call')) {
    const ringing = await db.query(
      `select 1 from calls where contact_id = $1 and direction = 'inbound' and status = 'ringing' and ringing_at > now() - interval '60 seconds' limit 1`,
      [e.contact_id],
    );
    if (!ringing.rowCount || !contactName.has(e.contact_id)) {
      done.set(e.id, 'gone');
      continue;
    }
    const who = candidates.filter((c) => c.available || !c.prefs.onlyWhenAvailable).map((c) => c.userId).filter((u) => targetsOf.has(u));
    for (const uid of who)
      deliveries.push({ userId: uid, contactId: e.contact_id, targets: targetsOf.get(uid)!, payload: callPushPayload({ slug, brand, contactId: e.contact_id, contactName: contactName.get(e.contact_id) ?? null }) });
    done.set(e.id, who.length ? 'sent' : 'nobody');
  }

  // 3. Customer messages, one notification per chat.
  const msgEvents = ev.rows.filter((x) => x.kind === 'message');
  const inboundIds = msgEvents.map((e) => e.inbound_message_id).filter((x): x is string => Boolean(x));
  const inbound = await db.query<InboundRow>(
    `select id, contact_id, body, intent, message_type, received_at, (payload ? 'order') as has_order,
            exists (select 1 from wa_form_responses f where f.inbound_message_id = i.id) as has_form,
            (media_file_id is not null or message_type in ('image','video','audio','document','sticker')) as has_media
       from inbound_messages i where id = any($1::uuid[])`,
    [inboundIds],
  );
  const inboundById = new Map(inbound.rows.map((r) => [r.id, r]));
  const ai = await db.query<{ inbound_message_id: string; status: string; created_at: Date }>(
    `select inbound_message_id, status, created_at from ai_tasks where inbound_message_id = any($1::uuid[])`,
    [inboundIds],
  );
  const aiOf = new Map(ai.rows.map((a) => [a.inbound_message_id, a]));
  const byChat = new Map<string, { events: typeof msgEvents; latest: InboundRow }>();
  for (const e of msgEvents) {
    const m = e.inbound_message_id ? inboundById.get(e.inbound_message_id) : undefined;
    if (!m || !contactName.has(e.contact_id)) {
      done.set(e.id, 'gone');
      continue;
    }
    const t = aiOf.get(m.id);
    if (e.ai_pending && t && (t.status === 'pending' || t.status === 'processing') && Date.now() - t.created_at.getTime() < 180_000) {
      await db.query(`update push_events set run_after = now() + interval '10 seconds' where id = $1`, [e.id]);
      sum.postponed++;
      continue;
    }
    const g = byChat.get(e.contact_id);
    if (g) {
      g.events.push(e);
      if (m.received_at > g.latest.received_at) g.latest = m;
    } else byChat.set(e.contact_id, { events: [e], latest: m });
  }
  for (const [contactId, g] of byChat) {
    // Already answered (by a teammate, or by the assistant without handing over)? No ping.
    const answered = await db.query(
      `select 1 from messages where contact_id = $1 and created_at > $2
          and (rendered->>'kind' = 'agent_reply' or idempotency_key like 'auto:agent:%'
               or (rendered->>'kind' = 'ai_reply' and coalesce(rendered->>'handoff', 'false') <> 'true'))
        limit 1`,
      [contactId, g.latest.received_at],
    );
    if (answered.rowCount) {
      for (const e of g.events) done.set(e.id, 'answered');
      continue;
    }
    const owner = ownerOf.get(contactId) ?? null;
    const who = messagePushRecipients(candidates, owner).filter((u) => targetsOf.has(u));
    let any = false;
    for (const uid of who) {
      if (isQuiet.has(`${uid}:${contactId}`) || marks.has(`${uid}:${contactId}`)) continue;
      const prefs = prefsOf.get(uid)!;
      const m = g.latest;
      const kind = m.has_order ? 'order' : m.has_form ? 'form' : m.has_media ? 'media' : m.body ? 'text' : 'other';
      deliveries.push({
        userId: uid,
        contactId,
        targets: targetsOf.get(uid)!,
        payload: messagePushPayload({ slug, brand, contactId, contactName: contactName.get(contactId) ?? null, count: g.events.length, preview: kind === 'text' ? m.body : null, kind, showPreview: prefs.showPreview, unassigned: owner === null }),
      });
      marks.add(`${uid}:${contactId}`);
      any = true;
    }
    for (const e of g.events) done.set(e.id, any ? 'sent' : who.length ? 'quiet' : 'nobody');
  }

  for (const [id, outcome] of done) await db.query(`update push_events set done_at = now(), outcome = $2 where id = $1`, [id, outcome]);
  for (const k of marks) {
    const [uid, cid] = k.split(':') as [string, string];
    await db.query(
      `insert into push_marks (workspace_id, user_id, contact_id, last_at) values ($1, $2, $3, now())
       on conflict (workspace_id, user_id, contact_id) do update set last_at = now()`,
      [workspaceId, uid, cid],
    );
  }
  sum.skipped = [...done.values()].filter((o) => o !== 'sent').length;
  // Housekeeping: keep a week of history.
  await db.query(`delete from push_events where id in (select id from push_events where done_at < now() - interval '7 days' limit 500)`);
  await db.query(`delete from push_marks where last_at < now() - interval '1 day'`);
  return { deliveries, sum };
}

/**
 * Worker step for one brand: claim due events, send the pushes outside the transaction (at most
 * 8 at a time), then record what each push service answered.
 */
export async function runPushWork(
  pool: Pool,
  workspaceId: string,
  send: (t: PushTarget, payload: PushPayload) => Promise<{ status: number; error?: string }>,
  opts: { limit?: number } = {},
): Promise<PushWorkSummary> {
  const { deliveries, sum } = await withWorkspace(pool, sys(workspaceId), (db) => claim(db, workspaceId, opts.limit ?? 200));
  const jobs = deliveries.flatMap((d) => d.targets.map((t) => ({ t, payload: d.payload })));
  sum.notified = deliveries.length;
  const results: PushSendResult[] = [];
  for (let i = 0; i < jobs.length; i += 8) {
    const batch = jobs.slice(i, i + 8);
    const out = await Promise.all(batch.map(async (j) => ({ subscriptionId: j.t.subscriptionId, ...(await send(j.t, j.payload).catch(() => ({ status: 0, error: 'send_failed' }))) })));
    results.push(...out);
  }
  if (results.length) {
    const r = await withWorkspace(pool, sys(workspaceId), (db) => applyResults(db, results));
    sum.sent = r.sent;
    sum.failed = r.failed;
    sum.removed = r.removed;
  }
  return sum;
}
