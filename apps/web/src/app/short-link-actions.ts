'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  createShortLink,
  deleteShortLink,
  savePosterKit,
  setPosterLogo,
  setShortLinkPaused,
  updateShortLink,
  ShortLinkError,
  type ShortLinkForm,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { normalizeLogo } from '@/lib/posters';
import { requireMembership } from '@/lib/session';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export type ShortLinkFormState = { error?: string; ok?: boolean; createdId?: string };

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const linkHost = () => new URL(linkBase()).host;
const listPath = (slug: string) => `/w/${slug}/settings/grow/links`;

function friendly(err: unknown): string | null {
  if (err instanceof ShortLinkError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

/** An expiry typed as a date in India: the link stops at the end of that day (IST). */
function expiryFrom(form: FormData): string | null {
  const d = str(form, 'expiresOn');
  if (!d) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T23:59:59+05:30` : 'invalid';
}

function formFields(form: FormData): Omit<ShortLinkForm, 'slug'> {
  return {
    name: str(form, 'name'),
    kind: str(form, 'kind'),
    url: str(form, 'url'),
    channelAccountId: str(form, 'channelAccountId') || null,
    waText: str(form, 'waText') || null,
    entryPointId: str(form, 'entryPointId') || null,
    utm: {
      source: str(form, 'utmSource'),
      medium: str(form, 'utmMedium'),
      campaign: str(form, 'utmCampaign'),
      term: str(form, 'utmTerm'),
      content: str(form, 'utmContent'),
    },
    expiresAt: expiryFrom(form),
  };
}

export async function createShortLinkAction(
  slug: string,
  _prev: ShortLinkFormState,
  form: FormData,
): Promise<ShortLinkFormState> {
  try {
    const l = await createShortLink(
      appPool(),
      await actorFor(slug),
      { ...formFields(form), slug: str(form, 'slug') || null },
      { linkHost: linkHost() },
    );
    revalidatePath(listPath(slug));
    return { ok: true, createdId: l.id };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function updateShortLinkAction(
  slug: string,
  id: string,
  _prev: ShortLinkFormState,
  form: FormData,
): Promise<ShortLinkFormState> {
  try {
    await updateShortLink(appPool(), await actorFor(slug), id, formFields(form), {
      linkHost: linkHost(),
    });
    revalidatePath(listPath(slug));
    revalidatePath(`${listPath(slug)}/${id}`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function pauseShortLinkAction(
  slug: string,
  id: string,
  paused: boolean,
): Promise<ShortLinkFormState> {
  try {
    await setShortLinkPaused(appPool(), await actorFor(slug), id, paused);
    revalidatePath(listPath(slug));
    revalidatePath(`${listPath(slug)}/${id}`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function deleteShortLinkAction(
  slug: string,
  id: string,
  _prev: ShortLinkFormState,
  form: FormData,
): Promise<ShortLinkFormState> {
  if (str(form, 'confirm') !== 'delete') return { error: 'Type delete to confirm.' };
  try {
    await deleteShortLink(appPool(), await actorFor(slug), id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(listPath(slug));
  redirect(listPath(slug));
}

export async function savePosterKitAction(
  slug: string,
  _prev: ShortLinkFormState,
  form: FormData,
): Promise<ShortLinkFormState> {
  try {
    await savePosterKit(appPool(), await actorFor(slug), {
      color: str(form, 'color'),
      headline: str(form, 'headline'),
      subtext: str(form, 'subtext'),
    });
    revalidatePath(listPath(slug), 'layout');
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Upload (or with remove=on, remove) the poster logo. The file is checked by its bytes. */
export async function posterLogoAction(
  slug: string,
  _prev: ShortLinkFormState,
  form: FormData,
): Promise<ShortLinkFormState> {
  try {
    const actor = await actorFor(slug);
    if (form.get('remove') === 'on') {
      await setPosterLogo(appPool(), actor, null);
    } else {
      const file = form.get('logo');
      if (!(file instanceof File) || !file.size) return { error: 'Choose a logo file.' };
      if (file.size > 5 * 1024 * 1024) return { error: 'The logo must be 5 MB or smaller.' };
      const r = await normalizeLogo(new Uint8Array(await file.arrayBuffer()));
      if (!r.ok) return { error: r.error };
      await setPosterLogo(appPool(), actor, r.logo);
    }
    revalidatePath(listPath(slug), 'layout');
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
