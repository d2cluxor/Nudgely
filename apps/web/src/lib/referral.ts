import 'server-only';
import { cookies } from 'next/headers';
import { PartnerError, linkAgency } from '@nudgely/db';
import { appPool } from './db';

/** Cookie that remembers an agency's invite code until the visitor creates their brand. */
export const REF_COOKIE = 'nudgely_ref';
export const REF_MAX_AGE = 60 * 60 * 24 * 30;

/**
 * After a brand is created from an agency's invite link: credit that agency with no access yet
 * (the brand grants access in Settings → Agency). A stale or wrong code is ignored.
 */
export async function applyReferral(userId: string, workspaceId: string): Promise<void> {
  const jar = await cookies();
  const code = jar.get(REF_COOKIE)?.value;
  if (!code) return;
  jar.delete(REF_COOKIE);
  try {
    await linkAgency(appPool(), userId, workspaceId, code, 'none');
  } catch (err) {
    if (!(err instanceof PartnerError)) throw err;
  }
}

/** The agency code waiting in the cookie, if any (shown on the create-workspace page). */
export async function pendingReferral(): Promise<string | null> {
  return (await cookies()).get(REF_COOKIE)?.value ?? null;
}
