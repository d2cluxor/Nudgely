'use server';

import { revalidatePath } from 'next/cache';
import { PartnerError, clearBrandMarkup, markMarkupPaid, setAgencyMarkup } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

/** Agency markup (E6): the agency owner's pricing, and staff payouts of collected markup. */

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();

function friendly(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof PartnerError) return { error: err.message, ...(values ? { values } : {}) };
  throw err;
}

function markupValues(form: FormData) {
  return {
    planPercent: text(form, 'planPercent'),
    messagePercent: text(form, 'messagePercent'),
    monthlyFeeInr: text(form, 'monthlyFeeInr'),
  };
}

export async function setDefaultMarkupAction(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser('/agency/pricing');
  const values = markupValues(form);
  try {
    await setAgencyMarkup(appPool(), user.id, null, values);
  } catch (err) {
    return friendly(err, values);
  }
  revalidatePath('/agency/pricing');
  return { ok: true };
}

export async function setBrandMarkupAction(
  brandId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const user = await requireUser('/agency/pricing');
  const values = markupValues(form);
  try {
    await setAgencyMarkup(appPool(), user.id, brandId, values);
  } catch (err) {
    return friendly(err, values);
  }
  revalidatePath('/agency/pricing');
  return { ok: true };
}

export async function clearBrandMarkupAction(brandId: string): Promise<FormState> {
  const user = await requireUser('/agency/pricing');
  try {
    await clearBrandMarkup(appPool(), user.id, brandId);
  } catch (err) {
    return friendly(err);
  }
  revalidatePath('/agency/pricing');
  return { ok: true };
}

export async function markMarkupPaidAction(
  partnerId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const reference = text(form, 'reference');
  try {
    const r = await markMarkupPaid(appPool(), user.id, partnerId, reference);
    if (r.rows === 0) return { error: 'No markup is waiting to be paid.', values: { reference } };
  } catch (err) {
    return friendly(err, { reference });
  }
  revalidatePath('/admin/partners');
  return { ok: true };
}
