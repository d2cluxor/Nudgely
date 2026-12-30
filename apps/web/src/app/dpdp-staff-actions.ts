'use server';

import { revalidatePath } from 'next/cache';
import { DpdpError } from '@nudgely/core';
import {
  announceSubprocessor,
  draftBreachNotices,
  editBreachDraft,
  getIncident,
  publishDpaVersion,
  sendBreachNotices,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { legalDetails } from '@/lib/legal';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

// Console actions for the DPDP pack (F5). The staff user always comes from the session; Postgres
// checks the staff level again in every function.

const BASE = '/admin/compliance/dpdp';
const str = (form: FormData, k: string) => String(form.get(k) ?? '');
const dateToIso = (v: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00+05:30`).toISOString() : null;

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof DpdpError) return { error: err.message, values };
  throw err;
}

export async function publishDpaAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const values = {
    version: str(form, 'version'),
    title: str(form, 'title'),
    summary: str(form, 'summary'),
    effective: str(form, 'effective'),
  };
  try {
    const n = await publishDpaVersion(appPool(), user.id, {
      version: values.version,
      title: values.title,
      summary: values.summary,
      effectiveAt: dateToIso(values.effective) ?? '',
    });
    revalidatePath(BASE);
    return { ok: true, values: { result: `Published. ${n} brand owners were told.` } };
  } catch (err) {
    return failure(err, values);
  }
}

export async function announceSubprocessorAction(
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
  const change = str(form, 'change') as 'added' | 'changed' | 'removed';
  try {
    await announceSubprocessor(appPool(), user.id, {
      id: str(form, 'id') || null,
      name: str(form, 'name'),
      purpose: str(form, 'purpose'),
      dataCategories: str(form, 'dataCategories'),
      location: str(form, 'location'),
      change,
      summary: str(form, 'summary'),
      effectiveAt: dateToIso(str(form, 'effective')),
    });
    revalidatePath(BASE);
    revalidatePath('/legal/sub-processors');
    return {
      ok: true,
      values: { result: 'Announced. Brand owners get an in-app notice and an email.' },
    };
  } catch (err) {
    return failure(err, values);
  }
}

export async function draftBreachNoticesAction(
  incidentId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const values = { brands: str(form, 'brands'), dataAffected: str(form, 'dataAffected') };
  try {
    const i = await getIncident(appPool(), user.id, incidentId);
    if (!i) return { error: 'Incident not found.' };
    const brandIds = values.brands.split(/[\s,]+/).filter(Boolean);
    const n = await draftBreachNotices(appPool(), user.id, i, {
      brandIds,
      dataAffected: values.dataAffected || null,
      contactEmail: legalDetails().securityEmail,
    });
    revalidatePath(`${BASE}?incident=${incidentId}`);
    return { ok: true, values: { result: `${n} drafts saved. Check them, then send.` } };
  } catch (err) {
    return failure(err, values);
  }
}

export async function editBreachDraftAction(
  incidentId: string,
  workspaceId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const text = {
    whatHappened: str(form, 'whatHappened'),
    dataAffected: str(form, 'dataAffected'),
    stepsTaken: str(form, 'stepsTaken'),
    contact: str(form, 'contact'),
  };
  try {
    await editBreachDraft(appPool(), user.id, incidentId, workspaceId, text);
    return { ok: true, values: { result: 'Draft saved.' } };
  } catch (err) {
    return failure(err, text);
  }
}

export async function sendBreachNoticesAction(
  incidentId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  if (form.get('confirm') !== 'SEND') return { error: 'Type SEND to confirm.' };
  try {
    const n = await sendBreachNotices(appPool(), user.id, incidentId, null);
    revalidatePath(BASE);
    return {
      ok: true,
      values: { result: `Sent to ${n} brands. Each brand's owners and admins were told.` },
    };
  } catch (err) {
    return failure(err);
  }
}
