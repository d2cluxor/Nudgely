'use server';

import { revalidatePath } from 'next/cache';
import { capRupeesToPaise, type CampaignMaxPriceMode } from '@nudgely/core';
import { MaxPriceError, saveMaxPriceSettings, setCampaignMaxPrice } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/** G11 max price: the brand default and per-campaign caps. */
async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof MaxPriceError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

/** Typed rupees to paise; blank is null, anything unreadable is NaN (rejected by validation). */
function capFrom(form: FormData, key: string): number | null {
  const raw = String(form.get(key) ?? '').trim();
  if (!raw) return null;
  return capRupeesToPaise(raw) ?? Number.NaN;
}

export async function saveMaxPriceSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    enabled: form.get('enabled') === 'on' ? 'on' : '',
    cap: String(form.get('cap') ?? ''),
    buyerCap: String(form.get('buyerCap') ?? ''),
    unavailableAction: String(form.get('unavailableAction') ?? 'send_uncapped'),
  };
  try {
    await saveMaxPriceSettings(appPool(), actor, {
      enabled: values.enabled === 'on',
      defaultCapPaise: capFrom(form, 'cap'),
      buyerCapPaise: capFrom(form, 'buyerCap'),
      unavailableAction: values.unavailableAction,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/sending`);
  return { ok: true, values: { ...values, result: 'Saved. Campaigns sent from now on use it.' } };
}

export async function saveCampaignMaxPriceAction(
  slug: string,
  campaignId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const mode = String(form.get('mode') ?? 'default');
  const values = {
    mode,
    cap: String(form.get('cap') ?? ''),
    buyerCap: String(form.get('buyerCap') ?? ''),
  };
  if (mode !== 'default' && mode !== 'off' && mode !== 'custom')
    return { error: 'Choose a max price option.', values };
  try {
    await setCampaignMaxPrice(appPool(), actor, campaignId, {
      mode: mode as CampaignMaxPriceMode,
      capPaise: mode === 'custom' ? capFrom(form, 'cap') : null,
      buyerCapPaise: mode === 'custom' ? capFrom(form, 'buyerCap') : null,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns/${campaignId}`);
  return { ok: true, values: { ...values, result: 'Saved.' } };
}
