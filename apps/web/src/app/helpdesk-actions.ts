'use server';

import { revalidatePath } from 'next/cache';
import { isHelpdeskApp, type HelpdeskApp } from '@nudgely/core';
import { helpdeskClientFor } from '@nudgely/adapters';
import {
  HelpdeskError,
  connectHelpdesk,
  createTicketFromChat,
  disconnectHelpdesk,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { helpdeskSandboxEnabled } from '@/lib/flags';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

export type HelpdeskConnectState = FormState & { webhookKey?: string; token?: string };
export type CreateTicketState = FormState & { url?: string; ticketId?: string };

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const clientFor = (app: HelpdeskApp) =>
  helpdeskClientFor(app, { sandbox: helpdeskSandboxEnabled() });

function friendly(err: unknown, forbidden: string): string | null {
  if (err instanceof HelpdeskError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return forbidden;
  return null;
}

/** Checks the key with the helpdesk, stores it in the vault, and shows the webhook token once. */
export async function connectHelpdeskAction(
  slug: string,
  app: string,
  _prev: HelpdeskConnectState,
  form: FormData,
): Promise<HelpdeskConnectState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  if (!isHelpdeskApp(app)) return { error: 'Unknown helpdesk.' };
  const subdomain = String(form.get('subdomain') ?? '').trim();
  const email = String(form.get('email') ?? '').trim();
  try {
    const r = await connectHelpdesk(appPool(), credentialVault(), clientFor(app), actor, app, {
      subdomain,
      email: email || null,
      apiKey: String(form.get('apiKey') ?? ''),
    });
    revalidatePath(`/w/${slug}/settings/integrations`);
    return { ok: true, webhookKey: r.webhookKey, token: r.token };
  } catch (err) {
    const msg = friendly(err, 'Only the owner or an admin can connect apps.');
    if (msg) return { error: msg, values: { subdomain, email } };
    throw err;
  }
}

export async function disconnectHelpdeskAction(
  slug: string,
  app: string,
  _prev?: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await disconnectHelpdesk(appPool(), credentialVault(), actor, app);
  } catch (err) {
    const msg = friendly(err, 'Only the owner or an admin can disconnect apps.');
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/integrations`);
  revalidatePath(`/w/${slug}/inbox`);
  return { ok: true };
}

/** Turns the chat into a ticket in the connected helpdesk (last messages + contact details). */
export async function createTicketAction(
  slug: string,
  contactId: string,
  _prev: CreateTicketState,
  form: FormData,
): Promise<CreateTicketState> {
  const actor = await actorFor(slug);
  const subject = String(form.get('subject') ?? '')
    .trim()
    .slice(0, 150);
  try {
    const r = await createTicketFromChat(
      appPool(),
      credentialVault(),
      clientFor,
      actor,
      contactId,
      {
        ...(subject ? { subject } : {}),
      },
    );
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true, url: r.url, ticketId: r.ticketId };
  } catch (err) {
    const msg = friendly(err, 'Your role cannot create tickets.');
    if (msg) return { error: msg, values: { subject } };
    throw err;
  }
}
