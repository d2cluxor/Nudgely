import {
  PUSH_MAX_FAILURES,
  ReleaseNoteError,
  pushOutcome,
  cleanReleaseNote,
  type ReleaseCategory,
  type ReleaseNoteInput,
  type ReleasePlanCode,
  type ReleaseStatus,
} from '@nudgely/core';
import { withRole, withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Release notes (E9, migration 088). Staff write notes in the platform console (owner and
 * developer levels change them; sales and support only read); brands read published notes in
 * "What's new"; the worker publishes scheduled notes and sends the email and push notices.
 * Every call goes through a SECURITY DEFINER function that checks who is asking.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeliveryCounts {
  pending: number;
  sent: number;
  skipped: number;
  failed: number;
}

export interface ReleaseNote {
  id: string;
  title: string;
  noteDate: string;
  category: ReleaseCategory;
  summary: string;
  body: string;
  docsUrl: string | null;
  audience: 'all' | 'plans';
  audiencePlans: ReleasePlanCode[];
  isPublic: boolean;
  status: ReleaseStatus;
  publishAt: string | null;
  publishedAt: string | null;
  notifyEmail: boolean;
  notifyPush: boolean;
  noticeDoneAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
  stats: {
    brands: number;
    read: number;
    dismissed: number;
    email: DeliveryCounts;
    push: DeliveryCounts;
  };
  history?: {
    version: number;
    action: 'created' | 'edited' | 'published' | 'scheduled' | 'unpublished' | 'auto_published';
    at: string;
    by: string | null;
    snapshot: Record<string, unknown>;
  }[];
}

async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed')
      throw new ReleaseNoteError('forbidden', 'You do not have access to that.');
    if (code === 'P0002') throw new ReleaseNoteError('not_found', 'Not found.');
    if (code === '22023') throw new ReleaseNoteError('invalid', 'Schedule it within the next year.');
    if (code === '23514' || code === '22P02' || code === '22007' || code === '22008')
      throw new ReleaseNoteError('invalid', 'Some details are missing or not valid. Check the form and try again.');
    throw err;
  }
}

/** Create (id null) or edit a note. Editing a published note keeps the earlier copy in history. */
export function saveReleaseNote(pool: Pool, userId: string, id: string | null, input: ReleaseNoteInput): Promise<string> {
  if (id !== null && !UUID_RE.test(id)) throw new ReleaseNoteError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.rn_save($1, $2, $3)', [id, JSON.stringify(cleanReleaseNote(input))]);
}

/** Publish now (publishAt null) or at a time; choose the notices. Returns the new status. */
export function publishReleaseNote(
  pool: Pool,
  userId: string,
  id: string,
  opts: { publishAt: string | null; email: boolean; push: boolean },
): Promise<'published' | 'scheduled'> {
  if (!UUID_RE.test(id)) throw new ReleaseNoteError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.rn_publish($1, $2, $3, $4, $5)', [id, opts.publishAt, opts.email, opts.push]);
}

export async function unpublishReleaseNote(pool: Pool, userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) throw new ReleaseNoteError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.rn_unpublish($1, $2)', [id]);
}

/** Deletes a draft that was never published. */
export async function deleteReleaseNote(pool: Pool, userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  return staffCall(pool, userId, 'app.rn_delete($1, $2)', [id]);
}

export function listReleaseNotes(pool: Pool, userId: string): Promise<ReleaseNote[]> {
  return staffCall(pool, userId, 'app.rn_console($1, null)', []);
}

export function getReleaseNote(pool: Pool, userId: string, id: string): Promise<ReleaseNote | null> {
  if (!UUID_RE.test(id)) return Promise.resolve(null);
  return staffCall(pool, userId, 'app.rn_console($1, $2)', [id]);
}

// ---------------------------------------------------------------------------------------------
// Brand side
// ---------------------------------------------------------------------------------------------

interface Member {
  workspaceId: string;
  userId: string;
}

export interface BrandReleaseNote {
  id: string;
  title: string;
  noteDate: string;
  category: ReleaseCategory;
  summary: string;
  body: string;
  docsUrl: string | null;
  publishedAt: string;
  read: boolean;
  dismissed: boolean;
}

export interface WhatsNewSummary {
  unread: number;
  banners: { id: string; title: string; summary: string }[];
}

async function memberCall<T>(pool: Pool, m: Member, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withWorkspace(pool, { workspaceId: m.workspaceId, userId: m.userId, actorType: 'user' }, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [m.workspaceId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed')
      throw new ReleaseNoteError('forbidden', 'You do not have access to that.');
    throw err;
  }
}

/** Published notes for this brand, newest first, with the member's own read state. */
export function whatsNewFeed(pool: Pool, m: Member, limit = 50): Promise<{ emailOff: boolean; items: BrandReleaseNote[] }> {
  return memberCall(pool, m, 'app.rn_feed($1, $2)', [limit]);
}

/** Unread count and action-needed banners for the dashboard layout. */
export function whatsNewSummary(pool: Pool, m: Member): Promise<WhatsNewSummary> {
  return memberCall(pool, m, 'app.rn_member_summary($1)', []);
}

/** Marks notes read for this member (all visible notes when ids is 'all'). */
export function markReleaseNotesRead(pool: Pool, m: Member, ids: string[] | 'all'): Promise<number> {
  if (ids !== 'all') {
    ids = ids.filter((x) => UUID_RE.test(x)).slice(0, 100);
    if (!ids.length) return Promise.resolve(0);
  }
  return memberCall(pool, m, 'app.rn_mark_read($1, $2::uuid[])', [ids === 'all' ? null : ids]);
}

/** Hides an action-needed banner for this member. */
export function dismissReleaseNote(pool: Pool, m: Member, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return Promise.resolve(false);
  return memberCall(pool, m, 'app.rn_dismiss($1, $2)', [id]);
}

/** Product-update emails on or off for this person (every brand they belong to). */
export function setReleaseEmails(pool: Pool, m: Member, on: boolean): Promise<boolean> {
  return memberCall(pool, m, 'app.rn_set_email($1, $2)', [on]);
}

// ---------------------------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------------------------

export type PublicReleaseNote = Omit<BrandReleaseNote, 'read' | 'dismissed'>;

/** Notes marked public, for the changelog page (no sign-in). */
export function publicReleaseNotes(pool: Pool, limit = 50): Promise<PublicReleaseNote[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ v: PublicReleaseNote[] }>('select app.rn_public($1) as v', [limit]);
    return r.rows[0]!.v;
  });
}

/** The "turn off product update emails" link. True when the token was known. */
export function unsubscribeReleaseEmails(pool: Pool, token: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return Promise.resolve(false);
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ v: boolean }>('select app.rn_unsubscribe($1) as v', [token]);
    return r.rows[0]!.v;
  });
}

// ---------------------------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------------------------

export interface ReleaseClaim {
  id: string;
  userId: string;
  brandId: string;
  email: string;
  name: string | null;
  brandName: string;
  brandSlug: string;
  token: string | null;
}

export interface ReleaseResult {
  id: string;
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
}

const worker = <T>(pool: Pool, sql: string, params: unknown[]) =>
  withRole(pool, 'app_user', async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, params)).rows[0]!.v);

/** Publishes scheduled notes that are due and returns notes that have notices to send. */
export function releaseNotesDue(pool: Pool, limit = 50): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ id: string }>('select id from app.rn_due($1) as id', [limit]);
    return r.rows.map((x) => x.id);
  });
}

export interface ReleaseNoticeInfo {
  id: string;
  title: string;
  summary: string;
  category: ReleaseCategory;
  docsUrl: string | null;
  email: boolean;
  push: boolean;
}

/** The note as a notice needs it (null unless published). */
export function releaseNoticeNote(pool: Pool, noteId: string): Promise<ReleaseNoticeInfo | null> {
  return worker(pool, 'app.rn_notice_note($1)', [noteId]);
}

/** Creates the delivery rows for a note (idempotent). Returns how many were added. */
export function queueReleaseNotices(pool: Pool, noteId: string): Promise<number> {
  return worker(pool, 'app.rn_queue($1)', [noteId]);
}

export function claimReleaseNotices(pool: Pool, noteId: string, channel: 'email' | 'push', limit: number): Promise<ReleaseClaim[]> {
  return worker(pool, 'app.rn_claim($1, $2, $3)', [noteId, channel, limit]);
}

export function recordReleaseNotices(pool: Pool, results: ReleaseResult[]): Promise<number> {
  if (!results.length) return Promise.resolve(0);
  return worker(pool, 'app.rn_record($1)', [JSON.stringify(results)]);
}

/** Closes the notice when nothing is left; returns how many are still waiting. */
export function finishReleaseNotices(pool: Pool, noteId: string): Promise<number> {
  return worker(pool, 'app.rn_finish($1)', [noteId]);
}

/** Devices of these members in one brand (read as the system, inside that brand). */
export function releasePushTargets(pool: Pool, brandId: string, userIds: string[]) {
  return withWorkspace(pool, { workspaceId: brandId, actorType: 'system' }, async (db) => {
    const r = await db.query<{ id: string; user_id: string; endpoint: string; p256dh: string; auth: string; kind: 'web' | 'expo' }>(
      'select id, user_id, endpoint, p256dh, auth, kind from push_subscriptions where user_id = any($1::uuid[])',
      [userIds],
    );
    return r.rows.map((x) => ({ subscriptionId: x.id, userId: x.user_id, endpoint: x.endpoint, p256dh: x.p256dh, auth: x.auth, kind: x.kind }));
  });
}

/** Records push service answers on the devices (same rules as the inbox pushes). */
export async function recordReleasePushDevices(pool: Pool, brandId: string, results: { subscriptionId: string; status: number; error?: string }[]) {
  if (!results.length) return;
  await withWorkspace(pool, { workspaceId: brandId, actorType: 'system' }, async (db) => {
    for (const r of results) {
      const o = pushOutcome(r.status);
      if (o === 'ok')
        await db.query('update push_subscriptions set last_success_at = now(), failures = 0, last_error = null where id = $1', [r.subscriptionId]);
      else if (o === 'gone') await db.query('delete from push_subscriptions where id = $1', [r.subscriptionId]);
      else if (r.status !== 0) {
        const d = await db.query<{ failures: number }>(
          'update push_subscriptions set failures = failures + 1, last_error = $2 where id = $1 returning failures',
          [r.subscriptionId, (r.error ?? `http_${r.status}`).slice(0, 80)],
        );
        if ((d.rows[0]?.failures ?? 0) >= PUSH_MAX_FAILURES) await db.query('delete from push_subscriptions where id = $1', [r.subscriptionId]);
      }
    }
  });
}
