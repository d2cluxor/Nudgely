'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { billingNoticeEmail, type BillingInterval } from '@nudgely/core';
import {
  BillingError,
  billingNoticeRecipients,
  issueAwaitingOutcomeInvoices,
  cancelAtPeriodEnd,
  keepCurrentPlan,
  paySandboxPayment,
  saveBillingProfile,
  startCheckout,
} from '@nudgely/db';
import { checkoutDeps, platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { mailer } from '@/lib/mailer';
import { appBaseUrl } from '@/lib/shopify';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof BillingError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only the workspace owner can pay or change the plan.';
  return null;
}

const text = (form: FormData, k: string) => String(form.get(k) ?? '').trim();

export async function saveBillingProfileAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = Object.fromEntries(
    [
      'legal_name',
      'gstin',
      'address_line1',
      'address_line2',
      'city',
      'state_code',
      'pincode',
      'emails',
    ].map((k) => [k, text(form, k)]),
  );
  try {
    await saveBillingProfile(appPool(), actor, {
      legalName: values.legal_name!,
      gstin: values.gstin!,
      addressLine1: values.address_line1!,
      addressLine2: values.address_line2!,
      city: values.city!,
      stateCode: values.state_code!,
      pincode: values.pincode!,
      emails: values.emails!,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  // An outcome invoice waiting for these details (Shopify could not charge a month) is issued now.
  await issueOutcomeInvoicesWaiting(actor.workspaceId);
  revalidatePath(`/w/${slug}/settings/billing`);
  revalidatePath(`/w/${slug}/settings/billing/outcome`);
  return { ok: true };
}

async function issueOutcomeInvoicesWaiting(workspaceId: string): Promise<void> {
  try {
    const notices = await issueAwaitingOutcomeInvoices(
      appPool(),
      workspaceId,
      platformBilling().supplier,
    );
    if (!notices.length) return;
    const to = await billingNoticeRecipients(appPool(), workspaceId);
    if (!to) return;
    for (const n of notices)
      for (const email of to.emails)
        await mailer()
          .send(
            billingNoticeEmail({
              to: email,
              brandName: to.brandName,
              type: n.type,
              payload: n.payload,
              url: `${appBaseUrl()}/w/${to.slug}/settings/billing/outcome`,
              policyUrl: `${appBaseUrl()}/billing-policy`,
            }),
          )
          .catch(() => undefined);
  } catch {
    // The daily outcome-billing run issues it anyway.
  }
}

/** Plan purchase or wallet top-up: sends the browser to Cashfree or Razorpay (or the test page). */
export async function checkoutAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  const kind = text(form, 'kind');
  let url: string;
  try {
    const r = await startCheckout(
      appPool(),
      actor,
      kind === 'topup'
        ? { kind: 'topup', amountInr: Number(text(form, 'amount')) }
        : {
            kind: 'plan',
            plan: text(form, 'plan'),
            interval: (text(form, 'interval') === 'year' ? 'year' : 'month') as BillingInterval,
          },
      checkoutDeps(slug),
    );
    if (r.kind === 'scheduled') {
      revalidatePath(`/w/${slug}/settings/billing`);
      return { ok: true, values: { note: r.note } };
    }
    url = r.url;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values: { amount: text(form, 'amount') } };
    throw err;
  }
  redirect(url);
}

export async function keepPlanAction(slug: string): Promise<FormState> {
  try {
    await keepCurrentPlan(appPool(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/billing`);
  return { ok: true };
}

export async function cancelPlanAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  try {
    await cancelAtPeriodEnd(appPool(), await actorFor(slug), text(form, 'reason'));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/billing`);
  return { ok: true };
}

/** The test payment page's "Pay" button (servers without Nudgely's gateway keys). */
export async function paySandboxAction(slug: string, paymentId: string): Promise<FormState> {
  if (platformBilling().mode !== 'sandbox')
    return { error: 'Test payments are off on this server.' };
  const actor = await actorFor(slug);
  const r = await paySandboxPayment(appPool(), actor, paymentId, platformBilling().supplier);
  if (r === 'not_found' || r === 'failed')
    return { error: 'This payment can no longer be paid. Start again from Billing.' };
  revalidatePath(`/w/${slug}`, 'layout');
  redirect(`/w/${slug}/settings/billing?paid=1`);
}
