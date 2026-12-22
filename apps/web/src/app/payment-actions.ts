'use server';

import { revalidatePath } from 'next/cache';
import { razorpayProvider } from '@nudgely/adapters';
import { PaymentError, connectRazorpay, disconnectPaymentGateway } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership, verificationBlock } from '@/lib/session';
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

/** Checks the keys with Razorpay, then stores the secret in the vault. Never echoes the secret. */
export async function connectRazorpayAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const keyId = String(form.get('key_id') ?? '').trim();
  try {
    await connectRazorpay(appPool(), credentialVault(), razorpayProvider(), actor, {
      keyId,
      keySecret: String(form.get('key_secret') ?? ''),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { key_id: keyId } };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/payments`);
  return { ok: true };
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
