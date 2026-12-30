'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { can, isPartnerAccess, type PartnerAccess } from '@nudgely/core';
import {
  PartnerError,
  WorkspaceError,
  addAgencyMember,
  createAgency,
  createWorkspace,
  leaveClientBrand,
  linkAgency,
  markPartnerPaid,
  myAgency,
  openClientBrand,
  removeAgencyMember,
  setAgencyAccess,
  setPartner,
  unlinkAgency,
  updateAgency,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireRealMembership as requireMembership, requireUser } from '@/lib/session';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

function friendly(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof PartnerError || err instanceof WorkspaceError)
    return { error: err.message, ...(values ? { values } : {}) };
  throw err;
}

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

// Agency ------------------------------------------------------------------------------------------

export async function createAgencyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser('/new-agency');
  const values = {
    name: text(form, 'name'),
    code: text(form, 'code'),
    website: text(form, 'website'),
    contactEmail: text(form, 'contactEmail'),
  };
  try {
    await createAgency(appPool(), user.id, values);
  } catch (err) {
    return friendly(err, values);
  }
  redirect('/agency');
}

export async function updateAgencyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser('/agency/settings');
  const values = {
    name: text(form, 'name'),
    website: text(form, 'website'),
    contactEmail: text(form, 'contactEmail'),
    brandColor: text(form, 'brandColor'),
  };
  try {
    await updateAgency(appPool(), user.id, {
      ...values,
      whiteLabel: form.get('whiteLabel') === 'on',
    });
  } catch (err) {
    return friendly(err, values);
  }
  revalidatePath('/agency', 'layout');
  return { ok: true };
}

export async function addAgencyMemberAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser('/agency/settings');
  const email = text(form, 'email');
  try {
    await addAgencyMember(appPool(), user.id, email);
  } catch (err) {
    return friendly(err, { email });
  }
  revalidatePath('/agency/settings');
  return { ok: true };
}

export async function removeAgencyMemberAction(memberId: string): Promise<FormState> {
  const user = await requireUser('/agency/settings');
  try {
    await removeAgencyMember(appPool(), user.id, memberId);
  } catch (err) {
    return friendly(err);
  }
  revalidatePath('/agency/settings');
  return { ok: true };
}

/** Opens a client brand as an agency seat with the access the brand granted. */
export async function openClientBrandAction(workspaceId: string): Promise<FormState> {
  const user = await requireUser('/agency');
  let slug: string;
  try {
    slug = await openClientBrand(appPool(), user.id, workspaceId);
  } catch (err) {
    return friendly(err);
  }
  redirect(`/w/${slug}`);
}

export async function leaveClientBrandAction(workspaceId: string): Promise<FormState> {
  const user = await requireUser('/agency');
  try {
    await leaveClientBrand(appPool(), user.id, workspaceId);
  } catch (err) {
    return friendly(err);
  }
  revalidatePath('/agency');
  return { ok: true };
}

/** The agency sets up a brand for a client: it owns the brand and links it with full access. */
export async function createClientBrandAction(
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const user = await requireUser('/agency');
  const name = text(form, 'name');
  const values = { name, slug: text(form, 'slug') };
  const agency = await myAgency(appPool(), user.id);
  if (!agency) return { error: 'Create your agency first.', values };
  if (agency.status !== 'active')
    return { error: 'Your agency is paused. Contact Nudgely.', values };
  let slug: string;
  try {
    const ws = await createWorkspace(appPool(), user.id, {
      name,
      slug: values.slug || slugify(name),
    });
    await linkAgency(appPool(), user.id, ws.workspaceId, agency.code, 'admin');
    slug = ws.slug;
  } catch (err) {
    return friendly(err, values);
  }
  redirect(`/w/${slug}/setup`);
}

// Brand side --------------------------------------------------------------------------------------

async function brandAdmin(slug: string) {
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'members.manage')) return null;
  return { user, membership };
}

export async function linkAgencyAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const ctx = await brandAdmin(slug);
  if (!ctx) return { error: 'Only the owner or an admin can do this.' };
  const code = text(form, 'code');
  const access = text(form, 'access');
  if (!isPartnerAccess(access))
    return { error: 'Choose what the agency can do.', values: { code } };
  try {
    await linkAgency(appPool(), ctx.user.id, ctx.membership.workspaceId, code, access);
  } catch (err) {
    return friendly(err, { code });
  }
  revalidatePath(`/w/${slug}/settings/agency`);
  return { ok: true };
}

export async function setAgencyAccessAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const ctx = await brandAdmin(slug);
  if (!ctx) return { error: 'Only the owner or an admin can do this.' };
  const access = text(form, 'access');
  if (!isPartnerAccess(access)) return { error: 'Choose what the agency can do.' };
  try {
    await setAgencyAccess(
      appPool(),
      ctx.user.id,
      ctx.membership.workspaceId,
      access as PartnerAccess,
    );
  } catch (err) {
    return friendly(err);
  }
  revalidatePath(`/w/${slug}/settings/agency`);
  return { ok: true };
}

export async function unlinkAgencyAction(slug: string): Promise<FormState> {
  const ctx = await brandAdmin(slug);
  if (!ctx) return { error: 'Only the owner or an admin can do this.' };
  try {
    await unlinkAgency(appPool(), ctx.user.id, ctx.membership.workspaceId);
  } catch (err) {
    return friendly(err);
  }
  revalidatePath(`/w/${slug}/settings/agency`);
  return { ok: true };
}

// Console -----------------------------------------------------------------------------------------

export async function setPartnerAction(
  partnerId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const status = text(form, 'status') === 'suspended' ? 'suspended' : 'active';
  const rateRaw = text(form, 'rate');
  const reason = text(form, 'reason');
  const values = { rate: rateRaw, reason };
  const rate = rateRaw === '' ? null : Number(rateRaw);
  if (rate !== null && !Number.isFinite(rate))
    return { error: 'Enter the share as a number, or leave it empty.', values };
  try {
    await setPartner(appPool(), user.id, partnerId, { status, rateOverride: rate, reason });
  } catch (err) {
    return friendly(err, values);
  }
  revalidatePath('/admin/partners');
  return { ok: true };
}

export async function markPartnerPaidAction(
  partnerId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const reference = text(form, 'reference');
  try {
    const r = await markPartnerPaid(appPool(), user.id, partnerId, reference);
    if (r.rows === 0) return { error: 'Nothing is waiting to be paid.', values: { reference } };
  } catch (err) {
    return friendly(err, { reference });
  }
  revalidatePath('/admin/partners');
  return { ok: true };
}
