import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assertCan, type WorkspaceRole } from '@nudgely/core';
import { withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Workspaces, membership and invitations (sprint items S1-2, S1-11).
 * Permission checks use the PRD matrix (@nudgely/core); RLS is the second wall.
 */

export const TRIAL_DAYS = 14;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface Membership {
  workspaceId: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  status: string;
  trialEndsAt: Date | null;
}

export class WorkspaceError extends Error {
  constructor(
    public readonly code:
      | 'invalid_slug'
      | 'slug_taken'
      | 'invalid_email'
      | 'already_member'
      | 'invite_pending'
      | 'invalid_invitation'
      | 'wrong_account'
      | 'not_found'
      | 'owner_protected'
      | 'view_as_active',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/** "Rao's Organics!" → "raos-organics". Callers can still offer an edit box. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return s.length >= 2 ? s : `ws-${randomBytes(3).toString('hex')}`;
}

/** Creates the workspace, makes the user its owner and starts the 14-day trial (no card). */
export async function createWorkspace(pool: Pool, userId: string, input: { name: string; slug: string }): Promise<Membership> {
  const name = input.name.trim();
  const slug = input.slug.trim().toLowerCase();
  if (!name || name.length > 120) throw new WorkspaceError('invalid_slug', 'Workspace name must be 1–120 characters.');
  if (!SLUG_RE.test(slug)) throw new WorkspaceError('invalid_slug', 'Use 2–63 lowercase letters, numbers or dashes.');

  const workspaceId = randomUUID();
  try {
    return await withWorkspace(pool, { workspaceId, userId, actorType: 'user' }, async (db) => {
      const ws = await db.query<{ trial_ends_at: Date }>(
        `insert into workspaces (id, name, slug, status, created_by, trial_ends_at)
         values ($1, $2, $3, 'trialing', $4, now() + make_interval(days => $5))
         returning trial_ends_at`,
        [workspaceId, name, slug, userId, TRIAL_DAYS],
      );
      await db.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')`, [workspaceId, userId]);
      await db.query(
        `insert into subscriptions (workspace_id, plan_id, billing_channel, status, trial_ends_at)
         select $1, p.id, 'direct', 'trialing', $2 from plans p where p.code = 'trial'`,
        [workspaceId, ws.rows[0]!.trial_ends_at],
      );
      return { workspaceId, name, slug, role: 'owner', status: 'trialing', trialEndsAt: ws.rows[0]!.trial_ends_at };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'workspaces_slug_key')) throw new WorkspaceError('slug_taken', 'That address is taken.');
    throw err;
  }
}

export function listMyWorkspaces(pool: Pool, userId: string): Promise<Membership[]> {
  return withUser(pool, userId, async (db) => {
    const r = await db.query<MembershipRow>(`${MEMBERSHIP_SQL} order by w.name`);
    return r.rows.map(toMembership);
  });
}

/** The membership behind /w/[slug]; null when the user is not an active member. */
export function membershipBySlug(pool: Pool, userId: string, slug: string): Promise<Membership | null> {
  return withUser(pool, userId, async (db) => {
    const r = await db.query<MembershipRow>(`${MEMBERSHIP_SQL} and w.slug = $1`, [slug]);
    return r.rows[0] ? toMembership(r.rows[0]) : null;
  });
}

export interface Member {
  userId: string;
  email: string;
  name: string | null;
  role: WorkspaceRole;
  /** Joined from the Nudgely console (platform staff helping the brand). */
  platformStaff: boolean;
  /** Agency staff (partner seat): not counted against the plan's seats. */
  partnerSeat: boolean;
}

export function listMembers(pool: Pool, actor: { userId: string; workspaceId: string }): Promise<Member[]> {
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ user_id: string; email: string; name: string | null; role: WorkspaceRole; platform_staff: boolean; partner_seat: boolean }>(
      `select m.user_id, u.email, u.name, m.role, m.platform_staff, m.partner_seat
         from workspace_members m join users u on u.id = m.user_id
        where m.workspace_id = $1 and m.status = 'active'
        order by array_position(enum_range(null::workspace_role), m.role), u.email`,
      [actor.workspaceId],
    );
    return r.rows.map((x) => ({ userId: x.user_id, email: x.email, name: x.name, role: x.role, platformStaff: x.platform_staff, partnerSeat: x.partner_seat }));
  });
}

/**
 * Creates an invitation and returns the raw token once (only its sha256 is stored).
 * The caller emails the link; email sending arrives with the email adapter.
 */
export async function createInvitation(
  pool: Pool,
  actor: { userId: string; workspaceId: string; role: WorkspaceRole },
  input: { email: string; role: Exclude<WorkspaceRole, 'owner'> },
): Promise<{ invitationId: string; token: string; expiresAt: Date }> {
  assertCan(actor.role, 'members.manage');
  if ((input.role as WorkspaceRole) === 'owner') throw new WorkspaceError('invalid_email', 'Ownership is transferred, not invited.');
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new WorkspaceError('invalid_email', 'Enter a valid email address.');

  const token = randomBytes(32).toString('base64url');
  try {
    return await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
      const existing = await db.query(
        `select 1 from workspace_members m join users u on u.id = m.user_id where u.email = $1 and m.status = 'active'`,
        [email],
      );
      if (existing.rowCount) throw new WorkspaceError('already_member', 'That person is already a member.');
      const r = await db.query<{ id: string; expires_at: Date }>(
        `insert into invitations (workspace_id, email, role, token_hash, invited_by)
         values ($1, $2, $3, $4, $5) returning id, expires_at`,
        [actor.workspaceId, email, input.role, hashToken(token), actor.userId],
      );
      return { invitationId: r.rows[0]!.id, token, expiresAt: r.rows[0]!.expires_at };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'invitations_open_uq')) throw new WorkspaceError('invite_pending', 'An invitation is already pending for that email.');
    throw err;
  }
}

export interface InvitationPreview {
  workspaceName: string;
  workspaceSlug: string;
  email: string;
  role: WorkspaceRole;
}

export function previewInvitation(pool: Pool, userId: string, token: string): Promise<InvitationPreview | null> {
  return withUser(pool, userId, async (db) => {
    const inv = await findInvitation(db, token);
    return inv ? { workspaceName: inv.workspace_name, workspaceSlug: inv.workspace_slug, email: inv.email, role: inv.role } : null;
  });
}

/** Accepts an invitation for the signed-in user. The account email must match the invited email. */
export async function acceptInvitation(pool: Pool, user: { id: string; email: string }, token: string): Promise<Membership> {
  const inv = await withUser(pool, user.id, (db) => findInvitation(db, token));
  if (!inv) throw new WorkspaceError('invalid_invitation', 'This invitation has expired or was already used.');
  if (inv.email.toLowerCase() !== user.email.trim().toLowerCase()) {
    throw new WorkspaceError('wrong_account', `This invitation is for ${inv.email}. Sign in with that email to accept it.`);
  }

  try {
    return await withWorkspace(pool, { workspaceId: inv.workspace_id, userId: user.id, actorType: 'user' }, async (db) => {
      // Claim the invitation first so two concurrent accepts cannot both succeed.
      const claimed = await db.query(
        `update invitations set accepted_at = now()
          where id = $1 and accepted_at is null and revoked_at is null and expires_at > now()`,
        [inv.invitation_id],
      );
      if (!claimed.rowCount) throw new WorkspaceError('invalid_invitation', 'This invitation has expired or was already used.');
      await db.query(
        `insert into workspace_members (workspace_id, user_id, role, invited_by)
         select $1, $2, i.role, i.invited_by from invitations i where i.id = $3
         on conflict (workspace_id, user_id) do update set status = 'active', role = excluded.role`,
        [inv.workspace_id, user.id, inv.invitation_id],
      );
      // 109: a Nudgely staff member who viewed this brand as support and now joins it for real:
      // say so in the brand's audit log, next to their past sessions.
      await db.query(
        `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, metadata)
         select $1, 'user', $2, 'support_view.joined_brand', 'staff_view_session', s.id,
                jsonb_build_object('session_ended_at', coalesce(s.ended_at, s.expires_at), 'invitation_id', $3::uuid)
           from staff_view_sessions s
          where s.staff_user_id = $2 and s.workspace_id = $1
          order by s.started_at desc limit 1`,
        [inv.workspace_id, user.id, inv.invitation_id],
      );
      const r = await db.query<MembershipRow>(`${MEMBERSHIP_SQL} and w.id = $1`, [inv.workspace_id]);
      return toMembership(r.rows[0]!);
    });
  } catch (err) {
    // The view-as guard (migrations 103/109) refuses accepting while a session on this brand is open.
    const code = (err as { code?: string } | null)?.code;
    if (code === 'NV001' || code === 'NV002' || code === 'NV003')
      throw new WorkspaceError(
        'view_as_active',
        'You are viewing this brand as Nudgely support. End that session in the console first, then accept the invitation.',
      );
    throw err;
  }
}

export interface PendingInvitation {
  invitationId: string;
  email: string;
  role: WorkspaceRole;
  expiresAt: Date;
  invitedByEmail: string | null;
}

type Actor = { userId: string; workspaceId: string; role: WorkspaceRole };
const ctxOf = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export async function listPendingInvitations(pool: Pool, actor: Actor): Promise<PendingInvitation[]> {
  assertCan(actor.role, 'members.manage');
  return withWorkspace(pool, ctxOf(actor), async (db) => {
    const r = await db.query<{ id: string; email: string; role: WorkspaceRole; expires_at: Date; invited_by_email: string | null }>(
      `select i.id, i.email, i.role, i.expires_at, u.email as invited_by_email
         from invitations i left join users u on u.id = i.invited_by
        where i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
        order by i.created_at desc`,
    );
    return r.rows.map((x) => ({ invitationId: x.id, email: x.email, role: x.role, expiresAt: x.expires_at, invitedByEmail: x.invited_by_email }));
  });
}

export async function revokeInvitation(pool: Pool, actor: Actor, invitationId: string): Promise<void> {
  assertCan(actor.role, 'members.manage');
  const n = await withWorkspace(pool, ctxOf(actor), async (db) =>
    (await db.query('update invitations set revoked_at = now() where id = $1 and accepted_at is null and revoked_at is null', [invitationId])).rowCount,
  );
  if (!n) throw new WorkspaceError('not_found', 'That invitation no longer exists.');
}

/**
 * Changes a member's role (FR-RBAC-004: audited by the workspace_members trigger).
 * Ownership never moves here: the owner's role can't be changed and nobody can be made owner
 * (ownership transfer is its own flow with re-authentication, FR-RBAC-003).
 */
export async function changeMemberRole(pool: Pool, actor: Actor, targetUserId: string, newRole: Exclude<WorkspaceRole, 'owner'>): Promise<void> {
  assertCan(actor.role, 'members.manage');
  if ((newRole as WorkspaceRole) === 'owner') throw new WorkspaceError('owner_protected', 'Use ownership transfer to make someone the owner.');
  await withWorkspace(pool, ctxOf(actor), async (db) => {
    const target = await db.query<{ role: WorkspaceRole }>(`select role from workspace_members where user_id = $1 and status = 'active'`, [targetUserId]);
    const current = target.rows[0]?.role;
    if (!current) throw new WorkspaceError('not_found', 'That person is not a member.');
    if (current === 'owner') throw new WorkspaceError('owner_protected', "The owner's role can't be changed.");
    await db.query('update workspace_members set role = $2 where user_id = $1', [targetUserId, newRole]);
  });
}

/**
 * Removes a member. Access ends on their next request, because every page and API call checks
 * membership (FR-RBAC-006). Any non-owner may remove themselves (leave the workspace).
 */
export async function removeMember(pool: Pool, actor: Actor, targetUserId: string): Promise<void> {
  if (targetUserId !== actor.userId) assertCan(actor.role, 'members.manage');
  await withWorkspace(pool, ctxOf(actor), async (db) => {
    const target = await db.query<{ role: WorkspaceRole }>('select role from workspace_members where user_id = $1', [targetUserId]);
    const current = target.rows[0]?.role;
    if (!current) throw new WorkspaceError('not_found', 'That person is not a member.');
    if (current === 'owner') throw new WorkspaceError('owner_protected', 'The owner cannot be removed. Transfer ownership first.');
    await db.query('delete from workspace_members where user_id = $1', [targetUserId]);
  });
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

interface InvitationRow {
  invitation_id: string;
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  email: string;
  role: WorkspaceRole;
}

async function findInvitation(db: { query: Pool['query'] }, token: string): Promise<InvitationRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const r = await db.query<InvitationRow>('select * from app.find_invitation($1)', [hashToken(token)]);
  return r.rows[0] ?? null;
}

// Relies on RLS: with only app.user_id set, these rows are the user's own memberships.
const MEMBERSHIP_SQL = `
  select w.id as workspace_id, w.name, w.slug, m.role, w.status, w.trial_ends_at
    from workspace_members m
    join workspaces w on w.id = m.workspace_id
   where m.user_id = app.current_user_id() and m.status = 'active' and w.closed_at is null`;

interface MembershipRow {
  workspace_id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  status: string;
  trial_ends_at: Date | null;
}

function toMembership(r: MembershipRow): Membership {
  return { workspaceId: r.workspace_id, name: r.name, slug: r.slug, role: r.role, status: r.status, trialEndsAt: r.trial_ends_at };
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505' && (err as { constraint?: string }).constraint === constraint;
}
