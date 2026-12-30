'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { CONSENT_REGISTER_CHANNELS, DpdpError } from '@nudgely/core';
import {
  ErasureError,
  acceptDpa,
  acknowledgeBreachNotice,
  addConsentManager,
  correctRightsContact,
  createRightsRequest,
  eraseForRightsRequest,
  linkRightsContact,
  rotatePublicRequestLink,
  savePrivacySettings,
  setConsentManagerStatus,
  submitPublicRightsRequest,
  updateRightsStatus,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

// Settings → Privacy (F5: DPDP + TRAI). The user always comes from the session.

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof DpdpError || err instanceof ErasureError)
    return { error: err.message, values };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot do that.', values };
  throw err;
}

const str = (form: FormData, k: string) => String(form.get(k) ?? '');
const paths = (slug: string) => {
  revalidatePath(`/w/${slug}/settings/privacy`);
};

export async function acceptDpaAction(
  slug: string,
  version: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  if (form.get('agree') !== 'yes')
    return { error: 'Tick the box to confirm you have read the agreement.' };
  try {
    await acceptDpa(appPool(), await actorFor(slug), version);
  } catch (err) {
    return failure(err);
  }
  paths(slug);
  return { ok: true, values: { result: `Accepted version ${version}.` } };
}

export async function savePrivacySettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
  try {
    await savePrivacySettings(appPool(), await actorFor(slug), {
      expiry: Object.fromEntries(
        CONSENT_REGISTER_CHANNELS.map((c) => [c, str(form, `expiry_${c}`)]),
      ),
      rightsDueDays: str(form, 'rightsDueDays'),
      grievanceName: str(form, 'grievanceName'),
      grievanceEmail: str(form, 'grievanceEmail'),
      grievancePhone: str(form, 'grievancePhone'),
      publicRequests: form.get('publicRequests') === 'on',
    });
  } catch (err) {
    return failure(err, values);
  }
  paths(slug);
  return { ok: true, values: { result: 'Saved.' } };
}

export async function rotateRequestLinkAction(slug: string): Promise<FormState> {
  try {
    await rotatePublicRequestLink(appPool(), await actorFor(slug));
  } catch (err) {
    return failure(err);
  }
  paths(slug);
  return { ok: true, values: { result: 'New link made. The old link no longer works.' } };
}

export async function addConsentManagerAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    const r = await addConsentManager(appPool(), credentialVault(), await actorFor(slug), {
      name: str(form, 'name'),
      registrationNo: str(form, 'registrationNo'),
      algorithm: str(form, 'algorithm'),
      publicKeyPem: str(form, 'publicKeyPem'),
      keyId: str(form, 'keyId'),
      channels: form.getAll('channels').map(String),
    });
    paths(slug);
    return {
      ok: true,
      values: {
        result: `Added. Its endpoint is /api/consent-manager/${r.id}`,
        ...(r.secret ? { secret: r.secret } : {}),
      },
    };
  } catch (err) {
    return failure(err);
  }
}

export async function setConsentManagerStatusAction(
  slug: string,
  id: string,
  status: 'active' | 'disabled',
): Promise<FormState> {
  try {
    await setConsentManagerStatus(appPool(), await actorFor(slug), id, status);
  } catch (err) {
    return failure(err);
  }
  paths(slug);
  return { ok: true, values: { result: status === 'active' ? 'Turned on.' : 'Turned off.' } };
}

export async function createRightsRequestAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
  let id: string;
  try {
    id = (
      await createRightsRequest(appPool(), await actorFor(slug), {
        kind: str(form, 'kind'),
        name: str(form, 'name'),
        email: str(form, 'email'),
        phone: str(form, 'phone'),
        details: str(form, 'details'),
        verification: str(form, 'verification'),
      })
    ).id;
  } catch (err) {
    return failure(err, values);
  }
  paths(slug);
  redirect(`/w/${slug}/settings/privacy/requests/${id}`);
}

const reqPath = (slug: string, id: string) => `/w/${slug}/settings/privacy/requests/${id}`;

export async function linkRightsContactAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    await linkRightsContact(appPool(), await actorFor(slug), id, str(form, 'contactId'));
  } catch (err) {
    return failure(err);
  }
  revalidatePath(reqPath(slug, id));
  return { ok: true, values: { result: 'Linked.' } };
}

export async function updateRightsStatusAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = { note: str(form, 'note') };
  try {
    await updateRightsStatus(appPool(), await actorFor(slug), id, {
      status: str(form, 'status'),
      note: values.note,
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(reqPath(slug, id));
  paths(slug);
  return { ok: true, values: { result: 'Updated.' } };
}

export async function correctRightsContactAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const fields: Record<string, string> = {};
  for (const f of ['firstName', 'lastName', 'email', 'city'])
    if (form.has(f)) fields[f] = str(form, f);
  try {
    const changed = await correctRightsContact(appPool(), await actorFor(slug), id, fields);
    revalidatePath(reqPath(slug, id));
    return { ok: true, values: { result: `Saved: ${changed.join(', ')}.` } };
  } catch (err) {
    return failure(err, fields);
  }
}

export async function eraseForRightsRequestAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  if (form.get('confirm') !== 'ERASE')
    return { error: 'Type ERASE to confirm. Erasure cannot be undone.' };
  try {
    await eraseForRightsRequest(appPool(), await actorFor(slug), id);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(reqPath(slug, id));
  return { ok: true, values: { result: 'Erased. The certificate of erasure is ready.' } };
}

export async function acknowledgeBreachAction(slug: string, id: string): Promise<FormState> {
  try {
    await acknowledgeBreachNotice(appPool(), await actorFor(slug), id);
  } catch (err) {
    return failure(err);
  }
  paths(slug);
  return { ok: true, values: { result: 'Marked as read.' } };
}

// ---- Public request form (no sign-in) --------------------------------------------------------

export async function submitPublicRequestAction(
  formToken: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    kind: str(form, 'kind'),
    name: str(form, 'name'),
    email: str(form, 'email'),
    phone: str(form, 'phone'),
    details: str(form, 'details'),
  };
  try {
    const base = (
      process.env.APP_BASE_URL ||
      process.env.BETTER_AUTH_URL ||
      'http://localhost:3000'
    ).replace(/\/+$/, '');
    const ok = await submitPublicRightsRequest(appPool(), { formToken, ...values }, base);
    if (!ok) return { error: 'This request form is not available.', values };
  } catch (err) {
    return failure(err, values);
  }
  return {
    ok: true,
    values: {
      result:
        'Thank you. We have emailed a link to that address. Click it within 24 hours to confirm your request.',
    },
  };
}
