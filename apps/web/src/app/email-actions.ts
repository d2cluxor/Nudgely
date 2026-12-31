'use server';

import { resolveTxt } from 'node:dns/promises';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { emailContext, emailProviderFor, resendConfigured } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  EmailError,
  addEmailDomain,
  addSandboxEmail,
  archiveEmailTemplate,
  checkEmailDomain,
  createStarterEmail,
  removeEmailSender,
  saveEmailSettings,
  saveEmailTemplate,
  sendTestEmail,
  updateEmailSender,
} from '@nudgely/db';
import { checkActionLimit } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership, requireNoSendDuringViewAs, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof EmailError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot change this. Ask an owner or admin.';
  if (err instanceof ProviderError) {
    if (err.kind === 'auth_expired')
      return 'The email service did not accept this server’s key (RESEND_API_KEY).';
    if (err.kind === 'rate_limited') return 'The email service is busy. Try again in a minute.';
    if (err.kind === 'bad_request')
      return `The email service refused this (${err.providerCode ?? 'bad request'}).`;
    return 'Could not reach the email service. Try again in a minute.';
  }
  return null;
}

async function guard<T>(
  fn: () => Promise<T>,
  values?: Record<string, string>,
): Promise<FormState | T> {
  try {
    return await fn();
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, ...(values ? { values } : {}) };
    throw err;
  }
}

const channels = (slug: string) => revalidatePath(`/w/${slug}/settings/channels`);
const realProvider = () => (resendConfigured() ? emailProviderFor('resend') : null);

export async function addEmailDomainAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const values = {
    domain: String(form.get('domain') ?? ''),
    fromName: String(form.get('fromName') ?? ''),
    fromLocal: String(form.get('fromLocal') ?? ''),
    replyTo: String(form.get('replyTo') ?? ''),
  };
  const r = await guard(() => addEmailDomain(appPool(), actor, values, realProvider()), values);
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function addSandboxEmailAction(slug: string, _prev: FormState): Promise<FormState> {
  if (!sandboxChannelEnabled()) return { error: 'Test senders are turned off on this server.' };
  const actor = await actorFor(slug);
  const r = await guard(() => addSandboxEmail(appPool(), actor));
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function checkEmailDomainAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const provider = realProvider();
  if (!provider)
    return { error: 'Email sending is not set up on this server yet (RESEND_API_KEY).' };
  const r = await guard(() =>
    checkEmailDomain(appPool(), actor.workspaceId, id, { provider, resolveTxt, actor }),
  );
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function updateEmailSenderAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    fromName: String(form.get('fromName') ?? ''),
    fromLocal: String(form.get('fromLocal') ?? ''),
    replyTo: String(form.get('replyTo') ?? ''),
  };
  const r = await guard(() => updateEmailSender(appPool(), actor, id, values), values);
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function removeEmailSenderAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await guard(() => removeEmailSender(appPool(), actor, id, realProvider()));
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function saveEmailSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    address: String(form.get('address') ?? ''),
    privacyUrl: String(form.get('privacyUrl') ?? ''),
  };
  const r = await guard(() => saveEmailSettings(appPool(), actor, values), values);
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  channels(slug);
  return { ok: true };
}

export async function saveEmailTemplateAction(
  slug: string,
  id: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let blocks: unknown;
  try {
    blocks = JSON.parse(String(form.get('blocks') ?? '[]'));
  } catch {
    return { error: 'The email content could not be read. Reload the page and try again.' };
  }
  const input = {
    id,
    name: String(form.get('name') ?? ''),
    purpose: String(form.get('purpose') ?? 'marketing'),
    subject: String(form.get('subject') ?? ''),
    preheader: String(form.get('preheader') ?? ''),
    blocks,
  };
  const r = await guard(() => saveEmailTemplate(appPool(), actor, input));
  if (typeof r !== 'string') return r;
  revalidatePath(`/w/${slug}/templates/email`);
  if (!id) redirect(`/w/${slug}/templates/email/${r}?saved=1`);
  revalidatePath(`/w/${slug}/templates/email/${r}`);
  return { ok: true };
}

export async function archiveEmailTemplateAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await guard(() => archiveEmailTemplate(appPool(), actor, id));
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  revalidatePath(`/w/${slug}/templates/email`);
  redirect(`/w/${slug}/templates/email`);
}

export async function createStarterEmailAction(
  slug: string,
  key: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await guard(() => createStarterEmail(appPool(), actor, key));
  if (typeof r !== 'string') return r;
  revalidatePath(`/w/${slug}/templates/email`);
  redirect(`/w/${slug}/templates/email/${r}`);
}

export async function sendTestEmailAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const to = String(form.get('to') ?? '').trim();
  const over = await checkActionLimit('testEmail', actor.workspaceId);
  if (over) return { error: over.message };
  const r = await guard(
    () =>
      sendTestEmail(appPool(), actor, id, to, async (provider, req) => {
        try {
          const out = await emailProviderFor(provider).send(
            emailContext(actor.workspaceId, req.accountId),
            {
              from: req.from,
              to: req.to,
              ...(req.replyTo ? { replyTo: req.replyTo } : {}),
              subject: req.subject,
              html: req.html,
              text: req.text,
              headers: req.headers,
              tags: {
                workspaceId: actor.workspaceId,
                messageId: 'test',
                channelAccountId: req.accountId,
              },
            },
          );
          return { ok: Boolean(out.providerMessageId) };
        } catch (err) {
          return {
            ok: false,
            errorCode: err instanceof ProviderError ? (err.providerCode ?? err.kind) : 'error',
          };
        }
      }),
    { to },
  );
  if (r && typeof r === 'object' && 'error' in r) return r as FormState;
  const sandbox = (r as { sandbox: boolean }).sandbox;
  return {
    ok: true,
    emailed: !sandbox,
    values: {
      to,
      note: sandbox
        ? 'Sent through the test sender: nothing is delivered. Add your own domain to receive it.'
        : `Sent to ${to}. Check the inbox (and spam folder).`,
    },
  };
}
