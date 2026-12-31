import 'server-only';
import { headers } from 'next/headers';
import { redirect, notFound } from 'next/navigation';
import { cache } from 'react';
import {
  isJourneyLive,
  membershipBySlug,
  viewAsMembership,
  type Membership,
  type ViewAsMembership,
} from '@nudgely/db';
import { getAuth } from './auth';
import { appPool } from './db';
import { VERIFY_FIRST, needsVerification } from './verification';
import {
  PATH_HEADER,
  VIEW_AS_DIGEST,
  ViewAsBlockedError,
  ViewAsSendBlockedError,
  isActionRequest,
  viewAsBlocksLiveJourneyChange,
  viewAsRole,
} from './view-as';

/** Current Better Auth session (cached per request). */
export const getSession = cache(async () => {
  const h = await headers(); // read request headers first: marks the route dynamic before any DB work
  return getAuth().api.getSession({ headers: h });
});

/** Signed-in user or redirect to /login, remembering where they were going. */
export async function requireUser(next?: string) {
  const session = await getSession();
  if (!session) redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login');
  return session.user;
}

/** A Nudgely staff member viewing this brand (migration 103); absent for real members. */
export interface ViewAsContext {
  sessionId: string;
  mode: 'read' | 'write';
  expiresAt: string;
  brandName: string;
  /** 109: the brand lets support read the inbox (always read only). */
  inbox: boolean;
  /** 109: ...with customers' phone numbers and emails shown (else masked). */
  inboxContacts: boolean;
  /** 113: this staff member's level may read brand chats (not sales). */
  staffInbox: boolean;
}

type MembershipResult = {
  user: Awaited<ReturnType<typeof requireUser>>;
  membership: Membership;
  viewAs?: ViewAsContext;
};

/** Resolved once per request; `readOnlyAction` marks a server action in a read-only session. */
type Resolved = MembershipResult & { readOnlyAction?: true };

/**
 * Signed-in user + their active membership in /w/[slug]; 404 for non-members (no existence leak).
 *
 * A staff member with an active "view as brand" session gets a stand-in membership instead:
 * analyst (read only) or admin (make changes), never the brand's own users. Each call logs the
 * page or action in the platform and brand audit logs. In read only mode every server action is
 * refused here, before it can call anything outside the database.
 */
export async function requireMembership(slug: string): Promise<MembershipResult> {
  const r = await resolveMembership(slug);
  if (r.readOnlyAction)
    throw new ViewAsBlockedError(
      'Nudgely support is viewing this brand read only.',
      VIEW_AS_DIGEST.readOnly,
    );
  return strip(r);
}

const resolveMembership = cache(async (slug: string): Promise<Resolved> => {
  const user = await requireUser(`/w/${slug}`);
  const membership = await membershipBySlug(appPool(), user.id, slug);
  if (membership) return { user, membership };
  const viewAs = await viewAsFor(user.id, slug);
  if (!viewAs) notFound();
  return viewAs.result(user);
});

function strip(r: Resolved): MembershipResult {
  return r.viewAs
    ? { user: r.user, membership: r.membership, viewAs: r.viewAs }
    : { user: r.user, membership: r.membership };
}

async function viewAsFor(userId: string, slug: string) {
  const h = await headers();
  const path = h.get(PATH_HEADER);
  // Route handlers (downloads and exports) skip the proxy, so they carry no path: no view-as there.
  if (!path || (path !== `/w/${slug}` && !path.startsWith(`/w/${slug}/`))) return null;
  const action = isActionRequest(h);
  const v = await viewAsMembership(appPool(), userId, slug, {
    path: path.slice(0, 300),
    kind: action ? 'action' : 'view',
  });
  if (!v) return null;
  if ('expired' in v) redirect(`/admin/brands/${v.workspaceId}?viewAs=ended`);
  // The console needs a fresh second-factor code; so does viewing a brand from it.
  const { mfaState, staffMfaRequired } = await import('./mfa');
  if (staffMfaRequired() && !(await mfaState())?.sessionFresh)
    redirect('/account/verify?next=/admin');
  return {
    result: (user: MembershipResult['user']): Resolved => ({
      user,
      membership: toMembership(v),
      viewAs: {
        sessionId: v.id,
        mode: v.effectiveMode,
        expiresAt: v.expiresAt,
        brandName: v.name,
        inbox: v.inbox === true,
        inboxContacts: v.inboxContacts === true,
        staffInbox: v.staffInbox === true,
      },
      // In read only mode every server action is refused (requireMembership throws), before it
      // can call anything outside the database.
      ...(action && v.effectiveMode === 'read' ? { readOnlyAction: true as const } : {}),
    }),
  };
}

function toMembership(v: ViewAsMembership): Membership {
  return {
    workspaceId: v.workspaceId,
    name: v.name,
    slug: v.slug,
    role: viewAsRole(v.effectiveMode),
    status: v.brandStatus,
    trialEndsAt: v.trialEndsAt ? new Date(v.trialEndsAt) : null,
  };
}

/**
 * requireMembership for areas view-as may never use, whatever the mode: billing, payment
 * gateways and provider credentials, API keys / OAuth / webhooks, team and roles, exports,
 * erasure and sending campaigns. Action files in those areas import this instead.
 */
export async function requireRealMembership(slug: string): Promise<MembershipResult> {
  const r = await requireMembership(slug);
  if (r.viewAs) throw new ViewAsBlockedError();
  return r;
}

/**
 * 109: for anything that starts sending to the brand's customers: turning a journey or playbook
 * on, launching, scheduling, approving or resuming a campaign, test sends, replies, calls, ad
 * launches, group posts and invites, the voice agent's outbound calls. Refuses every view-as
 * session (make changes included) with "Staff can't start sending for a brand"; editing drafts
 * and settings still uses requireMembership. The database guard (NV003) is the second wall.
 */
export async function requireNoSendDuringViewAs(slug: string): Promise<MembershipResult> {
  const r = await requireMembership(slug);
  if (r.viewAs) throw new ViewAsSendBlockedError();
  return r;
}

/**
 * 113: for publishing a new version onto a journey, or applying a playbook update to it. During a
 * view-as session (make changes included) this is refused with "Staff can't start sending for a
 * brand" when the journey is on: it would change what customers receive. Drafts and paused
 * journeys are unaffected. The database guard (NV003 on a live journey's active_version_id) is the
 * second wall.
 */
export async function requireNoLiveJourneyChangeDuringViewAs(
  slug: string,
  journeyId: string,
): Promise<MembershipResult> {
  const r = await requireMembership(slug);
  if (r.viewAs) {
    const live = await isJourneyLive(
      appPool(),
      { workspaceId: r.membership.workspaceId, userId: r.user.id },
      journeyId,
    );
    if (viewAsBlocksLiveJourneyChange(r.viewAs, live ? 'active' : null))
      throw new ViewAsSendBlockedError();
  }
  return r;
}

/**
 * 109: for harmless automatic writes (marking notifications or release notes read, dismissing a
 * banner, "seen" markers). Returns null during any view-as session, without throwing even in read
 * only mode, so the caller skips the write silently and the brand's own read state never changes.
 */
export async function membershipUnlessViewAs(slug: string): Promise<MembershipResult | null> {
  const r = await resolveMembership(slug);
  return r.viewAs ? null : strip(r);
}

/** For actions that send or connect: an error message if the user must verify their email first. */
export async function verificationBlock(slug: string): Promise<string | null> {
  const { user } = await requireMembership(slug);
  return needsVerification(user) ? VERIFY_FIRST : null;
}
