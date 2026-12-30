'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  WebhookError,
  createWebhookEndpoint,
  replayWebhookDeliveries,
  rotateWebhookSecret,
  sendWebhookTest,
  setWebhookEndpointStatus,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { webhooksAllowPrivateNetwork } from '@/lib/flags';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof WebhookError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

async function guarded(
  fn: () => Promise<FormState>,
  values?: Record<string, string>,
): Promise<FormState> {
  try {
    return await fn();
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
}

/** Creates the endpoint and returns its signing secret once (values.secret). */
export async function createWebhookAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    url: String(form.get('url') ?? ''),
    description: String(form.get('description') ?? ''),
    events: form.getAll('events').map(String).join(','),
    include_pii: form.get('include_pii') === 'on' ? 'on' : '',
  };
  return guarded(async () => {
    const r = await createWebhookEndpoint(
      appPool(),
      credentialVault(),
      actor,
      {
        url: values.url,
        description: values.description,
        eventTypes: values.events ? values.events.split(',') : [],
        includePii: values.include_pii === 'on',
      },
      { allowPrivate: webhooksAllowPrivateNetwork() },
    );
    revalidatePath(`/w/${slug}/settings/webhooks`);
    return { ok: true, values: { secret: r.secret, id: r.id } };
  }, values);
}

export async function rotateWebhookSecretAction(slug: string, id: string): Promise<FormState> {
  const actor = await actorFor(slug);
  return guarded(async () => {
    const r = await rotateWebhookSecret(appPool(), credentialVault(), actor, id);
    revalidatePath(`/w/${slug}/settings/webhooks/${id}`);
    return { ok: true, values: { secret: r.secret, until: r.previousValidUntil.toISOString() } };
  });
}

export async function webhookStatusAction(
  slug: string,
  id: string,
  action: 'pause' | 'resume' | 'remove',
): Promise<FormState> {
  const actor = await actorFor(slug);
  const r = await guarded(async () => {
    await setWebhookEndpointStatus(appPool(), credentialVault(), actor, id, action);
    revalidatePath(`/w/${slug}/settings/webhooks`);
    revalidatePath(`/w/${slug}/settings/webhooks/${id}`);
    return { ok: true };
  });
  if (r.ok && action === 'remove') redirect(`/w/${slug}/settings/webhooks`);
  return r;
}

export async function sendWebhookTestAction(slug: string, id: string): Promise<FormState> {
  const actor = await actorFor(slug);
  return guarded(async () => {
    await sendWebhookTest(appPool(), actor, id);
    revalidatePath(`/w/${slug}/settings/webhooks/${id}`);
    return { ok: true };
  });
}

/** One dead-lettered delivery, or (no deliveryId) every one of the endpoint. */
export async function replayWebhookAction(
  slug: string,
  id: string,
  deliveryId: string | null,
): Promise<FormState> {
  const actor = await actorFor(slug);
  return guarded(async () => {
    await replayWebhookDeliveries(appPool(), actor, id, deliveryId ?? undefined);
    revalidatePath(`/w/${slug}/settings/webhooks/${id}`);
    return { ok: true };
  });
}
