'use server';

import { revalidatePath } from 'next/cache';
import { parseRbmSecret, rcsProviderFor } from '@nudgely/adapters';
import { RCS_LIMITS } from '@nudgely/core';
import {
  ChannelError,
  RcsError,
  addSandboxRcs,
  cleanAgentId,
  connectRcs,
  disconnectChannel,
  saveRcsCard,
  testRcsCard,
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
  if (err instanceof RcsError || err instanceof ChannelError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

/** Connect a Google RBM agent: the key file must get a Google token before it is stored. */
export async function connectRcsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  let agentId: string;
  try {
    agentId = cleanAgentId(str(form, 'agentId'));
  } catch (err) {
    return { error: known(err) ?? 'Check the agent id.' };
  }
  let serviceAccount: unknown;
  try {
    serviceAccount = JSON.parse(String(form.get('keyFile') ?? ''));
  } catch {
    return { error: 'Paste the whole service-account key file (it starts with {).' };
  }
  const secret = JSON.stringify({ serviceAccount, clientToken: str(form, 'clientToken') });
  if (!parseRbmSecret(secret))
    return {
      error:
        'The key file needs client_email and private_key, and the client token at least 8 characters.',
    };
  const check = await rcsProviderFor('rcs_google').checkCredentials(secret, agentId);
  if (!check.ok)
    return {
      error: `Google did not accept that key file (${check.error ?? 'error'}). Check it is the RBM agent's service account.`,
    };
  try {
    await connectRcs(appPool(), credentialVault(), await actorFor(slug), {
      agentId,
      name: str(form, 'name'),
      secret,
    });
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function addTestRcsAction(slug: string): Promise<FormState> {
  try {
    await addSandboxRcs(appPool(), await actorFor(slug));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export async function removeRcsAgentAction(slug: string, id: string): Promise<FormState> {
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

/** The card editor posts its fields; empty button rows are dropped. */
export async function saveRcsCardAction(
  slug: string,
  templateId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const buttons = [0, 1, 2, 3]
    .map((i) => ({
      kind: str(form, `button${i}Kind`) === 'url' ? 'url' : 'reply',
      text: str(form, `button${i}Text`),
      url: str(form, `button${i}Url`),
    }))
    .filter((b) => b.text);
  const card = {
    title: str(form, 'title'),
    description: String(form.get('description') ?? '').trim(),
    imageUrl: str(form, 'imageUrl'),
    imageHeight: str(form, 'imageHeight'),
    buttons,
  };
  const minutes = Number(str(form, 'waitMinutes') || RCS_LIMITS.waitSeconds.default / 60);
  try {
    await saveRcsCard(appPool(), await actorFor(slug), templateId, card, minutes * 60);
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  return { ok: true };
}

export async function removeRcsCardAction(slug: string, templateId: string): Promise<FormState> {
  try {
    await saveRcsCard(
      appPool(),
      await actorFor(slug),
      templateId,
      null,
      RCS_LIMITS.waitSeconds.default,
    );
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  return { ok: true };
}

export async function testRcsCardAction(
  slug: string,
  templateId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const actor = await actorFor(slug);
  const over = await checkActionLimit('testRcs', actor.workspaceId);
  if (over) return { error: over.message };
  try {
    await testRcsCard(appPool(), actor, templateId, str(form, 'phone'));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/templates/sms`);
  return { ok: true };
}
