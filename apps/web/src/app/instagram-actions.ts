'use server';

import { revalidatePath } from 'next/cache';
import { instagramProviderFor } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  ChannelError,
  InstagramError,
  addSandboxInstagram,
  connectInstagram,
  deleteCommentRule,
  disconnectChannel,
  saveCommentRule,
  setCommentRuleActive,
  simulateInstagram,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}
const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const lines = (v: string) =>
  v
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

function known(err: unknown): string | null {
  if (err instanceof InstagramError || err instanceof ChannelError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot change this.';
  return null;
}

/** Connect a professional account with its Instagram user token (from Meta's app dashboard). */
export async function connectInstagramAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const token = str(form, 'token');
  if (token.length < 40 || /\s/.test(token))
    return { error: 'That token looks incomplete. Copy the whole Instagram access token.' };
  const actor = await actorFor(slug);
  try {
    const meta = instagramProviderFor('meta_instagram');
    const info = await meta.describeAccount(token);
    const id = await connectInstagram(appPool(), credentialVault(), actor, { ...info, token });
    // Ask Meta to send this account's DMs and comments to us (best effort; the app setting also does).
    await meta
      .subscribe({
        workspaceId: actor.workspaceId,
        channelAccountId: id,
        requestId: id,
        credentials: { use: (fn) => fn(Buffer.from(token)) },
      })
      .catch(() => null);
  } catch (err) {
    if (err instanceof ProviderError)
      return {
        error:
          err.kind === 'auth_expired'
            ? 'Instagram did not accept that token. Make a new one and try again.'
            : err.providerCode === 'not_a_professional_account'
              ? 'That token is not for an Instagram business or creator account.'
              : 'Could not reach Instagram. Try again in a minute.',
      };
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/instagram`);
  return { ok: true };
}

export async function addTestInstagramAction(slug: string): Promise<FormState> {
  try {
    await addSandboxInstagram(appPool(), await actorFor(slug));
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/instagram`);
  return { ok: true };
}

export async function disconnectInstagramAction(slug: string, accountId: string): Promise<void> {
  await disconnectChannel(appPool(), credentialVault(), await actorFor(slug), accountId);
  revalidatePath(`/w/${slug}/instagram`);
}

/** Create or update a comment-to-DM rule. */
export async function saveCommentRuleAction(
  slug: string,
  accountId: string,
  ruleId: string | null,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    await saveCommentRule(appPool(), await actorFor(slug), accountId, ruleId, {
      name: str(form, 'name'),
      active: form.get('active') === 'on',
      match: str(form, 'match') === 'any' ? 'any' : 'keyword',
      keywords: lines(str(form, 'keywords')),
      mediaIds: lines(str(form, 'media_ids')),
      dmText: String(form.get('dm_text') ?? ''),
      buttonTitle: str(form, 'button_title'),
      buttonUrl: str(form, 'button_url'),
      publicReplies: String(form.get('public_replies') ?? '').split('\n'),
    });
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
  revalidatePath(`/w/${slug}/instagram`);
  return { ok: true };
}

export async function setCommentRuleActiveAction(
  slug: string,
  ruleId: string,
  active: boolean,
): Promise<void> {
  await setCommentRuleActive(appPool(), await actorFor(slug), ruleId, active);
  revalidatePath(`/w/${slug}/instagram`);
}

export async function deleteCommentRuleAction(slug: string, ruleId: string): Promise<void> {
  await deleteCommentRule(appPool(), await actorFor(slug), ruleId);
  revalidatePath(`/w/${slug}/instagram`);
}

/** Test account: pretend a customer commented or sent a DM. */
export async function simulateInstagramAction(
  slug: string,
  accountId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const kind = str(form, 'kind') === 'dm' ? 'dm' : 'comment';
  try {
    const r = await simulateInstagram(appPool(), await actorFor(slug), accountId, {
      kind,
      text: str(form, 'text'),
      username: str(form, 'username'),
      mediaId: str(form, 'media_id') || null,
    });
    revalidatePath(`/w/${slug}/instagram`);
    revalidatePath(`/w/${slug}/inbox`);
    return {
      ok: true,
      values: {
        result:
          kind === 'dm'
            ? 'A DM arrived in the inbox.'
            : 'Comment received. Its DM goes out within a minute if a rule matched.',
        contact: r.contactId ?? '',
      },
    };
  } catch (err) {
    const m = known(err);
    if (m) return { error: m };
    throw err;
  }
}
