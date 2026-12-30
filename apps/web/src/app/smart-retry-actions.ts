'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  SmartRetryError,
  createResendCampaign,
  retryInboxMessage,
  saveCampaignRetrySettings,
  saveRetrySettings,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { istLocalToIso } from '@/lib/ist';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

/** Smart retries (F2): resend settings, "Resend to failed" and retry in the inbox. */
async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof SmartRetryError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

export async function saveRetrySettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = { autoRetryHours: String(form.get('autoRetryHours') ?? '48') };
  try {
    await saveRetrySettings(appPool(), actor, { autoRetryHours: Number(values.autoRetryHours) });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/sending`);
  return { ok: true, values: { ...values, result: 'Saved. New campaigns start with this.' } };
}

export async function saveCampaignRetryAction(
  slug: string,
  campaignId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    autoRetryHours: String(form.get('autoRetryHours') ?? '0'),
    offerEndsAt: String(form.get('offerEndsAt') ?? ''),
    fallbackSmsTemplateId: String(form.get('fallbackSmsTemplateId') ?? ''),
    fallbackEmailTemplateId: String(form.get('fallbackEmailTemplateId') ?? ''),
  };
  const offer = values.offerEndsAt ? istLocalToIso(values.offerEndsAt) : null;
  if (values.offerEndsAt && !offer) return { error: 'Enter a valid offer end time.', values };
  const withFallback = form.get('withFallback') === '1';
  try {
    await saveCampaignRetrySettings(appPool(), actor, campaignId, {
      autoRetryHours: Number(values.autoRetryHours),
      offerEndsAt: offer ? new Date(offer) : null,
      ...(withFallback
        ? {
            fallbackSmsTemplateId: values.fallbackSmsTemplateId || null,
            fallbackEmailTemplateId: values.fallbackEmailTemplateId || null,
          }
        : {}),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns/${campaignId}`);
  return { ok: true, values: { ...values, result: 'Saved.' } };
}

export async function resendToFailedAction(
  slug: string,
  campaignId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let created: string;
  try {
    created = (await createResendCampaign(appPool(), actor, campaignId)).campaignId;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  redirect(`/w/${slug}/campaigns/${created}`);
}

export async function retryInboxMessageAction(
  slug: string,
  messageId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await retryInboxMessage(appPool(), actor, messageId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}
