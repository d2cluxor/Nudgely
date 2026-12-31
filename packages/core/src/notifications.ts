/**
 * How each notification type reads in the bell and on the notifications page (doc 03 F-16).
 * Payloads are written by the db layer; anything missing falls back to a plain line, and an
 * unknown type still shows rather than disappearing.
 */
import { describeHealthAlertNotification } from './health-alerts';

export interface NotificationView {
  title: string;
  body: string | null;
  /** Path inside the workspace, starting with '/'; the caller prefixes `/w/<slug>`. */
  href: string | null;
  tone: 'info' | 'warning' | 'danger';
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);

const ERASURE_FROM: Record<string, string> = {
  contact_request: 'A customer asked for their data to be deleted.',
  merchant_request: 'Your team asked for a contact’s data to be deleted.',
  shopify_customers_redact: 'Shopify sent a customer data deletion request; it runs automatically.',
  shopify_shop_redact: 'Shopify asked for all store data to be deleted.',
};

export function describeNotification(
  type: string,
  payload: Record<string, unknown>,
): NotificationView {
  switch (type) {
    case 'erasure_requested': {
      const origin = str(payload.origin) ?? '';
      return {
        title: 'Erasure request',
        body: ERASURE_FROM[origin] ?? 'A request to delete a contact’s data was recorded.',
        href: '/settings/compliance#erasure-title',
        tone: origin === 'shopify_customers_redact' ? 'info' : 'warning',
      };
    }
    case 'shopify_data_request': {
      const contact = id(payload.contact_id);
      return {
        title: 'Customer data request from Shopify',
        body: contact
          ? 'A customer asked the store for their data. Download a copy and send it to them.'
          : 'A customer asked the store for their data, but no matching contact was found here.',
        href: contact ? `/audience/${contact}#access-title` : null,
        tone: 'warning',
      };
    }
    case 'cod_paid_then_cancel': {
      const number = str(payload.order_number);
      return {
        title: 'Paid online, then asked to cancel',
        body: `Order ${number ?? ''} was paid online and the customer also asked to cancel. Check with them: keep the order, or cancel it and refund through your payment gateway.`.replace(
          '  ',
          ' ',
        ),
        href: '/cod?view=action',
        tone: 'warning',
      };
    }
    case 'billing_outcome_statement': {
      const fee = Number(payload.fee_minor);
      const sid = id(payload.statement_id);
      return {
        title: `Outcome statement for ${str(payload.month) ?? 'last month'} is final`,
        body:
          Number.isFinite(fee) && fee > 0
            ? `Fee ₹${(fee / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} + GST. Check the orders we counted and pay from Billing.`
            : 'Nothing to pay this month. You can still check the orders we counted.',
        href: sid ? `/settings/billing/outcome/${sid}` : '/settings/billing/outcome',
        tone: Number.isFinite(fee) && fee > 0 ? 'warning' : 'info',
      };
    }
    case 'billing_outcome_fallback': {
      const sid = id(payload.statement_id);
      const total = Number(payload.total_minor);
      const awaiting = payload.state === 'awaiting_billing_details';
      return {
        title: awaiting
          ? `Add billing details for your ${str(payload.month) ?? 'last'} outcome invoice`
          : `Outcome invoice for ${str(payload.month) ?? 'last month'}`,
        body: awaiting
          ? 'Shopify could not charge this month, so we bill it on a Nudgely GST invoice. Add your billing details so we can issue it.'
          : `Shopify could not charge this month, so it is on a Nudgely GST invoice${Number.isFinite(total) && total > 0 ? ` of ₹${(total / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} incl. GST` : ''}. Pay it from the statement.`,
        href: awaiting
          ? '/settings/billing#details-title'
          : sid
            ? `/settings/billing/outcome/${sid}`
            : '/settings/billing/outcome',
        tone: 'warning',
      };
    }
    case 'billing_outcome_dispute': {
      const credit = Number(payload.credit_minor);
      const sid = id(payload.statement_id);
      return {
        title: 'Flagged order accepted',
        body: `Order ${str(payload.order_number) ?? ''} no longer counts.${Number.isFinite(credit) && credit > 0 ? ` Credit ₹${(credit / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} + GST comes off your next payment.` : ''}`.replace(
          '  ',
          ' ',
        ),
        href: sid ? `/settings/billing/outcome/${sid}` : '/settings/billing/outcome',
        tone: 'info',
      };
    }
    case 'billing_paid': {
      const total = Number(payload.total_minor);
      return {
        title: 'Payment received',
        body: `${str(payload.label) ?? 'Your payment'}${Number.isFinite(total) && total > 0 ? `: ₹${(total / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} incl. GST` : ''}. The invoice is in Billing.`,
        href: '/settings/billing#invoices',
        tone: 'info',
      };
    }
    case 'billing_trial_ending':
    case 'billing_renewal_due': {
      const days = Number(payload.days) || 1;
      const when = days <= 1 ? 'tomorrow' : `in ${days} days`;
      return {
        title:
          type === 'billing_trial_ending' ? `Your trial ends ${when}` : `Your plan renews ${when}`,
        body:
          type === 'billing_trial_ending'
            ? 'Choose a plan to keep campaigns and journeys running.'
            : 'Pay for the next period so nothing pauses.',
        href: '/settings/billing',
        tone: 'warning',
      };
    }
    case 'billing_trial_hold':
    case 'billing_hold': {
      const all = payload.hold === 'all';
      return {
        title: all ? 'Sending is paused' : 'Campaigns are paused',
        body: all
          ? 'Nothing is sent until you choose a plan. Your data is safe.'
          : type === 'billing_trial_hold'
            ? 'Your trial has ended. Order updates keep going and nothing was deleted; choose a plan to restart campaigns.'
            : 'Your plan is unpaid. Order updates keep going for now; pay to restart campaigns.',
        href: '/settings/billing',
        tone: 'danger',
      };
    }
    case 'store_uninstalled':
      return {
        title: 'Shopify app uninstalled',
        body: 'Running campaigns were paused and scheduled ones went back to drafts.',
        href: '/settings/store',
        tone: 'danger',
      };
    case 'webhook_paused':
    case 'webhook_disabled':
    case 'webhook_dead_letter': {
      const endpoint = id(payload.endpoint_id);
      const url = str(payload.url);
      const body =
        type === 'webhook_paused'
          ? `Deliveries to ${url ?? 'an endpoint'} were paused after ${Number(payload.failures) || 'repeated'} failures in a row.`
          : type === 'webhook_disabled'
            ? `${url ?? 'An endpoint'} answered 410 Gone, so it was turned off.`
            : `A ${str(payload.event_type) ?? 'webhook'} event to ${url ?? 'an endpoint'} ran out of retries.`;
      return {
        title:
          type === 'webhook_dead_letter'
            ? 'Webhook event not delivered'
            : type === 'webhook_paused'
              ? 'Webhook paused'
              : 'Webhook turned off',
        body,
        href: endpoint ? `/settings/webhooks/${endpoint}` : '/settings/webhooks',
        tone: type === 'webhook_dead_letter' ? 'warning' : 'danger',
      };
    }
    case 'journey_live': {
      const journey = id(payload.journey_id);
      return {
        title: `${str(payload.name) ?? 'Your journey'} is live`,
        body: 'Meta approved its templates, so it switched on. Messages go out as shoppers trigger it.',
        href: journey ? `/journeys/${journey}` : '/journeys',
        tone: 'info',
      };
    }
    case 'campaign_approval_requested':
    case 'campaign_approved':
    case 'campaign_rejected': {
      const campaign = id(payload.campaign_id);
      const name = str(payload.name) ?? 'A campaign';
      const by = str(payload.by);
      const note = str(payload.note);
      return type === 'campaign_approval_requested'
        ? {
            title: `${name} needs your approval`,
            body: `${by ? `${by} asked to send it` : 'Someone asked to send it'}${Number(payload.recipients) > 0 ? ` to about ${Number(payload.recipients).toLocaleString('en-IN')} people` : ''}. Approve or reject it on the campaign page.`,
            href: campaign ? `/campaigns/${campaign}` : '/campaigns',
            tone: 'warning',
          }
        : type === 'campaign_approved'
          ? {
              title: `${name} was approved`,
              body: `${by ? `${by} approved it. ` : ''}It is scheduled or sending now.`,
              href: campaign ? `/campaigns/${campaign}` : '/campaigns',
              tone: 'info',
            }
          : {
              title: `${name} was not approved`,
              body: `${note ? `Note: ${note} ` : ''}It is back in draft. Change it and ask again.`,
              href: campaign ? `/campaigns/${campaign}` : '/campaigns',
              tone: 'warning',
            };
    }
    case 'ad_promotion_approval_requested':
    case 'ad_promotion_approved':
    case 'ad_promotion_rejected': {
      const promo = id(payload.promotion_id);
      const name = str(payload.name) ?? 'An ad promotion';
      const max = Number(payload.max_spend_inr);
      const money = max > 0 ? ` (up to ₹${max.toLocaleString('en-IN')})` : '';
      const href = promo ? `/ads/${promo}` : '/ads';
      if (type === 'ad_promotion_approval_requested')
        return {
          title: `${name} needs your approval to spend${money}`,
          body: `${str(payload.by) ?? 'Someone'} wants to run this as a Meta ad. Nothing is spent until an owner or admin approves it.`,
          href,
          tone: 'warning',
        };
      if (type === 'ad_promotion_approved')
        return {
          title: `${name} was approved${money}`,
          body: 'It is being created on Meta. Meta reviews ads before they run.',
          href,
          tone: 'info',
        };
      return {
        title: `${name} was not approved`,
        body: `${str(payload.note) ? `Note: ${str(payload.note)} ` : ''}It is back in draft. Change it and ask again.`,
        href,
        tone: 'warning',
      };
    }
    case 'ai_handoff': {
      const contact = id(payload.contact_id);
      const reason = str(payload.reason);
      return {
        title: 'AI assistant handed a chat to your team',
        body: reason
          ? `Reason: ${reason}. Reply in the inbox.`
          : 'A customer needs a person. Reply in the inbox.',
        href: contact ? `/inbox?c=${contact}` : '/inbox',
        tone: 'warning',
      };
    }
    // H2 AI voice agent (migration 105): a call needs a person (or an order change by hand).
    case 'voice_handoff': {
      const contact = id(payload.contact_id);
      const reason = str(payload.reason);
      return {
        title: 'AI voice agent needs your team',
        body: reason
          ? `After a call: ${reason}. Call or message the customer back.`
          : 'A customer on a call needs a person. Call or message them back.',
        href: contact ? `/inbox?c=${contact}` : '/calls',
        tone: 'warning',
      };
    }
    // F3 health alerts and the safety brake (migration 091).
    case 'health_alert':
      return describeHealthAlertNotification(payload);
    // F4 fair billing and support (migration 092).
    case 'billing_auto_renewal': {
      const days = Number(payload.days) || 1;
      return {
        title: `Shopify charges your plan ${days <= 1 ? 'tomorrow' : `in ${days} days`}`,
        body: 'It renews by itself through Shopify. Cancel from Billing in one click if you do not want it.',
        href: '/settings/billing',
        tone: 'warning',
      };
    }
    case 'billing_price_change': {
      const until = str(payload.applies_at);
      return {
        title: 'Plan price change, with notice',
        body: `Your current price stays until ${until ? new Date(until).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : 'your lock ends'}. Nothing changes before then.`,
        href: '/settings/billing',
        tone: 'info',
      };
    }
    case 'billing_refund_update': {
      const status = str(payload.status);
      return {
        title:
          status === 'rejected'
            ? 'Wallet refund not approved'
            : status === 'refunded'
              ? 'Wallet refund sent'
              : 'Wallet refund approved',
        body:
          status === 'rejected'
            ? (str(payload.note) ?? 'See Billing for details.')
            : 'Details and the credit note are in Billing.',
        href: '/settings/billing#wallet-title',
        tone: status === 'rejected' ? 'warning' : 'info',
      };
    }
    case 'support_reply': {
      const ticket = id(payload.ticket_id);
      return {
        title: `Nudgely support replied${str(payload.subject) ? `: ${str(payload.subject)}` : ''}`,
        body: 'Open the ticket to read and reply.',
        href: ticket ? `/help/tickets/${ticket}` : '/help',
        tone: 'info',
      };
    }
    case 'support_view_started': {
      const minutes = Number(payload.minutes) || 30;
      const write = payload.mode === 'write';
      return {
        title: `Nudgely support (${str(payload.staff) ?? 'staff'}) is viewing your workspace`,
        body: `${str(payload.reason) ?? 'Support request'}${typeof payload.ticket === 'number' ? ` (ticket #${payload.ticket})` : ''}. ${write ? 'They may make changes' : 'View only'}, for up to ${minutes} minutes. You can end it in Settings.`,
        href: '/settings/team/access-review#support-access-title',
        tone: write ? 'warning' : 'info',
      };
    }
    default:
      return {
        title: type.replace(/[_.]/g, ' ').replace(/^./, (c) => c.toUpperCase()),
        body: null,
        href: null,
        tone: 'info',
      };
  }
}
