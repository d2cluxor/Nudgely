'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { adsProviderFor, adsSandboxMode } from '@nudgely/adapters';
import { parseTargeting, type AdPlacement, type PromotionInput } from '@nudgely/core';
import type { GeoOption } from '@nudgely/core/ports';
import {
  AdPromotionError,
  approveAndLaunchPromotion,
  cancelPromotion,
  chooseAdAccount,
  connectAdsToken,
  createPromotion,
  disconnectAdAccount,
  estimatePromotionReach,
  refreshPromotion,
  rejectPromotion,
  saveAdsCap,
  searchAdGeo,
  setPromotionRunning,
  submitPromotion,
  updatePromotion,
  type AdsTokenSource,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { istLocalToIso } from '@/lib/ist';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

// Ads spend the brand's money and use Meta credentials: never under "view as brand".
async function actorFor(slug: string) {
  const { user, membership } = await requireRealMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const resolve = adsProviderFor;

function friendly(err: unknown): string | null {
  if (err instanceof AdPromotionError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return null;
}

async function attempt(fn: () => Promise<unknown>): Promise<FormState> {
  try {
    await fn();
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Ad account (Settings → Ads)
// ---------------------------------------------------------------------------
async function connectWith(slug: string, source: AdsTokenSource): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  if (source.kind === 'sandbox' && !adsSandboxMode())
    return { error: 'Test ad accounts are turned off on this server.' };
  const r = await attempt(() =>
    connectAdsToken(appPool(), credentialVault(), actor, resolve, source),
  );
  revalidatePath(`/w/${slug}/settings/ads`);
  return r;
}

export async function connectAdsSandboxAction(slug: string, _prev: FormState): Promise<FormState> {
  return connectWith(slug, { kind: 'sandbox' });
}

export async function connectAdsWithWhatsAppAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  return connectWith(slug, {
    kind: 'whatsapp',
    channelAccountId: String(form.get('channelAccountId') ?? ''),
  });
}

/** Facebook Login for Business finished in the browser: swap its code for the token. */
export async function completeAdsLoginAction(slug: string, code: string): Promise<FormState> {
  return connectWith(slug, { kind: 'code', code: String(code ?? '') });
}

export async function chooseAdAccountAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() =>
    chooseAdAccount(appPool(), credentialVault(), actor, resolve, {
      adAccountId: String(form.get('adAccountId') ?? ''),
      pageId: String(form.get('pageId') ?? ''),
    }),
  );
  revalidatePath(`/w/${slug}/settings/ads`);
  return r;
}

export async function disconnectAdAccountAction(
  slug: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() => disconnectAdAccount(appPool(), credentialVault(), actor));
  revalidatePath(`/w/${slug}/settings/ads`);
  return r;
}

export async function saveAdsCapAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const raw = String(form.get('cap') ?? '').replace(/[,\s₹]/g, '');
  const r = await attempt(() => saveAdsCap(appPool(), actor, Number(raw)));
  revalidatePath(`/w/${slug}/settings/ads`);
  return r.error ? { ...r, values: { cap: raw } } : r;
}

// ---------------------------------------------------------------------------
// Promotions
// ---------------------------------------------------------------------------
function readGeo(v: FormDataEntryValue | null): unknown {
  try {
    return JSON.parse(String(v ?? '[]'));
  } catch {
    return [];
  }
}

function readInput(form: FormData): { input: PromotionInput; values: Record<string, string> } {
  const get = (k: string) => String(form.get(k) ?? '');
  const start = istLocalToIso(get('startAt'));
  const end = istLocalToIso(get('endAt'));
  const input: PromotionInput = {
    name: get('name'),
    placement: (get('placement') === 'status' ? 'status' : 'ctwa') as AdPlacement,
    primaryText: get('primaryText'),
    headline: get('headline') || null,
    welcomeText: get('welcomeText'),
    mediaFileId: get('mediaFileId') || null,
    channelAccountId: get('channelAccountId'),
    dailyBudgetInr: Number(get('dailyBudgetInr').replace(/[,\s₹]/g, '')),
    startAt: start ? new Date(start) : new Date(NaN),
    endAt: end ? new Date(end) : new Date(NaN),
    targeting: parseTargeting({
      regions: readGeo(form.get('regions')),
      cities: readGeo(form.get('cities')),
      ageMin: get('ageMin'),
      ageMax: get('ageMax'),
      gender: get('gender'),
    }),
    useCustomAudience: form.get('useCustomAudience') === 'on',
    launchAs: get('launchAs') === 'ACTIVE' ? 'ACTIVE' : 'PAUSED',
    videoFileId: get('videoFileId') || null,
  };
  const values: Record<string, string> = {};
  for (const k of [
    'name',
    'placement',
    'primaryText',
    'headline',
    'welcomeText',
    'mediaFileId',
    'videoFileId',
    'channelAccountId',
    'dailyBudgetInr',
    'startAt',
    'endAt',
    'regions',
    'cities',
    'ageMin',
    'ageMax',
    'gender',
    'launchAs',
  ])
    values[k] = get(k);
  values.useCustomAudience = form.get('useCustomAudience') === 'on' ? 'on' : '';
  return { input, values };
}

export async function createPromotionAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const { input, values } = readInput(form);
  const source = String(form.get('sourceCampaignId') ?? '') || null;
  let id: string;
  try {
    id = await createPromotion(appPool(), actor, { ...input, sourceCampaignId: source });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/ads`);
  redirect(`/w/${slug}/ads/${id}`);
}

export async function updatePromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const { input, values } = readInput(form);
  const r = await attempt(() => updatePromotion(appPool(), actor, id, input));
  revalidatePath(`/w/${slug}/ads/${id}`);
  return r.error ? { ...r, values } : r;
}

export async function submitPromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() => submitPromotion(appPool(), actor, id));
  revalidatePath(`/w/${slug}/ads/${id}`);
  revalidatePath(`/w/${slug}/ads`);
  return r;
}

/** Owner/admin: approve the spend (typing the most it can spend) and create the ads on Meta. */
export async function approvePromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const raw = String(form.get('confirm') ?? '').replace(/[,\s₹]/g, '');
  const confirm = raw === '' ? null : Number(raw);
  let error: string | null;
  try {
    const res = await approveAndLaunchPromotion(appPool(), credentialVault(), actor, resolve, id, {
      confirmInr: Number.isFinite(confirm) ? confirm : null,
    });
    error = res.error;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/ads/${id}`);
  revalidatePath(`/w/${slug}/ads`);
  return error
    ? {
        error: `Approved, but the ad could not be created: ${error} Fix it and approve again; nothing that was made is lost.`,
      }
    : { ok: true };
}

export async function rejectPromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() =>
    rejectPromotion(appPool(), actor, id, String(form.get('note') ?? '')),
  );
  revalidatePath(`/w/${slug}/ads/${id}`);
  return r;
}

export async function cancelPromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() => cancelPromotion(appPool(), actor, id));
  revalidatePath(`/w/${slug}/ads/${id}`);
  revalidatePath(`/w/${slug}/ads`);
  return r;
}

export async function setPromotionRunningAction(
  slug: string,
  id: string,
  run: boolean,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() =>
    setPromotionRunning(appPool(), credentialVault(), actor, resolve, id, run),
  );
  revalidatePath(`/w/${slug}/ads/${id}`);
  return r;
}

export async function estimateReachAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() =>
    estimatePromotionReach(appPool(), credentialVault(), actor, resolve, id),
  );
  revalidatePath(`/w/${slug}/ads/${id}`);
  return r;
}

export async function refreshPromotionAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await attempt(() => refreshPromotion(appPool(), credentialVault(), actor, resolve, id));
  revalidatePath(`/w/${slug}/ads/${id}`);
  return r;
}

/** Targeting picker: Indian states or cities matching what was typed. */
export async function searchGeoAction(
  slug: string,
  query: string,
  type: 'region' | 'city',
): Promise<{ options: GeoOption[]; error?: string }> {
  const actor = await actorFor(slug);
  try {
    return {
      options: await searchAdGeo(
        appPool(),
        credentialVault(),
        actor,
        resolve,
        String(query ?? '').slice(0, 60),
        type === 'city' ? 'city' : 'region',
      ),
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { options: [], error: msg };
    throw err;
  }
}
