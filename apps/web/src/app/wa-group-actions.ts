'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { whatsAppGroupsProviderFor } from '@nudgely/adapters';
import { INVITE_SKIP_LABEL, type InviteSkip } from '@nudgely/core';
import {
  createWaGroup,
  decideWaGroupJoin,
  deleteWaGroup,
  inviteToWaGroup,
  postToWaGroup,
  removeWaGroupMember,
  resetWaGroupInvite,
  runWaGroupOps,
  setWaGroupPicture,
  simulateWaGroupEvent,
  updateWaGroup,
  WaGroupError,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { credentialVault } from '@/lib/keys';
import { linkBase } from '@/lib/links';
import { requireMembership, requireRealMembership, verificationBlock } from '@/lib/session';

/**
 * WhatsApp Groups (H3). Each action reads the session itself; sending (posts, replies, invites)
 * uses requireRealMembership, so staff viewing a brand can never send. After queueing, the API
 * work runs straight away (the worker retries anything that fails).
 */
export type GroupFormState = {
  error?: string;
  ok?: boolean;
  message?: string;
  values?: Record<string, string>;
};

const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim();
const groupsPath = (slug: string) => `/w/${slug}/groups`;
const groupPath = (slug: string, id: string) => `/w/${slug}/groups/${id}`;

async function actorFor(slug: string, real = false) {
  const { user, membership } = await (real ? requireRealMembership(slug) : requireMembership(slug));
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof WaGroupError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  if (err instanceof Error && err.name === 'ViewAsBlocked') return err.message;
  return null;
}

/** Make the queued API calls now; never fail the click because of them (the worker retries). */
async function kick(workspaceId: string) {
  try {
    await runWaGroupOps(
      appPool(),
      workspaceId,
      { vault: credentialVault(), providerFor: whatsAppGroupsProviderFor },
      10,
    );
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: 'wa_groups.kick_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

async function fileFrom(form: FormData, key: string) {
  const f = form.get(key);
  return f instanceof File && f.size
    ? { bytes: new Uint8Array(await f.arrayBuffer()), name: f.name }
    : null;
}

export async function createGroupAction(
  slug: string,
  _prev: GroupFormState,
  form: FormData,
): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  const values = {
    purpose: str(form, 'purpose'),
    subject: str(form, 'subject'),
    description: String(form.get('description') ?? ''),
    joinApprovalMode: str(form, 'joinApprovalMode'),
    channelAccountId: str(form, 'channelAccountId'),
  };
  let id: string;
  try {
    const picture = await fileFrom(form, 'picture');
    id = (
      await createWaGroup(appPool(), actor, {
        ...values,
        inviteTemplateId: str(form, 'inviteTemplateId') || null,
      })
    ).id;
    await kick(actor.workspaceId);
    if (picture) {
      try {
        await setWaGroupPicture(appPool(), actor, id, picture.bytes);
        await kick(actor.workspaceId);
      } catch (err) {
        const msg = friendly(err);
        if (!msg) throw err;
        // The group exists; the picture can be fixed on its page.
      }
    }
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(groupsPath(slug));
  redirect(groupPath(slug, id));
}

export async function updateGroupAction(
  slug: string,
  id: string,
  _prev: GroupFormState,
  form: FormData,
): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  try {
    await updateWaGroup(appPool(), actor, id, {
      subject: str(form, 'subject'),
      description: String(form.get('description') ?? ''),
      inviteTemplateId: str(form, 'inviteTemplateId') || null,
    });
    const picture = await fileFrom(form, 'picture');
    if (picture) await setWaGroupPicture(appPool(), actor, id, picture.bytes);
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  return { ok: true, message: 'Saved. WhatsApp shows the change to members within a minute.' };
}

export async function resetInviteAction(slug: string, id: string): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  try {
    await resetWaGroupInvite(appPool(), actor, id);
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  return { ok: true };
}

export async function deleteGroupAction(slug: string, id: string): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  try {
    await deleteWaGroup(appPool(), actor, id);
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(groupsPath(slug));
  redirect(groupsPath(slug));
}

export async function removeMemberAction(
  slug: string,
  id: string,
  participantId: string,
): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  try {
    await removeWaGroupMember(appPool(), actor, id, participantId);
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  return { ok: true };
}

export async function decideJoinAction(
  slug: string,
  id: string,
  participantId: string,
  decision: 'approve' | 'reject',
): Promise<GroupFormState> {
  const actor = await actorFor(slug);
  try {
    await decideWaGroupJoin(
      appPool(),
      actor,
      id,
      participantId,
      decision === 'approve' ? 'approve' : 'reject',
    );
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  return { ok: true };
}

/** Post (broadcast) or reply (inbox) to the group. */
export async function postGroupAction(
  slug: string,
  id: string,
  reply: boolean,
  _prev: GroupFormState,
  form: FormData,
): Promise<GroupFormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const values = {
    text: String(form.get('text') ?? ''),
    type: str(form, 'type') || 'text',
    templateId: str(form, 'templateId'),
  };
  let sent: { members: number; estimateMinor: number } | undefined;
  try {
    const actor = await actorFor(slug, true);
    const file = await fileFrom(form, 'file');
    const type = values.type === 'template' ? 'template' : file ? 'media' : 'text';
    sent = await postToWaGroup(appPool(), actor, id, {
      type,
      text: values.text,
      templateId: values.templateId || null,
      file,
      trackLinks: form.get('trackLinks') === 'on',
      linkBase: linkBase(),
      reply,
    });
    await kick(actor.workspaceId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  const cost =
    sent && sent.estimateMinor > 0
      ? ` About ₹${(sent.estimateMinor / 100).toFixed(2)} for ${sent.members} members.`
      : '';
  return { ok: true, message: `Sent to the group.${cost}` };
}

export async function inviteGroupAction(
  slug: string,
  id: string,
  _prev: GroupFormState,
  form: FormData,
): Promise<GroupFormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  try {
    const actor = await actorFor(slug, true);
    const segmentId = str(form, 'segmentId') || null;
    const contactIds = str(form, 'contactIds')
      .split(/[\s,]+/)
      .filter(Boolean);
    const r = await inviteToWaGroup(appPool(), actor, id, {
      templateId: str(form, 'templateId'),
      segmentId,
      contactIds,
    });
    const skipped = Object.entries(r.skipped)
      .map(([k, n]) => `${n} ${INVITE_SKIP_LABEL[k as InviteSkip]?.toLowerCase() ?? k}`)
      .join(', ');
    revalidatePath(groupPath(slug, id));
    return {
      ok: true,
      message: `${r.queued} invite${r.queued === 1 ? '' : 's'} on the way.${skipped ? ` Skipped: ${skipped}.` : ''}${r.more ? ' More people match: send again for the next batch.' : ''}`,
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function simulateGroupAction(
  slug: string,
  id: string,
  _prev: GroupFormState,
  form: FormData,
): Promise<GroupFormState> {
  if (!sandboxChannelEnabled()) return { error: 'Test numbers are turned off on this server.' };
  const values = {
    phone: str(form, 'phone'),
    name: str(form, 'name'),
    text: String(form.get('text') ?? ''),
    kind: str(form, 'kind'),
  };
  try {
    const actor = await actorFor(slug);
    const kind =
      (['join', 'leave', 'message', 'request'] as const).find((k) => k === values.kind) ??
      'message';
    await simulateWaGroupEvent(appPool(), actor, id, {
      kind,
      phone: values.phone,
      name: values.name,
      text: values.text,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(groupPath(slug, id));
  return {
    ok: true,
    message: 'Simulated.',
    values: { phone: values.phone, name: values.name, kind: values.kind },
  };
}
