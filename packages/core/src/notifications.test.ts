import { describe, expect, it } from 'vitest';
import { describeNotification } from './notifications';

const ID = '01a287ed-28e6-7504-8548-184545d26112';

describe('describeNotification', () => {
  it('reads erasure requests by where they came from', () => {
    expect(describeNotification('erasure_requested', { origin: 'contact_request' })).toEqual({
      title: 'Erasure request',
      body: 'A customer asked for their data to be deleted.',
      href: '/settings/compliance#erasure-title',
      tone: 'warning',
    });
    expect(
      describeNotification('erasure_requested', { origin: 'shopify_customers_redact' }).tone,
    ).toBe('info');
    expect(describeNotification('erasure_requested', {}).body).toMatch(/was recorded/);
  });

  it('links Shopify data requests to the contact only when one matched', () => {
    expect(describeNotification('shopify_data_request', { contact_id: ID }).href).toBe(
      `/audience/${ID}#access-title`,
    );
    const none = describeNotification('shopify_data_request', { contact_id: null });
    expect(none.href).toBeNull();
    expect(none.body).toMatch(/no matching contact/);
    // A payload value that is not an id never becomes part of a link.
    expect(
      describeNotification('shopify_data_request', { contact_id: '../../settings' }).href,
    ).toBeNull();
  });

  it('explains webhook trouble and links the endpoint', () => {
    const p = describeNotification('webhook_paused', {
      endpoint_id: ID,
      url: 'https://hooks.test/x',
      failures: 20,
    });
    expect(p).toMatchObject({
      title: 'Webhook paused',
      href: `/settings/webhooks/${ID}`,
      tone: 'danger',
    });
    expect(p.body).toBe(
      'Deliveries to https://hooks.test/x were paused after 20 failures in a row.',
    );
    expect(describeNotification('webhook_disabled', { url: 'https://hooks.test/x' }).body).toMatch(
      /410 Gone/,
    );
    expect(
      describeNotification('webhook_dead_letter', {
        event_type: 'order.created',
        endpoint_id: 'bad',
      }),
    ).toMatchObject({
      title: 'Webhook event not delivered',
      href: '/settings/webhooks',
    });
  });

  it('still shows types it does not know', () => {
    expect(describeNotification('template_rejected', {})).toEqual({
      title: 'Template rejected',
      body: null,
      href: null,
      tone: 'info',
    });
  });

  it('asks for a decision on an order paid online after a cancel request', () => {
    expect(describeNotification('cod_paid_then_cancel', { order_number: '#1042' })).toEqual({
      title: 'Paid online, then asked to cancel',
      body: 'Order #1042 was paid online and the customer also asked to cancel. Check with them: keep the order, or cancel it and refund through your payment gateway.',
      href: '/cod?view=action',
      tone: 'warning',
    });
  });

  it('tells owners and admins that Nudgely support started viewing', () => {
    const v = describeNotification('support_view_started', {
      staff: 'Priya',
      reason: 'COD confirmations stopped',
      mode: 'read',
      minutes: 30,
      ticket: 1042,
    });
    expect(v.title).toBe('Nudgely support (Priya) is viewing your workspace');
    expect(v.body).toBe(
      'COD confirmations stopped (ticket #1042). View only, for up to 30 minutes. You can end it in Settings.',
    );
    expect(v.href).toBe('/settings/team/access-review#support-access-title');
    expect(describeNotification('support_view_started', { mode: 'write' }).tone).toBe('warning');
  });
});
