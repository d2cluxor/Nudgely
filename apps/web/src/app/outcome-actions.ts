'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { shopifyClient } from '@nudgely/adapters';
import { billingNoticeEmail, shopifyBillingTestMode, shopifyPricingMode } from '@nudgely/core';
import {
  BillingError,
  OutcomeError,
  billingNoticeRecipients,
  creditOutcomeDisputes,
  decideOutcomeDispute,
  optInOutcome,
  optOutOutcome,
  payOutcomeStatement,
  raiseOutcomeDispute,
  saveOutcomeTerms,
  startShopifyOutcome,
  type BillingNotice,
} from '@nudgely/db';
import { checkoutDeps, platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { mailer } from '@/lib/mailer';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import { appBaseUrl } from '@/lib/shopify';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

// H5 outcome-based pricing (migration 108). Brand actions take the member from the session and
// the brand from the URL slug (view-as staff cannot use them); console actions take the staff
// member from the session. Postgres checks both again.

const str = (form: FormData, k: string) => String(form.get(k) ?? '').trim();

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof OutcomeError || err instanceof BillingError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only the workspace owner can change how Nudgely is paid for.';
  return null;
}

const paths = (slug: string) => {
  revalidatePath(`/w/${slug}/settings/billing`);
  revalidatePath(`/w/${slug}/settings/billing/outcome`);
};

export async function optInOutcomeAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  try {
    await optInOutcome(
      appPool(),
      actor,
      {
        planCode: str(form, 'plan'),
        mode: str(form, 'mode') === 'lift' ? 'lift' : 'attributed',
        liftFallbackAgreed: form.get('lift_fallback') === 'on',
        acceptRules: form.get('accept') === 'on',
      },
      { supplier: platformBilling().supplier },
    );
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  paths(slug);
  return { ok: true };
}

/**
 * Shopify-billed brands (111): ask Shopify for the outcome subscription (fixed fee + capped usage
 * line) and send the browser to Shopify's approval page. Shopify sends the owner back to
 * outcome/shopify-return, which checks the charge with Shopify's API before enrolling.
 */
export async function startShopifyOutcomeAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  let url: string;
  try {
    const r = await startShopifyOutcome(
      appPool(),
      actor,
      {
        planCode: str(form, 'plan'),
        mode: str(form, 'mode') === 'lift' ? 'lift' : 'attributed',
        liftFallbackAgreed: form.get('lift_fallback') === 'on',
        acceptRules: form.get('accept') === 'on',
      },
      {
        api: shopifyClient(),
        vault: credentialVault(),
        test: shopifyBillingTestMode(process.env),
        mode: shopifyPricingMode(process.env),
        returnUrl: (id) =>
          `${appBaseUrl()}/w/${slug}/settings/billing/outcome/shopify-return?enrolment=${id}`,
      },
    );
    url = r.url;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  paths(slug);
  redirect(url);
}

/** Back to a flat plan: ends the outcome plan now, then Billing asks for the flat plan payment. */
export async function optOutOutcomeAction(slug: string): Promise<FormState> {
  const actor = await actorFor(slug);
  try {
    await optOutOutcome(appPool(), actor);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  paths(slug);
  redirect(`/w/${slug}/settings/billing?outcome=ended#plans-title`);
}

export async function raiseOutcomeDisputeAction(
  slug: string,
  lineId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await actorFor(slug);
  const values = { reason: str(form, 'reason'), note: str(form, 'note') };
  try {
    await raiseOutcomeDispute(appPool(), actor, {
      lineId,
      reason: values.reason,
      note: values.note || null,
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/billing/outcome`, 'layout');
  return { ok: true };
}

export async function payOutcomeAction(slug: string, statementId: string): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await actorFor(slug);
  let url: string | null = null;
  try {
    const r = await payOutcomeStatement(appPool(), actor, statementId, checkoutDeps(slug));
    if (r.kind === 'redirect') url = r.url;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  if (url) redirect(url);
  revalidatePath(`/w/${slug}/settings/billing/outcome`, 'layout');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------
const rupeesToMinor = (v: string) => (v === '' ? NaN : Math.round(Number(v) * 100));

export async function saveOutcomeTermsAction(
  planCode: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const values = Object.fromEntries(
    ['fixed_fee', 'rate', 'cap', 'minimum', 'window_hours', 'revenue_measure', 'reason'].map(
      (k) => [k, str(form, k)],
    ),
  );
  try {
    await saveOutcomeTerms(
      appPool(),
      user.id,
      planCode,
      {
        enabled: form.get('enabled') === 'on',
        fixedFeeMinor: rupeesToMinor(values.fixed_fee!),
        rateBp: values.rate === '' ? NaN : Math.round(Number(values.rate) * 100),
        capMinor: rupeesToMinor(values.cap!),
        minimumMinor: rupeesToMinor(values.minimum!),
        liftModeAllowed: form.get('lift_mode') === 'on',
        rules: {
          windowHours: Number(values.window_hours),
          channels: form.getAll('channels').map(String),
          revenueMeasure: values.revenue_measure,
        },
      },
      values.reason || null,
    );
  } catch (err) {
    if (err instanceof OutcomeError) return { error: err.message, values };
    throw err;
  }
  revalidatePath('/admin/outcome-pricing');
  return { ok: true };
}

async function emailNotices(workspaceId: string, notices: BillingNotice[]) {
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
}

export async function decideOutcomeDisputeAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const accept = str(form, 'decision') === 'accept';
  const note = str(form, 'note') || null;
  try {
    const d = await decideOutcomeDispute(appPool(), user.id, id, accept, note);
    if (accept) {
      const notices = await creditOutcomeDisputes(
        appPool(),
        d.workspaceId,
        platformBilling().supplier,
      );
      await emailNotices(d.workspaceId, notices);
    }
  } catch (err) {
    if (err instanceof OutcomeError) return { error: err.message, values: { note: note ?? '' } };
    throw err;
  }
  revalidatePath('/admin/outcome-pricing');
  return { ok: true };
}
