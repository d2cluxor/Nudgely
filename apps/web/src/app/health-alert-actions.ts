'use server';

import { revalidatePath } from 'next/cache';
import {
  HealthAlertError,
  acknowledgeHealthAlert,
  resumeBrakedCampaign,
  saveAlertSettings,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireNoSendDuringViewAs } from '@/lib/session';
import type { FormState } from './actions';

// F3 health alerts and the safety brake. Every action reads the signed-in member itself; no
// helper here takes a user id from the caller.

const forbidden = (err: unknown) => err instanceof Error && err.name === 'ForbiddenError';

export async function saveAlertSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = Object.fromEntries(
    [...form.entries()].filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v)]),
  );
  const on = (k: string) => form.get(k) === 'on';
  const num = (k: string) => String(form.get(k) ?? '');
  try {
    await saveAlertSettings(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      {
        email: on('email'),
        push: on('push'),
        whatsapp: on('whatsapp'),
        alertPhone: String(form.get('alertPhone') ?? ''),
        alertTemplateId: String(form.get('alertTemplateId') ?? '') || null,
        muted: form.getAll('muted').map(String),
        thresholds: {
          stoppedHours: num('stoppedHours'),
          stoppedBaselinePerDay: num('stoppedBaselinePerDay'),
          failurePct: num('failurePct'),
          failureMinAttempts: num('failureMinAttempts'),
          webhookSilenceHours: num('webhookSilenceHours'),
        },
        brake: {
          enabled: on('brakeEnabled'),
          failurePct: num('brakeFailurePct'),
          window: num('brakeWindow'),
          minSample: num('brakeMinSample'),
          blockPct: num('brakeBlockPct'),
          optOutPct: num('brakeOptOutPct'),
          spamLimitHits: num('brakeSpamLimitHits'),
          onQualityRed: on('brakeOnQualityRed'),
        },
      },
    );
    revalidatePath(`/w/${slug}/settings/alerts`);
    return {
      ok: true,
      values: { ...values, result: 'Saved. The next check uses these settings.' },
    };
  } catch (err) {
    if (err instanceof HealthAlertError) return { error: err.message, values };
    if (forbidden(err)) return { error: 'Only owners and admins can change alerts.', values };
    throw err;
  }
}

export async function acknowledgeAlertAction(slug: string, alertId: string): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await acknowledgeHealthAlert(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      alertId,
    );
    revalidatePath(`/w/${slug}/settings/alerts/history`);
    return { ok: true };
  } catch (err) {
    if (err instanceof HealthAlertError) return { error: err.message };
    if (forbidden(err)) return { error: 'Only owners and admins can do this.' };
    throw err;
  }
}

export async function resumeBrakedCampaignAction(
  slug: string,
  campaignId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const { user, membership } = await requireMembership(slug);
  try {
    await resumeBrakedCampaign(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      campaignId,
      { confirm: form.get('confirm') === 'on' },
    );
    revalidatePath(`/w/${slug}/campaigns/${campaignId}`);
    return { ok: true };
  } catch (err) {
    if (err instanceof HealthAlertError) return { error: err.message };
    throw err;
  }
}
