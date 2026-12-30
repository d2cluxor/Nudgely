'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  SupportError,
  billingNoticeEmail,
  parseHolidayList,
  supportReplyEmail,
  type TicketStatus,
} from '@nudgely/core';
import {
  BillingError,
  assignTicket,
  billingNoticeRecipients,
  cancelWalletRefund,
  createStatusIncident,
  decideWalletRefund,
  markRefundLinePaid,
  openTicket,
  processWalletRefunds,
  replyMyTicket,
  requestWalletRefund,
  resolveMyTicket,
  setTicketStatus,
  staffReplyTicket,
  updateStatusIncident,
  type BillingNotice,
} from '@nudgely/db';
import { platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { mailer } from '@/lib/mailer';
import { requireMembership } from '@/lib/session';
import { appBaseUrl } from '@/lib/shopify';
import { requireStaff } from '@/lib/staff';
import type { FormState } from './actions';

// F4 fair billing and support (migration 092). Brand actions take the member from the session
// and the brand from the URL slug; console actions take the staff member from the session.
// Postgres checks both again.

const str = (form: FormData, k: string) => String(form.get(k) ?? '').trim();
const SUPPORT_STAFF = ['owner', 'developer', 'support'] as const;

function failure(err: unknown, values: Record<string, string> = {}): FormState {
  if (err instanceof SupportError || err instanceof BillingError)
    return { error: err.message, values };
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { error: 'Only the workspace owner can do this.', values };
  throw err;
}

async function screenshotFrom(form: FormData) {
  const f = form.get('screenshot');
  return f instanceof File && f.size
    ? { bytes: new Uint8Array(await f.arrayBuffer()), name: f.name }
    : null;
}

// ---------------------------------------------------------------------------------------------
// Brand: tickets
// ---------------------------------------------------------------------------------------------

export async function openTicketAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = {
    subject: str(form, 'subject'),
    category: str(form, 'category'),
    description: str(form, 'description'),
  };
  let id: string;
  try {
    id = await openTicket(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id },
      values,
      {
        screenshot: await screenshotFrom(form),
        holidays: parseHolidayList(process.env.SUPPORT_HOLIDAYS),
      },
    );
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(`/w/${slug}/help`);
  redirect(`/w/${slug}/help/tickets/${id}?new=1`);
}

export async function replyTicketAction(
  slug: string,
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const body = str(form, 'body');
  try {
    await replyMyTicket(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id },
      id,
      body,
      await screenshotFrom(form),
    );
  } catch (err) {
    return failure(err, { body });
  }
  revalidatePath(`/w/${slug}/help/tickets/${id}`);
  return { ok: true };
}

export async function resolveTicketAction(slug: string, id: string): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  await resolveMyTicket(appPool(), { workspaceId: membership.workspaceId, userId: user.id }, id);
  revalidatePath(`/w/${slug}/help/tickets/${id}`);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Brand: wallet refunds
// ---------------------------------------------------------------------------------------------

export async function requestRefundAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  const values = { amount: str(form, 'amount'), reason: str(form, 'reason') };
  try {
    await requestWalletRefund(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      { amountInr: values.amount ? Number(values.amount) : null, reason: values.reason },
    );
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath(`/w/${slug}/settings/billing`);
  return { ok: true };
}

export async function cancelRefundAction(slug: string, id: string): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await cancelWalletRefund(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      id,
    );
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/w/${slug}/settings/billing`);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Console: tickets
// ---------------------------------------------------------------------------------------------

export async function staffReplyAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...SUPPORT_STAFF]);
  const body = str(form, 'body');
  const internal = form.get('internal') === 'on';
  try {
    const r = await staffReplyTicket(appPool(), user.id, id, body, internal);
    // Tell whoever opened the ticket by email (best effort: the in-app notice is already there).
    if (r)
      for (const n of r.notify)
        await mailer()
          .send(
            supportReplyEmail({
              to: n.email,
              brandName: r.brand.name,
              ticketNumber: r.number,
              subject: r.subject,
              excerpt: body,
              url: `${appBaseUrl()}/w/${r.brand.slug}/help/tickets/${r.ticketId}`,
            }),
          )
          .catch(() => undefined);
  } catch (err) {
    return failure(err, { body, internal: internal ? 'on' : '' });
  }
  revalidatePath(`/admin/support/${id}`);
  revalidatePath('/admin/support');
  return { ok: true };
}

export async function ticketStatusAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...SUPPORT_STAFF]);
  try {
    await setTicketStatus(appPool(), user.id, id, str(form, 'status') as TicketStatus);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/admin/support/${id}`);
  return { ok: true };
}

export async function assignTicketAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...SUPPORT_STAFF]);
  try {
    await assignTicket(appPool(), user.id, id, str(form, 'staff') || null);
  } catch (err) {
    return failure(err);
  }
  revalidatePath(`/admin/support/${id}`);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Console: status page incidents
// ---------------------------------------------------------------------------------------------

export async function createIncidentAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { user } = await requireStaff([...SUPPORT_STAFF]);
  const values = {
    title: str(form, 'title'),
    status: str(form, 'status'),
    impact: str(form, 'impact'),
    body: str(form, 'body'),
  };
  try {
    await createStatusIncident(appPool(), user.id, {
      ...values,
      components: form.getAll('components').map(String),
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath('/admin/status');
  revalidatePath('/status');
  return { ok: true };
}

export async function updateIncidentAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff([...SUPPORT_STAFF]);
  const values = {
    status: str(form, 'status'),
    impact: str(form, 'impact'),
    body: str(form, 'body'),
  };
  try {
    await updateStatusIncident(appPool(), user.id, id, {
      ...values,
      components: form.getAll('components').map(String),
    });
  } catch (err) {
    return failure(err, values);
  }
  revalidatePath('/admin/status');
  revalidatePath('/status');
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Console: wallet refunds (owner level approves; money goes back through the gateway)
// ---------------------------------------------------------------------------------------------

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
            url: `${appBaseUrl()}/w/${to.slug}/settings/billing`,
            policyUrl: `${appBaseUrl()}/billing-policy`,
          }),
        )
        .catch(() => undefined);
}

export async function decideRefundAction(
  id: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const approve = str(form, 'decision') === 'approve';
  const note = str(form, 'note') || null;
  try {
    const r = await decideWalletRefund(appPool(), user.id, id, approve, note);
    if (approve) {
      const b = platformBilling();
      const out = await processWalletRefunds(appPool(), r.workspaceId, {
        gateway: b.gateway,
        supplier: b.supplier,
      });
      await emailNotices(r.workspaceId, [
        {
          type: 'billing_refund_update',
          payload: { status: 'approved', gross_minor: Math.round(r.amountMinor * 1.18) },
        },
        ...out.notices,
      ]);
    } else {
      await emailNotices(r.workspaceId, [
        { type: 'billing_refund_update', payload: { status: 'rejected', note } },
      ]);
    }
  } catch (err) {
    return failure(err, { note: note ?? '' });
  }
  revalidatePath('/admin/support/refunds');
  return { ok: true };
}

export async function refundLinePaidAction(
  lineId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user } = await requireStaff(['owner']);
  const reference = str(form, 'reference');
  try {
    const workspaceId = await markRefundLinePaid(appPool(), user.id, lineId, reference);
    const b = platformBilling();
    const out = await processWalletRefunds(appPool(), workspaceId, {
      gateway: b.gateway,
      supplier: b.supplier,
    });
    await emailNotices(workspaceId, out.notices);
  } catch (err) {
    return failure(err, { reference });
  }
  revalidatePath('/admin/support/refunds');
  return { ok: true };
}
