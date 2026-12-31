'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { whatsAppProviderFor } from '@nudgely/adapters';
import {
  isViewAsSendBlocked,
  JourneyError,
  TemplateError,
  applyPlaybookUpdate,
  createStarterTemplates,
  setPrepaidDiscount,
  setWelcomeCode,
  installPlaybook,
  listChannelAccounts,
  setJourneyStatus,
  submitTemplate,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { accountContext } from '@/lib/whatsapp';
import { linkBase } from '@/lib/links';
import {
  requireMembership,
  requireNoLiveJourneyChangeDuringViewAs,
  requireNoSendDuringViewAs,
  verificationBlock,
} from '@/lib/session';
import { VIEW_AS_NO_SEND_MESSAGE, ViewAsSendBlockedError } from '@/lib/view-as';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof JourneyError || err instanceof TemplateError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  if (isViewAsSendBlocked(err) || err instanceof ViewAsSendBlockedError)
    return VIEW_AS_NO_SEND_MESSAGE;
  return null;
}

/** Create the playbook's starter templates and submit every draft one for approval. */
export async function prepareTemplatesAction(
  slug: string,
  key: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const counts = { created: 0, submitted: 0 };
  try {
    const accounts = await listChannelAccounts(appPool(), actor);
    const account = accounts.find((a) => a.channel === 'whatsapp' && a.status === 'active');
    if (!account) return { error: 'Connect a WhatsApp number in Settings → Channels first.' };
    const r = await createStarterTemplates(appPool(), actor, key, linkBase());
    counts.created = r.created;
    const ctx = r.drafts.length ? await accountContext(actor.workspaceId, account) : null;
    for (const id of r.drafts) {
      await submitTemplate(appPool(), actor, id, account.id, (input) =>
        whatsAppProviderFor(account.provider).submitTemplate(ctx!, input),
      );
      counts.submitted++;
    }
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/new`);
  revalidatePath(`/w/${slug}/templates`);
  const { created, submitted } = counts;
  return {
    ok: true,
    values: {
      result:
        created || submitted
          ? `Created ${created} template${created === 1 ? '' : 's'}; submitted ${submitted} for approval.`
          : 'All templates already exist and were submitted before.',
    },
  };
}

export async function installPlaybookAction(
  slug: string,
  key: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const templates: Record<string, string> = {};
  const sessionTexts: Record<string, string> = {};
  const values: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v !== 'string') continue;
    values[k] = v;
    if (k.startsWith('tpl:')) templates[k.slice(4)] = v;
    if (k.startsWith('text:')) sessionTexts[k.slice(5)] = v;
  }
  let id: string;
  try {
    id = await installPlaybook(appPool(), actor, key, {
      name: String(form.get('name') ?? ''),
      templates,
      sessionTexts,
      includeImported: form.get('includeImported') === 'on',
      messages: form.get('messages') === '1' ? 1 : 3,
      welcomeCode: String(form.get('welcomeCode') ?? ''),
      continueAfterOrder: form.get('continueAfterOrder') === 'on',
      prepaid: prepaidFrom(form),
      prepaidTiming: form.get('prepaidTiming') === 'after_confirm' ? 'after_confirm' : 'standalone',
      eventName: String(form.get('eventName') ?? ''),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys`);
  redirect(`/w/${slug}/journeys/${id}`);
}

function prepaidFrom(form: FormData) {
  const kind = String(form.get('prepaidKind') ?? 'none');
  const num = (k: string) => {
    const raw = String(form.get(k) ?? '').trim();
    return raw === '' ? null : Number(raw);
  };
  return {
    kind: (['none', 'flat', 'percent'].includes(kind) ? kind : 'invalid') as
      'none' | 'flat' | 'percent',
    value: num('prepaidValue'),
    cap: num('prepaidCap'),
  };
}

export async function setPrepaidDiscountAction(
  slug: string,
  journeyId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = {
    prepaidKind: String(form.get('prepaidKind') ?? ''),
    prepaidValue: String(form.get('prepaidValue') ?? ''),
    prepaidCap: String(form.get('prepaidCap') ?? ''),
  };
  try {
    await setPrepaidDiscount(appPool(), await actorFor(slug), prepaidFrom(form));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/${journeyId}`);
  return { ok: true, values };
}

export async function setWelcomeCodeAction(
  slug: string,
  journeyId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = { welcomeCode: String(form.get('welcomeCode') ?? '') };
  try {
    await setWelcomeCode(appPool(), await actorFor(slug), values.welcomeCode);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/${journeyId}`);
  return { ok: true, values };
}

export async function setJourneyStatusAction(
  slug: string,
  id: string,
  status: 'active' | 'paused',
  _prev: FormState,
): Promise<FormState> {
  if (status === 'active') {
    // Turning a journey on starts sending to customers: never from a view-as session (109).
    await requireNoSendDuringViewAs(slug);
    const blocked = await verificationBlock(slug);
    if (blocked) return { error: blocked };
  }
  try {
    await setJourneyStatus(appPool(), await actorFor(slug), id, status);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys`);
  revalidatePath(`/w/${slug}/journeys/${id}`);
  return { ok: true };
}

/** Apply the newer playbook version to this journey (FR-PBK-008), with templates for new messages. */
export async function applyPlaybookUpdateAction(
  slug: string,
  journeyId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const templates: Record<string, string> = {};
  const values: Record<string, string> = {};
  for (const [k, v] of form.entries())
    if (k.startsWith('tpl:') && typeof v === 'string') {
      values[k] = v;
      if (v) templates[k.slice(4)] = v;
    }
  let version: number;
  try {
    // A live journey's update changes what customers receive: the brand's team applies it (113).
    await requireNoLiveJourneyChangeDuringViewAs(slug, journeyId);
    ({ version } = await applyPlaybookUpdate(
      appPool(),
      await actorFor(slug),
      journeyId,
      templates,
    ));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/journeys/${journeyId}`);
  revalidatePath(`/w/${slug}/journeys`);
  return { ok: true, values: { result: `Updated. The journey is now on version ${version}.` } };
}
