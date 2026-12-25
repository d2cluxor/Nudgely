'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  ContactError,
  changeConsentManually,
  setContactBirthday,
  upsertContact,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { identityHasher } from '@/lib/keys';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

function text(form: FormData, key: string): string {
  return String(form.get(key) ?? '').trim();
}

function friendly(err: unknown): FormState | null {
  if (err instanceof ContactError) return { error: err.message };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot do that.' };
  return null;
}

export async function addContactAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = Object.fromEntries(
    ['firstName', 'lastName', 'phone', 'email', 'tags'].map((k) => [k, text(form, k)]),
  );
  const tags = text(form, 'tags')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 20);
  let target: string;
  try {
    const r = await upsertContact(
      appPool(),
      identityHasher(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      {
        firstName: text(form, 'firstName') || null,
        lastName: text(form, 'lastName') || null,
        phone: text(form, 'phone') || null,
        email: text(form, 'email') || null,
        tags,
        source: 'manual',
      },
    );
    const notes: string[] = [];
    if (!r.created) notes.push('existing');
    if (r.phoneInvalid) notes.push('phone_invalid');
    if (r.conflicts.length) notes.push('conflict');
    target = `/w/${slug}/audience/${r.contactId}${notes.length ? `?notice=${notes.join(',')}` : ''}`;
  } catch (err) {
    const f = friendly(err);
    if (f) return { ...f, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/audience`);
  redirect(target);
}

export async function changeConsentAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const channel = text(form, 'channel');
  const purpose = text(form, 'purpose');
  const action = text(form, 'action');
  if (
    !['whatsapp', 'email'].includes(channel) ||
    !['marketing', 'transactional'].includes(purpose) ||
    !['grant', 'withdraw'].includes(action)
  ) {
    return { error: 'Choose a channel, purpose and change.' };
  }
  try {
    await changeConsentManually(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      contactId,
      {
        channel: channel as 'whatsapp' | 'email',
        purpose: purpose as 'marketing' | 'transactional',
        action: action as 'grant' | 'withdraw',
        note: text(form, 'note'),
      },
    );
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
  revalidatePath(`/w/${slug}/audience/${contactId}`);
  revalidatePath(`/w/${slug}/audience`);
  return { ok: true };
}

export async function setBirthdayAction(
  slug: string,
  contactId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    const saved = await setContactBirthday(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      contactId,
      text(form, 'birthday') || null,
    );
    revalidatePath(`/w/${slug}/audience/${contactId}`);
    return { values: { saved: saved ?? '' } };
  } catch (err) {
    const f = friendly(err);
    if (f) return f;
    throw err;
  }
}
