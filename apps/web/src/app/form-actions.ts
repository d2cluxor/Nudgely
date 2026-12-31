'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { whatsAppProviderFor } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import type { FlowCategory, FormDefinition } from '@nudgely/core';
import {
  FormError,
  InboxError,
  ReplyError,
  archiveForm,
  createForm,
  friendlyFlowError,
  publishForm,
  saveForm,
  sendFormInChat,
  simulateFormSubmission,
  type FlowsDeps,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { identityHasher } from '@/lib/keys';
import { requireMembership, requireNoSendDuringViewAs, verificationBlock } from '@/lib/session';
import { accountContext, flowEndpointSetup } from '@/lib/whatsapp';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof InboxError || err instanceof ReplyError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return friendlyFlowError(err);
}

const deps = (workspaceId: string): FlowsDeps => ({
  forAccount: async (a) => ({
    api: whatsAppProviderFor(a.provider),
    ctx: await accountContext(workspaceId, a),
  }),
  live: flowEndpointSetup(),
});

const formsPath = (slug: string) => `/w/${slug}/templates/forms`;

export async function createFormAction(
  slug: string,
  starterKey: string | null,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  let id: string;
  try {
    id = await createForm(appPool(), actor, { starterKey });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(formsPath(slug));
  redirect(`${formsPath(slug)}/${id}`);
}

export type SaveFormResult = { ok?: boolean; error?: string; problems?: string[] };

export interface FormPayload {
  name: string;
  category: FlowCategory;
  definition: FormDefinition;
  messageBody: string;
  messageCta: string;
  addTag: string;
  thankYou: string;
}

export async function saveFormAction(
  slug: string,
  id: string,
  input: FormPayload,
): Promise<SaveFormResult> {
  const actor = await actorFor(slug);
  try {
    const r = await saveForm(appPool(), actor, id, {
      ...input,
      addTag: input.addTag.trim() || null,
      thankYou: input.thankYou.trim() || null,
    });
    revalidatePath(`${formsPath(slug)}/${id}`);
    return { ok: true, problems: r.problems };
  } catch (err) {
    if (err instanceof FormError) return { error: err.message, problems: err.details };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Save, then publish on the chosen number (or the form's number, or the first one). */
export async function publishFormAction(
  slug: string,
  id: string,
  input: FormPayload,
  channelAccountId: string | null,
): Promise<SaveFormResult & { flowId?: string; changed?: boolean }> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const saved = await saveFormAction(slug, id, input);
  if (saved.error) return saved;
  const actor = await actorFor(slug);
  try {
    const r = await publishForm(appPool(), actor, id, deps(actor.workspaceId), {
      channelAccountId,
    });
    revalidatePath(`${formsPath(slug)}/${id}`);
    revalidatePath(formsPath(slug));
    return { ok: true, flowId: r.flowId, changed: r.changed };
  } catch (err) {
    revalidatePath(`${formsPath(slug)}/${id}`);
    if (err instanceof FormError) return { error: err.message, problems: err.details };
    if (err instanceof ProviderError)
      return { error: friendlyFlowError(err) ?? 'Could not reach Meta.' };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function archiveFormAction(
  slug: string,
  id: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await archiveForm(appPool(), actor, id, deps(actor.workspaceId));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(formsPath(slug));
  redirect(formsPath(slug));
}

/** Inbox: send a published form in the open chat. */
export async function sendFormAction(
  slug: string,
  contactId: string,
  formId: string,
  body?: string,
): Promise<{ ok?: boolean; error?: string }> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  try {
    await sendFormInChat(appPool(), actor, contactId, formId, { body: body ?? null });
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Test number only: fill in the latest form sent to this phone as the customer would. */
export async function simulateFormAction(
  slug: string,
  phone: string,
  values: Record<string, string | string[] | boolean>,
): Promise<{ ok?: boolean; error?: string }> {
  if (!sandboxChannelEnabled()) return { error: 'The test number is switched off on this server.' };
  const actor = await actorFor(slug);
  try {
    const r = await simulateFormSubmission(
      appPool(),
      actor,
      { phone, values },
      { hasher: identityHasher() },
    );
    revalidatePath(`/w/${slug}/inbox`);
    if (!r.form) return { error: 'That reply did not match a form.' };
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
