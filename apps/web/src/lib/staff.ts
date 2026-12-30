import 'server-only';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { claimFirstOwner, staffMe, type StaffLevel, type StaffMe } from '@nudgely/db';
import { appPool } from './db';
import { mfaState, staffMfaRequired } from './mfa';
import { getSession, requireUser } from './session';
import { verificationEnforced } from './verification';

/** Emails allowed to become the first owner (PLATFORM_OWNER_EMAILS, comma separated). */
export function ownerEmails(env: Record<string, string | undefined> = process.env): string[] {
  return (env.PLATFORM_OWNER_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * The signed-in user's staff record. The first time an address in PLATFORM_OWNER_EMAILS opens
 * the console it becomes the owner, but only while no owner exists (checked in Postgres).
 */
export const currentStaff = cache(async (): Promise<StaffMe | null> => {
  const user = await requireUser('/admin');
  const me = await staffMe(appPool(), user.id);
  if (me) return me;
  if (!ownerEmails().includes(user.email.toLowerCase())) return null;
  if (!(await claimFirstOwner(appPool(), user.id, verificationEnforced()))) return null;
  return staffMe(appPool(), user.id);
});

/** Staff member with one of the levels, else 404 (brand users never learn the console exists). */
export async function requireStaff(levels?: StaffLevel[]) {
  const user = await requireUser('/admin');
  const staff = await currentStaff();
  if (!staff || (levels && !levels.includes(staff.level))) notFound();
  // The console can open any brand, so it needs two-step sign-in and a fresh code per session.
  if (staffMfaRequired()) {
    const mfa = await mfaState();
    if (!mfa?.enabled) redirect('/account/security?for=console');
    if (!mfa.sessionFresh) redirect('/account/verify?next=/admin');
  }
  return { user, staff };
}

export const can = {
  seeRevenue: (l: StaffLevel) => l === 'owner',
  manageStaff: (l: StaffLevel) => l === 'owner',
  suspend: (l: StaffLevel) => l === 'owner',
  assign: (l: StaffLevel) => l === 'owner',
  openBrand: (l: StaffLevel) => l !== 'support',
  health: (l: StaffLevel) => l === 'owner' || l === 'developer',
  audit: (l: StaffLevel) => l === 'owner',
  /** ISO 27001 / SOC 2 programme: view, record task runs and incidents. */
  compliance: (l: StaffLevel) => l === 'owner' || l === 'developer',
  /** Start and decide staff access reviews, export evidence. */
  complianceOwner: (l: StaffLevel) => l === 'owner',
  /** Release notes (E9): owner and developer write and publish; sales and support read. */
  writeReleaseNotes: (l: StaffLevel) => l === 'owner' || l === 'developer',
  /** F4 support desk and status page: owner, developer and support staff. */
  support: (l: StaffLevel) => l !== 'sales',
  /** F4: approving wallet refunds moves money, so only owners. */
  approveRefunds: (l: StaffLevel) => l === 'owner',
};

/**
 * requireStaff for route handlers: returns the user id, or the HTTP status to answer with
 * (no redirects or 404 pages in a file download).
 */
export async function staffForRoute(
  levels: StaffLevel[],
): Promise<{ userId: string } | { status: 401 | 403 | 404 }> {
  const session = await getSession();
  if (!session) return { status: 401 };
  const staff = await staffMe(appPool(), session.user.id);
  if (!staff || !levels.includes(staff.level)) return { status: 404 };
  if (staffMfaRequired()) {
    const mfa = await mfaState();
    if (!mfa?.sessionFresh) return { status: 403 };
  }
  return { userId: session.user.id };
}
