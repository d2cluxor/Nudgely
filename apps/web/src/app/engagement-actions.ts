'use server';

import { revalidatePath } from 'next/cache';
import {
  EngagementError,
  HoldoutError,
  saveCampaignAudienceOptions,
  saveHoldout,
  setJourneySkipBlockRisk,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/** G1 holdouts, G5 best-time sending, G6 block risk. */
async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof EngagementError || err instanceof HoldoutError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

export async function saveCampaignAudienceOptionsAction(
  slug: string,
  campaignId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await saveCampaignAudienceOptions(appPool(), actor, campaignId, {
      sendTimeMode: form.get('sendTimeMode') === 'best_time' ? 'best_time' : 'fixed',
      skipBlockRisk: form.get('skipBlockRisk') === '1',
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns/${campaignId}`);
  return { ok: true };
}

export async function saveHoldoutAction(
  slug: string,
  scope: 'account' | 'journey',
  journeyId: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await saveHoldout(appPool(), actor, {
      scope,
      journeyId,
      enabled: form.get('enabled') === '1',
      percent: String(form.get('percent') ?? '0'),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/analytics/lift`);
  if (journeyId) revalidatePath(`/w/${slug}/journeys/${journeyId}`);
  return { ok: true };
}

export async function setJourneyBlockRiskAction(
  slug: string,
  journeyId: string,
  form: FormData,
): Promise<void> {
  const actor = await actorFor(slug);
  await setJourneySkipBlockRisk(appPool(), actor, journeyId, form.get('skipBlockRisk') === '1');
  revalidatePath(`/w/${slug}/analytics/lift`);
  revalidatePath(`/w/${slug}/journeys/${journeyId}`);
}
