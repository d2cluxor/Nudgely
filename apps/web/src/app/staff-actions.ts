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
} from '@nudgely/db';
import { appPool } from '@/lib/db';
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
