'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { testPushPayload } from '@nudgely/core';
import {
  expoPushConfigFromEnv,
  expoPushSender,
  webPushConfigFromEnv,
  webPushSender,
} from '@nudgely/adapters';
import {
  PushError,
  ownPushTargets,
  recordOwnPushResults,
  removePushSubscription,
  savePushPrefs,
  savePushSubscription,
} from '@nudgely/db';
import { checkActionLimit } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof PushError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only teammates who reply to chats can get chat notifications.';
  return null;
}

type Result = { ok?: boolean; error?: string };
const page = (slug: string) => revalidatePath(`/w/${slug}/settings/notifications`);

/** Saves this browser's push subscription (from PushManager.subscribe). */
export async function savePushSubscriptionAction(
  slug: string,
  sub: { endpoint: string; p256dh: string; auth: string },
): Promise<Result> {
  const actor = await actorFor(slug);
  const over = await checkActionLimit('testPush', actor.userId);
  if (over) return { error: over.message };
  const cfg = webPushConfigFromEnv();
  if (!cfg) return { error: 'Notifications are not set up on this server yet.' };
  try {
    await savePushSubscription(
      appPool(),
      actor,
      {
        endpoint: String(sub?.endpoint ?? ''),
        p256dh: String(sub?.p256dh ?? ''),
        auth: String(sub?.auth ?? ''),
        userAgent: (await headers()).get('user-agent'),
      },
      { extraOrigins: cfg.extraOrigins },
    );
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  page(slug);
  return { ok: true };
}

/** "Turn off on this device": forget this browser's subscription. */
export async function removeThisDeviceAction(slug: string, endpoint: string): Promise<Result> {
  const actor = await actorFor(slug);
  try {
    await removePushSubscription(appPool(), actor, { endpoint: String(endpoint ?? '') });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  page(slug);
  return { ok: true };
}

export async function removePushDeviceAction(slug: string, id: string): Promise<Result> {
  const actor = await actorFor(slug);
  try {
    await removePushSubscription(appPool(), actor, { id: String(id ?? '') });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  page(slug);
  return { ok: true };
}

/** Sends a test notification to all of the member's devices right away. */
export async function sendTestPushAction(
  slug: string,
): Promise<Result & { sent?: number; failed?: number }> {
  const actor = await actorFor(slug);
  const cfg = webPushConfigFromEnv();
  try {
    const { targets: all, brand } = await ownPushTargets(appPool(), actor);
    // Phone-app devices go through the Expo push service, which needs no server keys.
    const targets = cfg ? all : all.filter((t) => t.kind === 'expo');
    if (!targets.length)
      return {
        error: all.length
          ? 'Notifications are not set up on this server yet.'
          : 'Turn notifications on for this device first.',
      };
    const send = cfg ? webPushSender(cfg) : null;
    const sendExpo = expoPushSender(expoPushConfigFromEnv());
    const payload = testPushPayload(slug, brand);
    const results = await Promise.all(
      targets.map(async (t) => ({
        subscriptionId: t.subscriptionId,
        ...(await (t.kind === 'expo' || !send ? sendExpo(t, payload) : send(t, payload))),
      })),
    );
    const sum = await recordOwnPushResults(appPool(), actor, results);
    page(slug);
    if (!sum.sent)
      return {
        error: sum.removed
          ? 'Your devices had stopped accepting notifications and were removed. Turn them on again.'
          : 'The push service did not accept the test. Try again in a minute.',
      };
    return { ok: true, sent: sum.sent, failed: sum.failed + sum.removed };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function savePushPrefsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await savePushPrefs(appPool(), actor, {
      mine: form.get('mine') === 'on',
      unassigned: form.get('unassigned') === 'on',
      all: form.get('all') === 'on',
      onlyWhenAvailable: form.get('onlyWhenAvailable') === 'on',
      showPreview: form.get('showPreview') === 'on',
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  page(slug);
  return { ok: true };
}
