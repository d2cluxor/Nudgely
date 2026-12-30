import 'server-only';
import { headers } from 'next/headers';
import { redirect, notFound } from 'next/navigation';
import { cache } from 'react';
import {
  membershipBySlug,
  viewAsMembership,
  type Membership,
  type ViewAsMembership,
} from '@nudgely/db';
import { getAuth } from './auth';
import { appPool } from './db';
import { VERIFY_FIRST, needsVerification } from './verification';
import { PATH_HEADER, ViewAsBlockedError, isActionRequest, viewAsRole } from './view-as';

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
}

type MembershipResult = {
  user: Awaited<ReturnType<typeof requireUser>>;
  membership: Membership;
  viewAs?: ViewAsContext;
};

/**
 * Signed-in user + their active membership in /w/[slug]; 404 for non-members (no existence leak).
 *
 * A staff member with an active "view as brand" session gets a stand-in membership instead:
 * analyst (read only) or admin (make changes), never the brand's own users. Each call logs the
 * page or action in the platform and brand audit logs. In read only mode every server action is
 * refused here, before it can call anything outside the database.
 */
export const requireMembership = cache(async (slug: string): Promise<MembershipResult> => {
  const user = await requireUser(`/w/${slug}`);
  const membership = await membershipBySlug(appPool(), user.id, slug);
  if (membership) return { user, membership };
  const viewAs = await viewAsFor(user.id, slug);
  if (!viewAs) notFound();
  return viewAs.result(user);
});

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
  if (action && v.effectiveMode === 'read')
    throw new ViewAsBlockedError('Nudgely support is viewing this brand read only.');
  return {
    result: (user: MembershipResult['user']): MembershipResult => ({
      user,
      membership: toMembership(v),
      viewAs: {
        sessionId: v.id,
        mode: v.effectiveMode,
        expiresAt: v.expiresAt,
        brandName: v.name,
      },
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

/** For actions that send or connect: an error message if the user must verify their email first. */
export async function verificationBlock(slug: string): Promise<string | null> {
  const { user } = await requireMembership(slug);
  return needsVerification(user) ? VERIFY_FIRST : null;
}
