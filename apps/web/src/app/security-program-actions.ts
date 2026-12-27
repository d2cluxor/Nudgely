'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  SecurityProgramError,
  addFindingNote,
  addIncidentNote,
  completeStaffReview,
  decideStaffAccess,
  recordTaskDone,
  saveFinding,
  saveIncident,
  startStaffReview,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { istLocalToIso } from '@/lib/ist';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

// Console actions for the ISO 27001 / SOC 2 programme (C11). The user always comes from the
// session (requireStaff); Postgres checks the staff level again in every function.

const BASE = '/admin/compliance';

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof SecurityProgramError) return { error: err.message, values };
  throw err;
}

const str = (form: FormData, k: string) => String(form.get(k) ?? '');

/** Today in India time, yyyy-mm-dd. */
function istToday(): string {
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
}

export async function markTaskDoneAction(
  key: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const values = {
    doneOn: str(form, 'doneOn'),
    notes: str(form, 'notes'),
    evidenceUrl: str(form, 'evidenceUrl'),
  };
  try {
    await recordTaskDone(appPool(), user.id, { key, ...values }, istToday());
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(BASE);
  return { ok: true };
}

export async function startStaffReviewAction(): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  try {
    await startStaffReview(appPool(), user.id);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`${BASE}/access-review`);
  revalidatePath(BASE);
  return { ok: true };
}

export async function decideStaffAccessAction(
  reviewId: string,
  adminUserId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const values = { note: str(form, 'note'), newLevel: str(form, 'newLevel') };
  try {
    await decideStaffAccess(appPool(), user.id, {
      reviewId,
      adminUserId,
      decision: str(form, 'decision'),
      ...values,
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(`${BASE}/access-review`);
  revalidatePath('/admin/team');
  return { ok: true };
}

export async function completeStaffReviewAction(
  reviewId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const notes = str(form, 'notes');
  try {
    await completeStaffReview(appPool(), user.id, reviewId, notes);
  } catch (err) {
    return failure(err, { notes });
  }
  revalidatePath(`${BASE}/access-review`);
  revalidatePath(BASE);
  return { ok: true };
}

const INCIDENT_FIELDS = [
  'title',
  'severity',
  'status',
  'detectedAt',
  'summary',
  'certInReportedAt',
  'dpdpNotifiedAt',
  'brandsAffected',
  'rootCause',
  'actions',
] as const;
const DATETIME_FIELDS = new Set(['detectedAt', 'certInReportedAt', 'dpdpNotifiedAt']);

/** Creates (id null) or updates an incident. Date and time inputs are read as India time. */
export async function saveIncidentAction(
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const values: Record<string, string> = {};
  for (const k of INCIDENT_FIELDS) values[k] = str(form, k);
  values.personalData = form.get('personalData') === 'on' ? 'on' : '';
  values.certInReportable = form.get('certInReportable') === 'on' ? 'on' : '';
  const input: Record<string, unknown> = { ...values };
  for (const k of DATETIME_FIELDS) {
    const raw = values[k]!;
    // A bad value is passed through so the data layer names the field in its message.
    input[k] = raw ? (istLocalToIso(raw) ?? raw) : '';
  }
  let saved: string;
  try {
    saved = await saveIncident(appPool(), user.id, id, input);
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(`${BASE}/incidents`);
  revalidatePath(BASE);
  if (!id) redirect(`${BASE}/incidents/${saved}`);
  revalidatePath(`${BASE}/incidents/${id}`);
  return { ok: true };
}

export async function addIncidentNoteAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const note = str(form, 'note');
  try {
    await addIncidentNote(appPool(), user.id, id, note);
  } catch (err) {
    return failure(err, { note });
  }
  revalidatePath(`${BASE}/incidents/${id}`);
  return { ok: true };
}

// Audit findings (E10) ---------------------------------------------------------------------------

const FINDING_FIELDS = [
  'title',
  'source',
  'sourceRef',
  'control',
  'severity',
  'status',
  'description',
  'remediation',
  'riskAcceptance',
  'evidenceUrl',
  'ownerStaff',
  'dueOn',
] as const;

export async function saveFindingAction(
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const values: Record<string, string> = {};
  for (const k of FINDING_FIELDS) values[k] = str(form, k);
  let saved: string;
  try {
    saved = await saveFinding(appPool(), user.id, id, values);
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(`${BASE}/findings`);
  revalidatePath(BASE);
  if (!id) redirect(`${BASE}/findings/${saved}`);
  revalidatePath(`${BASE}/findings/${id}`);
  return { ok: true };
}

export async function addFindingNoteAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner', 'developer']);
  const note = str(form, 'note');
  try {
    await addFindingNote(appPool(), user.id, id, note);
  } catch (err) {
    return failure(err, { note });
  }
  revalidatePath(`${BASE}/findings/${id}`);
  return { ok: true };
}
