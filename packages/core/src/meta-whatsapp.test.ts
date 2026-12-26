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

const callsHook = (value: Record<string, unknown>, field = 'calls') => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field,
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '919800000001', phone_number_id: '106540352242922' },
            ...value,
          },
        },
      ],
    },
  ],
});
const parseAll = (payload: unknown) =>
  routeMetaWebhook(payload).flatMap((s) => parseMetaSlice(s.slice));

describe('Meta calling webhooks', () => {
  it('routes and parses an inbound call offer', () => {
    const hook = callsHook({
      contacts: [{ profile: { name: 'Asha\u0007' }, wa_id: '919876543210' }],
      calls: [
        {
          id: 'wacid.ABC',
          to: '919800000001',
          from: '919876543210',
          event: 'connect',
          timestamp: '1766300000',
          direction: 'USER_INITIATED',
          cta_payload: 'order-1042',
          session: { sdp_type: 'offer', sdp: 'v=0\r\n' },
        },
      ],
    });
    expect(routeMetaWebhook(hook).map((s) => [s.externalAccountId, s.topic, s.dedupeKey])).toEqual([
      ['106540352242922', 'calls', 'call:wacid.ABC:connect:offer'],
    ]);
    expect(parseAll(hook)).toEqual([
      {
        kind: 'call_event',
        phoneNumberId: '106540352242922',
        callId: 'wacid.ABC',
        event: 'connect',
        direction: 'inbound',
        from: '+919876543210',
        to: '+919800000001',
        contactName: 'Asha',
        sdpType: 'offer',
        sdp: 'v=0\r\n',
        status: null,
        startedAt: null,
        endedAt: null,
        durationSeconds: null,
        errorCode: null,
        errorMessage: null,
        ctaPayload: 'order-1042',
        bizOpaque: null,
        at: new Date(1766300000000),
      },
    ]);
  });

  it('parses terminate events whatever the status casing', () => {
    const answered = parseAll(
      callsHook({
        calls: [
          {
            id: 'wacid.ABC',
            from: '919876543210',
            to: '919800000001',
            event: 'terminate',
            direction: 'USER_INITIATED',
            biz_opaque_callback_data: 'agent-7',
            timestamp: '1766300130',
            status: 'Completed',
            start_time: '1766300010',
            end_time: '1766300130',
            duration: 120,
          },
        ],
      }),
    );
    expect(answered[0]).toMatchObject({
      kind: 'call_event',
      event: 'terminate',
      status: 'completed',
      durationSeconds: 120,
      startedAt: new Date(1766300010000),
      endedAt: new Date(1766300130000),
      bizOpaque: 'agent-7',
      sdp: null,
    });
    const missed = parseAll(
      callsHook({
        calls: [
          {
            id: 'wacid.DEF',
            from: '919876543210',
            event: 'terminate',
            timestamp: '1766300060',
            status: ['FAILED'],
          },
        ],
        errors: [{ code: 138021, message: 'Media receive timeout', error_data: {} }],
      }),
    );
    expect(missed[0]).toMatchObject({
      callId: 'wacid.DEF',
      status: 'failed',
      to: '',
      startedAt: null,
      durationSeconds: null,
      errorCode: 138021,
      errorMessage: 'Media receive timeout',
    });
    // Unknown events and broken shapes are ignored.
    expect(
      parseAll(callsHook({ calls: [{ id: 'wacid.X', event: 'call_recording_available' }] })),
    ).toEqual([]);
    expect(parseAll(callsHook({ calls: [{ event: 'connect' }, null, 'x'] }))).toEqual([]);
    expect(routeMetaWebhook(callsHook({ calls: 'nope' }))).toEqual([]);
  });

  it('parses the answer and statuses of a call we placed', () => {
    const hook = callsHook({
      calls: [
        {
          id: 'wacid.OUT',
          from: '919800000001',
          to: '919876543210',
          event: 'connect',
          timestamp: '1749196895',
          direction: 'BUSINESS_INITIATED',
          biz_opaque_callback_data: 'call-1',
          session: { sdp_type: 'answer', sdp: 'v=0\r\nanswer\r\n' },
        },
      ],
      statuses: [
        {
          id: 'wacid.OUT',
          type: 'call',
          status: 'RINGING',
          timestamp: '1749197000',
          recipient_id: '919876543210',
          biz_opaque_callback_data: 'call-1',
        },
        { id: 'wacid.OUT', type: 'call', status: 'ACCEPTED', timestamp: '1749197005' },
        { id: 'wacid.OUT', type: 'call', status: 'WEIRD', timestamp: '1749197006' },
      ],
    });
    expect(routeMetaWebhook(hook).map((s) => s.dedupeKey)).toEqual([
      'call:wacid.OUT:connect:answer',
      'callstatus:wacid.OUT:ringing',
      'callstatus:wacid.OUT:accepted',
      'callstatus:wacid.OUT:weird',
    ]);
    const [connect, ringing, accepted, ...rest] = parseAll(hook);
    expect(rest).toEqual([]);
    expect(connect).toMatchObject({
      direction: 'outbound',
      sdpType: 'answer',
      sdp: 'v=0\r\nanswer\r\n',
      to: '+919876543210',
      bizOpaque: 'call-1',
    });
    expect(ringing).toEqual({
      kind: 'call_status',
      phoneNumberId: '106540352242922',
      callId: 'wacid.OUT',
      status: 'ringing',
      recipient: '+919876543210',
      bizOpaque: 'call-1',
      at: new Date(1749197000000),
    });
    expect(accepted).toMatchObject({ status: 'accepted', recipient: null, bizOpaque: null });
  });

  it('turns a call permission reply into its own event, not a message', () => {
    const reply = (r: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      callsHook(
        {
          contacts: [{ profile: { name: 'Asha' }, wa_id: '919876543210' }],
          messages: [
            {
              from: '919876543210',
              id: 'wamid.cpr1',
              timestamp: '1767168000',
              type: 'interactive',
              interactive: { type: 'call_permission_reply', call_permission_reply: r },
              ...extra,
            },
          ],
        },
        'messages',
      );
    expect(
      parseAll(
        reply({
          response: 'accept',
          is_permanent: false,
          expiration_timestamp: '1768550400',
          response_source: 'user_action',
        }),
      ),
    ).toEqual([
      {
        kind: 'call_permission_reply',
        phoneNumberId: '106540352242922',
        from: '+919876543210',
        messageId: 'wamid.cpr1',
        contactName: 'Asha',
        response: 'accept',
        permanent: false,
        expiresAt: new Date(1768550400000),
        source: 'user_action',
        at: new Date(1767168000000),
      },
    ]);
    expect(parseAll(reply({ response: 'ACCEPT', is_permanent: true }))[0]).toMatchObject({
      response: 'accept',
      permanent: true,
      expiresAt: null,
    });
    expect(parseAll(reply({ response: 'reject', response_source: 'automatic' }))[0]).toMatchObject({
      response: 'reject',
      source: 'automatic',
      permanent: false,
    });
    expect(parseAll(reply({ response: 'maybe' }))).toEqual([]);
  });

  it('keeps calling errors from looking like an expired token', () => {
    expect(metaErrorKind(138006, 401)).toEqual({ kind: 'not_opted_in', retryable: false });
    expect(metaErrorKind(138000, 401)).toEqual({ kind: 'bad_request', retryable: false });
    expect(metaErrorKind(138009, 400)).toEqual({ kind: 'rate_limited', retryable: false });
  });
});
