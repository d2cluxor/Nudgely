'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  recordApprovalScore,
  CampaignError,
  ChannelError,
  addSandboxWhatsApp,
  approveCampaign,
  changeCampaignState,
  chooseAbWinner,
  createCampaign,
  deleteCampaign,
  createFollowUpCampaign,
  duplicateCampaign,
  type FollowUpRule,
  rejectCampaign,
  saveApprovalSettings,
  scheduleCampaign,
  updateCampaign,
  type CampaignInput,
} from '@nudgely/db';
import type { AbMetric, DripRule, RecurrenceFreq } from '@nudgely/core/campaign-plans';
import { appPool } from '@/lib/db';
import {
  requireNoSendDuringViewAs,
  requireRealMembership as requireMembership,
  verificationBlock,
} from '@/lib/session';
import { sandboxChannelEnabled } from '@/lib/flags';
import { istLocalToIso } from '@/lib/ist';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof CampaignError || err instanceof ChannelError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return null;
}

export async function addSandboxChannelAction(slug: string, _prev: FormState): Promise<FormState> {
  if (!sandboxChannelEnabled()) return { error: 'Test numbers are turned off on this server.' };
  const actor = await actorFor(slug);
  try {
    await addSandboxWhatsApp(appPool(), actor);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function createCampaignAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const name = String(form.get('name') ?? '');
  const segmentId = String(form.get('segmentId') ?? '') || null;
  let id: string;
  try {
    id = await createCampaign(appPool(), actor, {
      name,
      segmentId,
      channel: form.get('channel') === 'email' ? 'email' : 'whatsapp',
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { name } };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  redirect(`/w/${slug}/campaigns/${id}`);
}

export async function saveCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    name: String(form.get('name') ?? ''),
    segmentId: String(form.get('segmentId') ?? ''),
    templateId: String(form.get('templateId') ?? ''),
    sendAt:
      form.get('sendAt') === 'later' ? 'later' : form.get('sendAt') === 'repeat' ? 'repeat' : 'now',
    scheduledAt: String(form.get('scheduledAt') ?? ''),
    quietHoursOverride: form.get('quietHoursOverride') === 'on' ? 'on' : '',
    linkUrl: String(form.get('linkUrl') ?? '').trim(),
    emailTemplateId: String(form.get('emailTemplateId') ?? ''),
  };
  const scheduledAt = values.sendAt === 'later' ? istLocalToIso(values.scheduledAt) : null;
  if (values.sendAt === 'later' && !scheduledAt)
    return { error: 'Choose a date and time to send.', values };
  const input: CampaignInput = {
    name: values.name,
    segmentId: values.segmentId || null,
    templateId: values.templateId || null,
    sendAt: values.sendAt as CampaignInput['sendAt'],
    scheduledAt,
    quietHoursOverride: values.quietHoursOverride === 'on',
    linkUrl: values.linkUrl || null,
    emailTemplateId: values.emailTemplateId || null,
    ...planFromForm(form, values.sendAt === 'repeat'),
  };
  try {
    await updateCampaign(appPool(), actor, id, input);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

/** Repeat schedule, A/B test and follow-ups from the editor (checked again in updateCampaign). */
function planFromForm(
  form: FormData,
  repeat: boolean,
): Pick<CampaignInput, 'recurrence' | 'oncePerContact' | 'ab' | 'dripSteps'> {
  const str = (k: string) => String(form.get(k) ?? '');
  const int = (k: string) => Number.parseInt(str(k), 10);
  const plan = str('plan');
  return {
    recurrence: repeat
      ? {
          freq: str('recFreq') as RecurrenceFreq,
          time: str('recTime'),
          days: form.getAll('recDays').map((d) => Number(d)),
          monthDay: int('recMonthDay') || 1,
          until: str('recUntil') || null,
        }
      : null,
    oncePerContact: repeat && form.get('oncePerContact') === 'on',
    ab:
      !repeat && plan === 'ab'
        ? {
            variantTemplateId: str('abTemplateId') || null,
            percent: int('abPercent'),
            metric: str('abMetric') as AbMetric,
            waitHours: int('abWaitHours'),
          }
        : null,
    dripSteps:
      !repeat && plan === 'drip'
        ? Array.from({ length: Math.min(int('dripCount') || 0, 3) }, (_, i) => ({
            delayDays: int(`dripDelay${i}`),
            templateId: str(`dripTemplate${i}`),
            rule: str(`dripRule${i}`) as DripRule,
          }))
        : [],
  };
}

/** Send the chosen A/B version to everyone else now, without waiting. */
export async function chooseAbWinnerAction(
  slug: string,
  id: string,
  winner: 'a' | 'b',
  _prev: FormState,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  try {
    await chooseAbWinner(appPool(), actor, id, winner);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

export async function scheduleCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const raw = String(form.get('confirm') ?? '').replace(/[,\s]/g, '');
  const confirm = raw === '' ? null : Number(raw);
  try {
    await scheduleCampaign(appPool(), actor, id, {
      confirm: Number.isFinite(confirm) ? confirm : null,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { confirm: raw } };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

/** Owner or admin approves a campaign waiting for approval: it is checked again, then sent. */
export async function approveCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const raw = String(form.get('confirm') ?? '').replace(/[,\s]/g, '');
  const confirm = raw === '' ? null : Number(raw);
  try {
    await approveCampaign(appPool(), actor, id, {
      confirm: Number.isFinite(confirm) ? confirm : null,
    });
    // Keep the pre-send score the approver saw with the approval (A4); never fail the approval.
    await recordApprovalScore(appPool(), actor, id).catch(() => null);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

/** Owner or admin sends a waiting campaign back to draft with a note. */
export async function rejectCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const note = String(form.get('note') ?? '');
  try {
    await rejectCampaign(appPool(), actor, id, note);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { note } };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

/** Settings → Sending rules: campaigns need approval (owner/admin only). */
export async function saveApprovalSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const required = form.get('required') === 'on';
  const useMin = form.get('useMin') === 'on';
  const min = Number(String(form.get('minRecipients') ?? '').replace(/[,\s]/g, ''));
  try {
    await saveApprovalSettings(appPool(), actor, {
      required,
      minRecipients: required && useMin ? min : null,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/sending`);
  return { ok: true };
}

export async function campaignStateAction(
  slug: string,
  id: string,
  action: 'unschedule' | 'withdraw' | 'pause' | 'resume' | 'cancel',
  _prev: FormState,
): Promise<FormState> {
  if (action === 'resume') {
    await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
    const blocked = await verificationBlock(slug);
    if (blocked) return { error: blocked };
  }
  const actor = await actorFor(slug);
  try {
    await changeCampaignState(appPool(), actor, id, action);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  revalidatePath(`/w/${slug}/campaigns/${id}`);
  return { ok: true };
}

export async function duplicateCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let copy: string;
  try {
    copy = await duplicateCampaign(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  redirect(`/w/${slug}/campaigns/${copy}`);
}

export async function followUpCampaignAction(
  slug: string,
  id: string,
  rule: FollowUpRule,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let created: string;
  try {
    created = (await createFollowUpCampaign(appPool(), actor, id, rule)).campaignId;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  redirect(`/w/${slug}/campaigns/${created}`);
}

export async function deleteCampaignAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await deleteCampaign(appPool(), actor, id);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/campaigns`);
  redirect(`/w/${slug}/campaigns`);
}
