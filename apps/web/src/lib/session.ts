import 'server-only';
import { headers } from 'next/headers';
import { redirect, notFound } from 'next/navigation';
import { cache } from 'react';
import { membershipBySlug, type Membership } from '@nudgely/db';
import { getAuth } from './auth';
import { appPool } from './db';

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

/** Signed-in user + their active membership in /w/[slug]; 404 for non-members (no existence leak). */
export const requireMembership = cache(
  async (
    slug: string,
  ): Promise<{ user: Awaited<ReturnType<typeof requireUser>>; membership: Membership }> => {
    const user = await requireUser(`/w/${slug}`);
    const membership = await membershipBySlug(appPool(), user.id, slug);
    if (!membership) notFound();
    return { user, membership };
  },
);
