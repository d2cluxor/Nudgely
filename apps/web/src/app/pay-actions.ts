'use server';

import { revalidatePath } from 'next/cache';
import type { OrderStatus, PayItem } from '@nudgely/core';
import {
  PayRequestError,
  checkPaymentNow,
  requestPayment,
  savePayConfig,
  savePaySettings,
  simulatePayment,
  updateOrderStatus,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof PayRequestError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  return null;
}

const refresh = (slug: string) => {
  revalidatePath(`/w/${slug}/inbox`);
  revalidatePath(`/w/${slug}/payments`);
};

export async function savePaySettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await savePaySettings(appPool(), actor, {
      enabled: form.get('enabled') === 'on',
      provider: String(form.get('provider') ?? ''),
      configurationName: String(form.get('configurationName') ?? ''),
      goodsType: String(form.get('goodsType') ?? 'physical-goods'),
      expiryMinutes: Number(form.get('expiryHours') ?? 24) * 60,
      autoProcessing: form.get('autoProcessing') === 'on',
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/payments`);
  refresh(slug);
  return { ok: true };
}

export interface PayRequestPayload {
  items: PayItem[];
  shippingPaise: number;
  discountPaise: number;
  taxPaise: number;
  note?: string;
  body?: string;
  orderId?: string | null;
}

export async function requestPaymentAction(
  slug: string,
  contactId: string,
  p: PayRequestPayload,
): Promise<{
  ok?: boolean;
  error?: string;
  referenceId?: string;
  sentAs?: 'interactive' | 'template';
}> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  try {
    const items = Array.isArray(p.items) ? p.items.slice(0, 50) : [];
    const r = await requestPayment(appPool(), actor, contactId, {
      items: items.map((i) => ({
        name: String(i.name ?? ''),
        amountPaise: Number(i.amountPaise),
        quantity: Number(i.quantity),
      })),
      shippingPaise: Number(p.shippingPaise) || 0,
      discountPaise: Number(p.discountPaise) || 0,
      taxPaise: Number(p.taxPaise) || 0,
      ...(p.note ? { note: String(p.note) } : {}),
      body: p.body ? String(p.body) : null,
      orderId: p.orderId ?? null,
    });
    refresh(slug);
    return { ok: true, referenceId: r.referenceId, sentAs: r.sentAs };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function updateOrderStatusAction(
  slug: string,
  id: string,
  to: OrderStatus,
  description?: string,
): Promise<{ ok?: boolean; error?: string }> {
  const actor = await actorFor(slug);
  try {
    await updateOrderStatus(appPool(), actor, id, to, description);
    refresh(slug);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Test number only: pretend the customer paid (or a payment failed). */
export async function simulatePaymentAction(
  slug: string,
  id: string,
  outcome: 'captured' | 'failed',
): Promise<{ ok?: boolean; error?: string }> {
  if (!sandboxChannelEnabled()) return { error: 'The test number is switched off.' };
  const actor = await actorFor(slug);
  try {
    await simulatePayment(appPool(), actor, id, outcome);
    refresh(slug);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** G12: a WhatsApp number's own payment configuration (an empty name goes back to the default). */
export async function savePayConfigAction(
  slug: string,
  channelAccountId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = {
    provider: String(form.get('provider') ?? ''),
    configurationName: String(form.get('configurationName') ?? ''),
  };
  try {
    await savePayConfig(appPool(), actor, channelAccountId, values);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/payments`);
  return { ok: true, values };
}

/** "Check now": ask WhatsApp about a waiting payment at the next pass. */
export async function checkPaymentNowAction(
  slug: string,
  id: string,
): Promise<{ ok?: boolean; error?: string }> {
  const actor = await actorFor(slug);
  try {
    const queued = await checkPaymentNow(appPool(), actor, id);
    refresh(slug);
    return queued ? { ok: true } : { error: 'This request is no longer waiting for payment.' };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}
