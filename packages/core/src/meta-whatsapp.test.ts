import { describe, expect, it } from 'vitest';
import {
  metaErrorKind,
  metaPhoneToE164,
  metaTemplateStatus,
  parseMetaSlice,
  routeMetaWebhook,
} from './meta-whatsapp';

const body = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '919800000001', phone_number_id: '106540352242922' },
            contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }],
            messages: [
              {
                id: 'wamid.in1',
                from: '919876543210',
                timestamp: '1766300000',
                type: 'text',
                text: { body: 'Hi' },
              },
              {
                id: 'wamid.in2',
                from: '919876543210',
                timestamp: '1766300001',
                type: 'interactive',
                context: { id: 'wamid.out1' },
                interactive: {
                  type: 'button_reply',
                  button_reply: { id: 'confirm', title: 'Yes, confirm' },
                },
              },
            ],
            statuses: [
              {
                id: 'wamid.out1',
                status: 'delivered',
                timestamp: '1766300002',
                recipient_id: '919876543210',
                pricing: { billable: true, category: 'utility' },
              },
              {
                id: 'wamid.out2',
                status: 'failed',
                timestamp: '1766300003',
                recipient_id: '919876543210',
                errors: [{ code: 131026, title: 'Message undeliverable' }],
              },
            ],
          },
        },
        {
          field: 'message_template_status_update',
          value: {
            event: 'APPROVED',
            message_template_id: 594425479261596,
            message_template_name: 'cod_confirm',
            message_template_language: 'en',
            reason: 'NONE',
          },
        },
      ],
    },
  ],
};

describe('Meta webhook routing and parsing', () => {
  it('splits a batch into one slice per message, status and update', () => {
    const r = routeMetaWebhook(body);
    expect(r.map((s) => [s.externalAccountId, s.topic, s.dedupeKey])).toEqual([
      ['106540352242922', 'messages', 'msg:wamid.in1'],
      ['106540352242922', 'messages', 'msg:wamid.in2'],
      ['106540352242922', 'statuses', 'status:wamid.out1:delivered'],
      ['106540352242922', 'statuses', 'status:wamid.out2:failed'],
      [
        '102290129340398',
        'message_template_status_update',
        expect.stringContaining('594425479261596:APPROVED'),
      ],
    ]);
    expect(routeMetaWebhook({ object: 'page', entry: [] })).toEqual([]);
    expect(routeMetaWebhook(null)).toEqual([]);
  });

  it('normalises each slice', () => {
    const [m1, m2, s1, s2, t] = routeMetaWebhook(body).map((s) => parseMetaSlice(s.slice)[0]);
    expect(m1).toMatchObject({
      kind: 'inbound_message',
      from: '+919876543210',
      type: 'text',
      text: 'Hi',
    });
    expect(m2).toMatchObject({
      kind: 'inbound_message',
      type: 'interactive',
      text: 'Yes, confirm',
      buttonPayload: 'confirm',
      contextProviderMessageId: 'wamid.out1',
    });
    expect(s1).toMatchObject({
      kind: 'message_status',
      status: 'delivered',
      pricing: { category: 'utility', billable: true },
    });
    expect(s1 && 'occurredAt' in s1 ? s1.occurredAt.toISOString() : '').toBe(
      new Date(1766300002000).toISOString(),
    );
    expect(s2).toMatchObject({ kind: 'message_status', status: 'failed', errorCode: '131026' });
    expect(t).toEqual({
      kind: 'template_status',
      externalTemplateId: '594425479261596',
      status: 'APPROVED',
    });
    expect(parseMetaSlice({ type: 'status', status: { id: 'x', status: 'deleted' } })).toEqual([]);
    expect(
      parseMetaSlice({
        type: 'phone_number_quality_update',
        value: { event: 'FLAGGED', current_limit: 'TIER_250' },
      }),
    ).toEqual([
      { kind: 'account_update', field: 'messaging_limit', value: 'TIER_250' },
      { kind: 'account_update', field: 'quality_rating', value: 'RED' },
    ]);
  });

  it('maps phone ids, statuses and errors', () => {
    expect(metaPhoneToE164('919876543210')).toBe('+919876543210');
    expect(metaPhoneToE164('12')).toBeNull();
    expect(metaTemplateStatus('PENDING')).toBe('submitted');
    expect(metaTemplateStatus('PAUSED')).toBe('paused');
    expect(metaErrorKind(131047, 400)).toEqual({
      kind: 'outside_service_window',
      retryable: false,
    });
    expect(metaErrorKind(130429, 400)).toEqual({ kind: 'rate_limited', retryable: true });
    expect(metaErrorKind(190, 401)).toEqual({ kind: 'auth_expired', retryable: false });
    expect(metaErrorKind(undefined, 503)).toEqual({
      kind: 'provider_unavailable',
      retryable: true,
    });
  });
});
