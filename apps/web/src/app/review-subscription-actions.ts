'use server';

import { revalidatePath } from 'next/cache';
import { reviewsPublisher } from '@nudgely/adapters';
import {
  DEFAULT_REVIEW_SETTINGS,
  REVIEW_DELAY_DAYS,
  SUBSCRIPTION_UNITS,
  type ReviewAskMode,
  type ReviewRewardMode,
  type SubscriptionIntervalUnit,
} from '@nudgely/core';
import {
  ReviewError,
  SubscriptionError,
  archiveSubscriptionPlan,
  connectJudgeMeToken,
  markReviewFollowedUp,
  removeJudgeMeToken,
  requestSubscriptionAction,
  resendReview,
  rotateSubscriptionWebhookSecret,
  saveReviewSettings,
  saveSubscriptionPlan,
  saveSubscriptionSettings,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/** G8 reviews and G10 subscriptions. Each action reads the session itself. */
async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): FormState {
  if (err instanceof ReviewError || err instanceof SubscriptionError) return { error: err.message };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Your role cannot change this. Ask the owner or an admin.' };
  throw err;
}

const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const num = (form: FormData, key: string) => Number(text(form, key) || 'NaN');
const idOrNull = (v: string) => (/^[0-9a-f-]{36}$/i.test(v) ? v : null);

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------
export async function saveReviewSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const askMode: ReviewAskMode = text(form, 'askMode') === 'form' ? 'form' : 'buttons';
  const reward = text(form, 'rewardMode');
  const rewardMode: ReviewRewardMode = reward === 'static' || reward === 'unique' ? reward : 'none';
  const delay = num(form, 'delayDays');
  try {
    const r = await saveReviewSettings(appPool(), actor, {
      ...DEFAULT_REVIEW_SETTINGS,
      enabled: form.get('enabled') === 'on',
      delayDays: Number.isFinite(delay) ? delay : REVIEW_DELAY_DAYS.default,
      askMode,
      formId: idOrNull(text(form, 'formId')),
      templateId: idOrNull(text(form, 'templateId')),
      publishToJudgeme: form.get('publishToJudgeme') === 'on',
      lowRatingFollowup: form.get('lowRatingFollowup') === 'on',
      rewardMode,
      rewardCode: text(form, 'rewardCode') || null,
      rewardMessage: text(form, 'rewardMessage') || null,
      rewardPoolId: idOrNull(text(form, 'rewardPoolId')),
    });
    if (r.problems.length) return { error: r.problems.join(' ') };
    revalidatePath(`/w/${slug}/settings/reviews`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function connectJudgeMeAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await connectJudgeMeToken(appPool(), credentialVault(), reviewsPublisher(), actor, {
      apiToken: text(form, 'apiToken'),
    });
    revalidatePath(`/w/${slug}/settings/integrations`);
    revalidatePath(`/w/${slug}/settings/reviews`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function removeJudgeMeAction(slug: string, _prev: FormState): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await removeJudgeMeToken(appPool(), credentialVault(), actor);
    revalidatePath(`/w/${slug}/settings/integrations`);
    revalidatePath(`/w/${slug}/settings/reviews`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function reviewFollowedUpAction(
  slug: string,
  reviewId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await markReviewFollowedUp(appPool(), actor, reviewId);
    revalidatePath(`/w/${slug}/settings/reviews`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function resendReviewAction(
  slug: string,
  reviewId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await resendReview(appPool(), actor, reviewId);
    revalidatePath(`/w/${slug}/settings/reviews`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------
export async function saveSubscriptionPlanAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const unit = text(form, 'intervalUnit') as SubscriptionIntervalUnit;
  try {
    const r = await saveSubscriptionPlan(appPool(), actor, {
      id: idOrNull(text(form, 'id')),
      name: text(form, 'name'),
      code: text(form, 'code'),
      productId: text(form, 'productId'),
      variantId: idOrNull(text(form, 'variantId')),
      allowedVariantIds: form
        .getAll('allowedVariantIds')
        .map(String)
        .filter((v) => idOrNull(v)),
      intervalUnit: SUBSCRIPTION_UNITS.includes(unit) ? unit : 'month',
      intervalCount: num(form, 'intervalCount'),
      price: num(form, 'price'),
      discountPercent: num(form, 'discountPercent') || 0,
      mandateMaxAmount: num(form, 'mandateMaxAmount'),
    });
    if (r.problems.length) return { error: r.problems.join(' ') };
    revalidatePath(`/w/${slug}/settings/subscriptions`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function archiveSubscriptionPlanAction(
  slug: string,
  planId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await archiveSubscriptionPlan(appPool(), actor, planId);
    revalidatePath(`/w/${slug}/settings/subscriptions`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export async function saveSubscriptionSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await saveSubscriptionSettings(appPool(), actor, {
      reminderTemplateId: idOrNull(text(form, 'reminderTemplateId')),
    });
    revalidatePath(`/w/${slug}/settings/subscriptions`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}

export type WebhookSecretState = FormState & { secret?: string };

/** A new webhook secret for the gateway dashboard; shown once. */
export async function rotateSubscriptionSecretAction(
  slug: string,
  _prev: WebhookSecretState,
): Promise<WebhookSecretState> {
  const actor = await actorFor(slug);
  try {
    const secret = await rotateSubscriptionWebhookSecret(appPool(), credentialVault(), actor);
    revalidatePath(`/w/${slug}/settings/subscriptions`);
    return { ok: true, secret };
  } catch (err) {
    return friendly(err);
  }
}

export async function subscriptionStaffAction(
  slug: string,
  subscriptionId: string,
  action: 'cancel' | 'resume',
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await requestSubscriptionAction(
      appPool(),
      actor,
      subscriptionId,
      action === 'resume' ? 'resume' : 'cancel',
    );
    revalidatePath(`/w/${slug}/settings/subscriptions`);
    return { ok: true };
  } catch (err) {
    return friendly(err);
  }
}
