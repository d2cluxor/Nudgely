'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { whatsAppProviderFor } from '@nudgely/adapters';
import { isStarterPlaybook } from '@nudgely/core';
import {
  ComplianceError,
  JourneyError,
  OnboardingError,
  TemplateError,
  armJourney,
  createStarterTemplates,
  enableOrderUpdatesFromOrders,
  getOnboarding,
  installPlaybook,
  listChannelAccounts,
  listJourneys,
  playbookSetup,
  publishStarterNotice,
  starterNeedsStore,
  submitTemplate,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { requireMembership, requireNoSendDuringViewAs, verificationBlock } from '@/lib/session';
import { accountContext } from '@/lib/whatsapp';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (
    err instanceof JourneyError ||
    err instanceof TemplateError ||
    err instanceof ComplianceError ||
    err instanceof OnboardingError
  )
    return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return null;
}

/** Step 3: publish the WhatsApp marketing notice (the text shown, which the merchant may edit). */
export async function publishNoticeSetupAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const text = String(form.get('text') ?? '');
  try {
    await publishStarterNotice(appPool(), await actorFor(slug), text);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { text } };
    throw err;
  }
  revalidatePath(`/w/${slug}/setup`);
  redirect(`/w/${slug}/setup`);
}

/**
 * Step 4 in one click: create the playbook's templates, submit them to Meta, install the journey
 * with those templates, and arm it so it switches on as soon as Meta approves.
 */
export async function quickStartAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const block = await verificationBlock(slug);
  if (block) return { error: block };
  const key = String(form.get('playbook') ?? '');
  if (!isStarterPlaybook(key)) return { error: 'Choose one of the journeys.' };
  const actor = await actorFor(slug);
  try {
    const accounts = await listChannelAccounts(appPool(), actor);
    const account = accounts.find((a) => a.channel === 'whatsapp' && a.status === 'active');
    if (!account) return { error: 'Connect your WhatsApp number first (step 2).' };
    if (starterNeedsStore(key) && !(await storeConnected(slug)))
      return {
        error:
          'This journey starts from Shopify orders and carts: connect your store first (step 1).',
      };
    const r = await createStarterTemplates(appPool(), actor, key, linkBase());
    const ctx = r.drafts.length ? await accountContext(actor.workspaceId, account) : null;
    for (const id of r.drafts)
      await submitTemplate(appPool(), actor, id, account.id, (input) =>
        whatsAppProviderFor(account.provider).submitTemplate(ctx!, input),
      );
    const setup = await playbookSetup(appPool(), actor, key);
    const templates: Record<string, string> = {};
    for (const s of setup.slots)
      if (s.kind === 'template' && s.suggestedTemplateId) templates[s.key] = s.suggestedTemplateId;
    let journeyId: string;
    try {
      journeyId = await installPlaybook(appPool(), actor, key, {
        templates,
        prepaidTiming: 'standalone',
      });
    } catch (err) {
      // Already set up (perhaps from the Journeys page): arm that one instead.
      if (!(err instanceof JourneyError && err.code === 'exists')) throw err;
      const existing = (await listJourneys(appPool(), actor)).find(
        (j) => j.playbookKey === key && j.status !== 'archived',
      );
      if (!existing) throw err;
      journeyId = existing.id;
    }
    await armJourney(appPool(), actor, journeyId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/setup`);
  revalidatePath(`/w/${slug}/journeys`);
  redirect(`/w/${slug}/setup?step=approval`);
}

/** Arm an existing draft journey (set up earlier on the Journeys page). */
export async function armJourneyAction(
  slug: string,
  journeyId: string,
  _prev: FormState,
): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  try {
    const r = await armJourney(appPool(), await actorFor(slug), journeyId);
    revalidatePath(`/w/${slug}/setup`);
    return {
      ok: true,
      values: { result: r.live ? 'It is live.' : 'It will switch on when Meta approves.' },
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** The merchant ticks “an order counts as agreement to order updates”. */
export async function enableOrderUpdatesAction(slug: string, _prev: FormState): Promise<FormState> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  try {
    await enableOrderUpdatesFromOrders(appPool(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/setup`);
  revalidatePath(`/w/${slug}/settings/compliance`);
  return { ok: true };
}

async function storeConnected(slug: string): Promise<boolean> {
  return (await getOnboarding(appPool(), await actorFor(slug))).facts.store;
}
