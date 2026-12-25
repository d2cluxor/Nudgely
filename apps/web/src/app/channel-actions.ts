'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { contextForAccount, metaProvider } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  ChannelError,
  AdsError,
  MarketingMessagesError,
  SignupError,
  applyTemplateStatuses,
  completeEmbeddedSignup,
  recordSignupAbandoned,
  refreshMarketingMessages,
  requestMarketingMessages,
  setAdConversions,
  setMarketingRoute,
  requestCoexistenceSync,
  connectMetaWhatsApp,
  disconnectChannel,
  recordChannelHealth,
  sendAccount,
  validateMetaIds,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof ChannelError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot change channels. Ask an owner or admin.';
  if (err instanceof ProviderError) return providerMessage(err);
  return null;
}

function providerMessage(err: ProviderError): string {
  switch (err.kind) {
    case 'auth_expired':
      return 'Meta did not accept the access token. Make sure it is a permanent system-user token with the whatsapp_business_messaging and whatsapp_business_management permissions.';
    case 'bad_request':
      return 'Meta could not find that phone number ID with this token. Check the ID and that the token belongs to the same business.';
    case 'rate_limited':
      return 'Meta is limiting requests right now. Wait a minute and try again.';
    case 'provider_unavailable':
      return 'Could not reach Meta. Check the server’s internet connection and try again.';
    default:
      return `Meta returned an error (${err.providerCode ?? err.kind}).`;
  }
}

/** Check the token and ids with Meta, then save the number (FR-WA-001, manual token path). */
export async function connectWhatsAppAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const input = {
    wabaId: String(form.get('wabaId') ?? '').trim(),
    phoneNumberId: String(form.get('phoneNumberId') ?? '').trim(),
    accessToken: String(form.get('accessToken') ?? '').trim(),
  };
  const values = { wabaId: input.wabaId, phoneNumberId: input.phoneNumberId };
  const invalid = validateMetaIds(input);
  if (invalid) return { error: invalid, values };
  const meta = metaProvider();
  try {
    const number = await meta.describeNumber(input.accessToken, input.phoneNumberId);
    const account = await connectMetaWhatsApp(appPool(), credentialVault(), actor, {
      ...input,
      phoneE164: number.phoneE164,
      verifiedName: number.verifiedName,
      qualityRating: number.qualityRating,
      messagingLimitTier: number.messagingLimitTier,
    });
    // Ask Meta to send this WABA's webhooks to our app. If it fails the number still works for
    // sending; the hourly check keeps statuses fresh and the page shows the warning.
    try {
      await meta.subscribeAppToWaba(
        contextForAccount(actor.workspaceId, {
          id: account.id,
          wabaId: input.wabaId,
          phoneNumberId: input.phoneNumberId,
          token: input.accessToken,
        }),
      );
    } catch {
      await recordChannelHealth(appPool(), actor.workspaceId, account.id, {
        error: 'webhook_subscribe_failed',
      });
    }
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  revalidatePath(`/w/${slug}`);
  redirect(
    form.get('from') === 'setup'
      ? `/w/${slug}/setup?step=whatsapp`
      : `/w/${slug}/settings/channels?connected=1`,
  );
}

/** Refresh quality, limit and template statuses from Meta now. */
export async function checkChannelAction(
  slug: string,
  accountId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const a = await sendAccount(appPool(), credentialVault(), actor.workspaceId, accountId);
  if (!a || a.provider !== 'meta_cloud') return { error: 'Only Meta numbers can be checked.' };
  const meta = metaProvider();
  const ctx = contextForAccount(actor.workspaceId, a);
  let updated = 0;
  try {
    await recordChannelHealth(appPool(), actor.workspaceId, a.id, await meta.getPhoneHealth(ctx));
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await meta.listTemplates(ctx, cursor);
      updated += await applyTemplateStatuses(appPool(), actor.workspaceId, a.id, r.items);
      if (!r.next) break;
      cursor = r.next;
    }
    await refreshMarketingMessages(
      appPool(),
      credentialVault(),
      actor.workspaceId,
      a.id,
      meta,
    ).catch(() => null);
  } catch (err) {
    if (err instanceof ProviderError)
      await recordChannelHealth(appPool(), actor.workspaceId, a.id, { error: err.kind });
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  revalidatePath(`/w/${slug}/templates`);
  return {
    ok: true,
    values: {
      note: updated
        ? `Checked. ${updated} template ${updated === 1 ? 'status' : 'statuses'} updated.`
        : 'Checked. Everything is up to date.',
    },
  };
}

export async function disconnectChannelAction(
  slug: string,
  accountId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await disconnectChannel(appPool(), credentialVault(), actor, accountId);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

export interface SignupResult {
  ok?: boolean;
  error?: string;
  redirectTo?: string;
}

/**
 * Embedded Signup: the browser sends the code and ids from Meta's popup. We swap the code for
 * the business token, subscribe to the account's webhooks, register a new number (not a number
 * kept on the WhatsApp Business app), save it, and for coexistence ask for the app's contacts
 * and chat history right away (the worker retries within the 24-hour window).
 */
export async function completeSignupAction(
  slug: string,
  input: {
    code: string;
    wabaId: string;
    phoneNumberId: string | null;
    businessId: string | null;
    coexistence: boolean;
    from?: string;
  },
): Promise<SignupResult> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const meta = metaProvider();
  let account;
  try {
    account = await completeEmbeddedSignup(appPool(), credentialVault(), actor, meta, {
      code: String(input.code ?? ''),
      wabaId: String(input.wabaId ?? ''),
      phoneNumberId: input.phoneNumberId ? String(input.phoneNumberId) : null,
      businessId: input.businessId ? String(input.businessId) : null,
      coexistence: Boolean(input.coexistence),
    });
  } catch (err) {
    if (err instanceof SignupError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  if (account.coexistence) {
    try {
      await requestCoexistenceSync(
        appPool(),
        credentialVault(),
        actor.workspaceId,
        account.id,
        meta,
      );
    } catch {
      // The worker asks again every minute until the 24-hour window closes.
    }
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  revalidatePath(`/w/${slug}`);
  return {
    ok: true,
    redirectTo:
      input.from === 'setup'
        ? `/w/${slug}/setup?step=whatsapp`
        : `/w/${slug}/settings/channels?connected=1`,
  };
}

/** The popup was closed or failed: keep a note in the audit log. */
export async function signupAbandonedAction(
  slug: string,
  outcome: { kind: 'cancel' | 'error'; detail: string },
): Promise<void> {
  const actor = await actorFor(slug);
  try {
    await recordSignupAbandoned(appPool(), actor, {
      kind: outcome.kind === 'error' ? 'error' : 'cancel',
      detail: String(outcome.detail ?? '').slice(0, 300),
    });
  } catch {
    // Roles without channel access get nothing to record.
  }
}

/** Ask Meta to offer the Marketing Messages API terms to this brand (B1). */
export async function requestMarketingMessagesAction(
  slug: string,
  accountId: string,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await requestMarketingMessages(appPool(), credentialVault(), actor, accountId, metaProvider());
  } catch (err) {
    if (err instanceof MarketingMessagesError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

/** Send this number's marketing through the Marketing Messages API or the plain Cloud API. */
export async function setMarketingRouteAction(
  slug: string,
  accountId: string,
  route: 'mm_api' | 'cloud_api',
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await setMarketingRoute(appPool(), actor, accountId, route);
  } catch (err) {
    if (err instanceof MarketingMessagesError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/channels`);
  return { ok: true };
}

/** Send this number's ad purchases and opt-ins to Meta's Conversions API, or stop (B2). */
export async function setAdConversionsAction(
  slug: string,
  accountId: string,
  enabled: boolean,
  _prev: FormState,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await setAdConversions(appPool(), actor, accountId, enabled);
  } catch (err) {
    if (err instanceof AdsError) return { error: err.message };
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/analytics`);
  return { ok: true };
}
