'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { smsProviderFor } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  ChannelError,
  SmsError,
  addSandboxSms,
  archiveSmsTemplate,
  connectSms,
  disconnectChannel,
  saveSmsTemplate,
  testSmsTemplate,
  updateSmsSender,
} from '@nudgely/db';
import { checkActionLimit } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership, requireNoSendDuringViewAs } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}
const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();

function known(err: unknown): string | null {
  if (err instanceof SmsError || err instanceof ChannelError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

const senderInput = (form: FormData) => ({
  dltEntityId: str(form, 'dltEntityId'),
  header: str(form, 'header').toUpperCase(),
  promoHeader: str(form, 'promoHeader'),
});

/** Connect MSG91: the auth key is checked (balance call) before it is stored. */
export async function connectSmsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const key = str(form, 'key');
  if (key.length < 16 || /\s/.test(key))
    return { error: 'That auth key looks incomplete. Copy it again from MSG91.' };
  const actor = await actorFor(slug);
  try {
    const check = await smsProviderFor('sms_msg91').checkKey(key);
    if (!check.ok) return { error: 'MSG91 did not accept that auth key.' };
    await connectSms(appPool(), credentialVault(), actor, {
      provider: 'sms_msg91',
      key,
      ...senderInput(form),
    });
  } catch (err) {
    if (err instanceof ProviderError)
      return { error: 'Could not reach MSG91. Try again in a minute.' };
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function addTestSmsAction(slug: string): Promise<FormState> {
  try {
    await addSandboxSms(appPool(), await actorFor(slug));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function updateSmsSenderAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    await updateSmsSender(appPool(), await actorFor(slug), id, senderInput(form));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function removeSmsSenderAction(slug: string, id: string): Promise<FormState> {
  try {
    await disconnectChannel(appPool(), credentialVault(), await actorFor(slug), id);
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function saveSmsTemplateAction(
  slug: string,
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  let saved: string;
  try {
    saved = await saveSmsTemplate(appPool(), await actorFor(slug), id, {
      name: str(form, 'name'),
      purpose: str(form, 'purpose') === 'marketing' ? 'marketing' : 'transactional',
      body: String(form.get('body') ?? ''),
      dltTemplateId: str(form, 'dltTemplateId'),
    });
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  if (!id) redirect(`/w/${slug}/templates/sms?open=${saved}`);
  return { ok: true };
}

export async function testSmsTemplateAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const actor = await actorFor(slug);
  const over = await checkActionLimit('testSms', actor.workspaceId);
  if (over) return { error: over.message };
  try {
    await testSmsTemplate(appPool(), actor, id, str(form, 'phone'));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  return { ok: true };
}

export async function archiveSmsTemplateAction(slug: string, id: string): Promise<FormState> {
  try {
    await archiveSmsTemplate(appPool(), await actorFor(slug), id);
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  return { ok: true };
}
