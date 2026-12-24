'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  CampaignError,
  ChannelError,
  addSandboxWhatsApp,
  changeCampaignState,
  createCampaign,
  deleteCampaign,
  createFollowUpCampaign,
  duplicateCampaign,
  type FollowUpRule,
  scheduleCampaign,
  updateCampaign,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, verificationBlock } from '@/lib/session';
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
    sendAt: form.get('sendAt') === 'later' ? 'later' : 'now',
    scheduledAt: String(form.get('scheduledAt') ?? ''),
    quietHoursOverride: form.get('quietHoursOverride') === 'on' ? 'on' : '',
    linkUrl: String(form.get('linkUrl') ?? '').trim(),
    emailTemplateId: String(form.get('emailTemplateId') ?? ''),
  };
  const scheduledAt = values.sendAt === 'later' ? istLocalToIso(values.scheduledAt) : null;
  if (values.sendAt === 'later' && !scheduledAt)
    return { error: 'Choose a date and time to send.', values };
  try {
    await updateCampaign(appPool(), actor, id, {
      name: values.name,
      segmentId: values.segmentId || null,
      templateId: values.templateId || null,
      sendAt: values.sendAt as 'now' | 'later',
      scheduledAt,
      quietHoursOverride: values.quietHoursOverride === 'on',
      linkUrl: values.linkUrl || null,
      emailTemplateId: values.emailTemplateId || null,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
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

export async function campaignStateAction(
  slug: string,
  id: string,
  action: 'unschedule' | 'pause' | 'resume' | 'cancel',
  _prev: FormState,
): Promise<FormState> {
  if (action === 'resume') {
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
