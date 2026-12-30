'use server';

import { revalidatePath } from 'next/cache';
import { paymentGatewayFor, paymentGateways } from '@nudgely/adapters';
import type { GatewayName } from '@nudgely/core/ports';
import {
  PaymentError,
  connectPaymentGateway,
  disconnectPaymentGateway,
  requestChatPaymentRefund,
  requestRefund,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof PaymentError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

const GATEWAYS: GatewayName[] = ['razorpay', 'cashfree', 'payu'];

/**
 * Checks the keys with the chosen gateway (Razorpay, Cashfree or PayU), then stores the secret in
 * the vault. Replaces any gateway connected before. Never echoes the secret.
 */
export async function connectGatewayAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const provider = String(form.get('provider') ?? 'razorpay') as GatewayName;
  const keyId = String(form.get('key_id') ?? '').trim();
  const mode = String(form.get('mode') ?? '');
  if (!GATEWAYS.includes(provider)) return { error: 'Choose Razorpay, Cashfree or PayU.' };
  try {
    await connectPaymentGateway(appPool(), credentialVault(), paymentGatewayFor(provider), actor, {
      provider,
      keyId,
      keySecret: String(form.get('key_secret') ?? ''),
      ...(mode === 'test' || mode === 'live' ? { mode } : {}),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { key_id: keyId, provider, mode } };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/payments`);
  return { ok: true, values: { provider } };
}

export async function disconnectGatewayAction(slug: string): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await disconnectPaymentGateway(appPool(), credentialVault(), actor);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/payments`);
  return { ok: true };
}

/** Rupees as typed ("249.50", "₹1,000") to whole paise, or null. */
function paiseFrom(text: string): number | null {
  const clean = text.replace(/[₹,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [r, p = ''] = clean.split('.');
  return Number(r) * 100 + Number(p.padEnd(2, '0'));
}

/** Owner or admin: refund all or part of a paid link through the brand's gateway. */
export async function refundPaymentAction(
  slug: string,
  linkId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  if (actor.role !== 'owner' && actor.role !== 'admin')
    return { error: 'Only owners and admins can refund payments.' };
  const amount = String(form.get('amount') ?? '');
  const reason = String(form.get('reason') ?? '');
  const amountPaise = paiseFrom(amount);
  if (amountPaise === null)
    return { error: 'Type the amount in rupees, for example 249.50.', values: { amount, reason } };
  try {
    const r = await requestRefund(appPool(), credentialVault(), paymentGateways(), actor, {
      linkId,
      amountPaise,
      reason,
    });
    revalidatePath(`/w/${slug}/settings/payments`);
    if (r.status === 'failed') return { error: r.lastError ?? 'The gateway refused the refund.' };
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { amount, reason } };
    throw err;
  }
}

/** G12, owner or admin: refund a payment taken inside WhatsApp through the connected gateway. */
export async function refundChatPaymentAction(
  slug: string,
  requestId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  if (actor.role !== 'owner' && actor.role !== 'admin')
    return { error: 'Only owners and admins can refund payments.' };
  const amount = String(form.get('amount') ?? '');
  const reason = String(form.get('reason') ?? '');
  const amountPaise = paiseFrom(amount);
  if (amountPaise === null)
    return { error: 'Type the amount in rupees, for example 249.50.', values: { amount, reason } };
  try {
    const r = await requestChatPaymentRefund(
      appPool(),
      credentialVault(),
      paymentGateways(),
      actor,
      { requestId, amountPaise, reason },
    );
    revalidatePath(`/w/${slug}/settings/payments`);
    if (r.status === 'failed') return { error: r.lastError ?? 'The gateway refused the refund.' };
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { amount, reason } };
    throw err;
  }
}
