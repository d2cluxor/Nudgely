'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  StaffError,
  STAFF_LEVELS,
  assignBrand,
  leaveBrand,
  openBrand,
  removeStaff,
  setBrandSuspended,
  setStaff,
  type StaffLevel,
  ViewAsError,
  endViewAs,
  parseTicketNumber,
  startViewAs,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

function friendly(err: unknown): FormState {
  if (err instanceof StaffError) return { error: err.message };
  throw err;
}

/** Joins the brand as "Nudgely team" admin, then opens its dashboard. */
export async function openBrandAction(
  workspaceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  return openBrandTo(workspaceId, form, '');
}

/** Same as opening the dashboard, but lands on the brand's guided setup. */
export async function openBrandSetupAction(
  workspaceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  return openBrandTo(workspaceId, form, '/setup');
}

async function openBrandTo(
  workspaceId: string,
  form: FormData,
  path: '' | '/setup',
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer', 'sales']);
  const reason = String(form.get('reason') ?? '');
  let slug: string;
  try {
    slug = await openBrand(appPool(), user.id, workspaceId, reason);
  } catch (err) {
    return { ...friendly(err), values: { reason } };
  }
  redirect(`/w/${slug}${path}`);
}

export async function leaveBrandAction(workspaceId: string): Promise<FormState> {
  const { user } = await requireStaff();
  await leaveBrand(appPool(), user.id, workspaceId);
  revalidatePath(`/admin/brands/${workspaceId}`);
  return { ok: true };
}

export async function setSuspendedAction(
  workspaceId: string,
  suspend: boolean,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const reason = String(form.get('reason') ?? '');
  try {
    await setBrandSuspended(appPool(), user.id, workspaceId, suspend, reason);
  } catch (err) {
    return { ...friendly(err), values: { reason } };
  }
  revalidatePath(`/admin/brands/${workspaceId}`);
  revalidatePath('/admin/brands');
  return { ok: true };
}

export async function setStaffAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const email = String(form.get('email') ?? '').trim();
  const level = String(form.get('level') ?? '') as StaffLevel;
  if (!email.includes('@')) return { error: 'Enter their email address.', values: { email } };
  if (!STAFF_LEVELS.includes(level)) return { error: 'Choose a role.', values: { email } };
  try {
    await setStaff(appPool(), user.id, email, level);
  } catch (err) {
    return { ...friendly(err), values: { email } };
  }
  revalidatePath('/admin/team');
  return { ok: true };
}

export async function removeStaffAction(staffId: string): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const ok = await removeStaff(appPool(), user.id, staffId);
  revalidatePath('/admin/team');
  return ok ? { ok: true } : { error: 'Could not remove them.' };
}

export async function assignBrandAction(
  workspaceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const staffId = String(form.get('staff_id') ?? '');
  const ok = await assignBrand(appPool(), user.id, staffId, workspaceId, true);
  revalidatePath(`/admin/brands/${workspaceId}`);
  return ok ? { ok: true } : { error: 'Choose a sales person.' };
}

export async function unassignBrandAction(
  workspaceId: string,
  staffId: string,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  await assignBrand(appPool(), user.id, staffId, workspaceId, false);
  revalidatePath(`/admin/brands/${workspaceId}`);
  revalidatePath('/admin/team');
  return { ok: true };
}

/**
 * Starts a "view as brand" session (migration 103) and opens the brand's dashboard as yourself.
 * Read only unless "make changes" is chosen, which the database allows only for owner/developer
 * staff while the brand allows it. Time-limited; one session at a time.
 */
export async function startViewAsAction(
  workspaceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff();
  const reason = String(form.get('reason') ?? '');
  const ticketRaw = String(form.get('ticket') ?? '');
  const mode = form.get('mode') === 'write' ? 'write' : 'read';
  const minutes = Number(form.get('minutes')) || 30;
  const values = { reason, ticket: ticketRaw };
  let slug: string;
  try {
    const ticket = parseTicketNumber(ticketRaw);
    slug = (await startViewAs(appPool(), user.id, { workspaceId, reason, mode, ticket, minutes }))
      .slug;
  } catch (err) {
    if (err instanceof ViewAsError) return { error: err.message, values };
    return { ...friendly(err), values };
  }
  // The browser opens the brand with a plain page load (not a redirect from this action), so the
  // first brand page is not rendered inside a form submission, which read only mode refuses.
  return { ok: true, values: { open: `/w/${slug}` } };
}

/**
 * Ends the caller's view-as session (from the console or the brand app's banner). Works for a
 * staff member who was removed meanwhile too, so it only needs a signed-in user.
 */
export async function endViewAsAction(workspaceId?: string): Promise<void> {
  const user = await requireUser('/admin');
  await endViewAs(appPool(), user.id);
  revalidatePath('/admin', 'layout');
  const ok = workspaceId && /^[0-9a-f-]{36}$/i.test(workspaceId);
  redirect(ok ? `/admin/brands/${workspaceId}` : '/admin');
}
