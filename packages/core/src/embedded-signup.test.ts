import { describe, expect, it } from 'vitest';
import {
  parseCoexSlice,
  parseMetaSlice,
  parseSignupMessage,
  routeMetaWebhook,
  signupExtras,
  signupStepLabel,
} from './index';

const FB = 'https://www.facebook.com';
const msg = (event: string, data: Record<string, unknown>) =>
  JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event, data });

describe('Embedded Signup popup', () => {
  it('builds the FB.login extras for v5 and v4, with and without coexistence', () => {
    expect(signupExtras('v5', { coexistence: true })).toEqual({ version: 'v5' });
    expect(signupExtras('v5', { coexistence: false })).toEqual({
      version: 'v5',
      features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
    });
    expect(signupExtras('v4', { coexistence: true })).toEqual({
      setup: {},
      featureType: 'whatsapp_business_app_onboarding',
      sessionInfoVersion: '3',
    });
    expect(signupExtras('v4', { coexistence: false })).toEqual({ setup: {} });
  });

  it('reads finish, coexistence finish, cancel and error messages only from facebook.com', () => {
    expect(
      parseSignupMessage(
        FB,
        msg('FINISH', {
          waba_id: '102290129340398',
          phone_number_id: '106540352242922',
          business_id: '2729063490586005',
        }),
      ),
    ).toEqual({
      kind: 'finish',
      coexistence: false,
      wabaId: '102290129340398',
      phoneNumberId: '106540352242922',
      businessId: '2729063490586005',
    });
    expect(
      parseSignupMessage('https://business.facebook.com', {
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        data: { waba_id: '102290129340398' },
      }),
    ).toMatchObject({
      kind: 'finish',
      coexistence: true,
      phoneNumberId: null,
    });
    // v5 names the account in messaging_account_ids instead of waba_id.
    expect(
      parseSignupMessage(
        FB,
        msg('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', {
          phone_number_id: '106540352242922',
          is_on_biz_app: true,
          messaging_account_ids: ['102290129340398'],
          primary_waac_ids: [],
          business_id: '2729063490586005',
        }),
      ),
    ).toEqual({
      kind: 'finish',
      coexistence: true,
      wabaId: '102290129340398',
      phoneNumberId: '106540352242922',
      businessId: '2729063490586005',
    });
    expect(
      parseSignupMessage(FB, msg('FINISH', { waba_ids: ['bad', '102290129340398'] })),
    ).toMatchObject({ kind: 'finish', wabaId: '102290129340398' });
    expect(parseSignupMessage(FB, msg('CANCEL', { current_step: 'PHONE_NUMBER_SETUP' }))).toEqual({
      kind: 'cancel',
      step: 'PHONE_NUMBER_SETUP',
    });
    expect(
      parseSignupMessage(
        FB,
        msg('ERROR', {
          error_message: 'Phone already in use',
          error_code: '524126',
          session_id: 'abc',
        }),
      ),
    ).toEqual({
      kind: 'error',
      message: 'Phone already in use',
      code: '524126',
      sessionId: 'abc',
    });
    // Look-alike origins, plain http, other message types and bad ids are ignored.
    expect(
      parseSignupMessage(
        'https://facebook.com.evil.example',
        msg('FINISH', { waba_id: '102290129340398' }),
      ),
    ).toEqual({ kind: 'ignore' });
    expect(
      parseSignupMessage('https://notfacebook.com', msg('FINISH', { waba_id: '102290129340398' })),
    ).toEqual({ kind: 'ignore' });
    expect(
      parseSignupMessage('http://www.facebook.com', msg('FINISH', { waba_id: '102290129340398' })),
    ).toEqual({ kind: 'ignore' });
    expect(parseSignupMessage(FB, '{"type":"other"}')).toEqual({ kind: 'ignore' });
    expect(parseSignupMessage(FB, 'not json')).toEqual({ kind: 'ignore' });
    expect(parseSignupMessage(FB, msg('FINISH', { waba_id: 'abc' }))).toMatchObject({
      kind: 'error',
    });
    expect(signupStepLabel('PHONE_NUMBER_SETUP')).toBe('adding the phone number');
  });
});

describe('coexistence webhooks', () => {
  const phoneId = '106540352242922';
  const hook = (field: string, value: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '102290129340398',
        changes: [
          {
            field,
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneId },
              ...value,
            },
          },
        ],
      },
    ],
  });

  it('routes and parses messages typed in the app', () => {
    const slices = routeMetaWebhook(
      hook('smb_message_echoes', {
        message_echoes: [
          {
            from: '919800000001',
            to: '919876543210',
            id: 'wamid.ECHO1',
            timestamp: '1766600000',
            type: 'text',
            text: { body: 'Your parcel ships today' },
          },
        ],
      }),
    );
    expect(slices).toHaveLength(1);
    expect(slices[0]).toMatchObject({
      externalAccountId: phoneId,
      topic: 'smb_message_echoes',
      dedupeKey: 'echo:wamid.ECHO1',
    });
    expect(parseCoexSlice(slices[0]!.slice)).toEqual([
      {
        kind: 'echo',
        providerMessageId: 'wamid.ECHO1',
        to: '+919876543210',
        occurredAt: new Date(1766600000 * 1000),
        type: 'text',
        text: 'Your parcel ships today',
      },
    ]);
  });

  it('routes and parses history chunks and a declined history', () => {
    const slices = routeMetaWebhook(
      hook('history', {
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 100 },
            threads: [
              {
                id: '919876543210',
                messages: [
                  {
                    from: '919876543210',
                    id: 'wamid.H1',
                    timestamp: '1766500000',
                    type: 'text',
                    text: { body: 'Is the masala chai back?' },
                    history_context: { status: 'READ' },
                  },
                  {
                    from: '919800000001',
                    id: 'wamid.H2',
                    timestamp: '1766500100',
                    type: 'text',
                    text: { body: 'Yes, restocked!' },
                    history_context: { status: 'DELIVERED' },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(slices[0]).toMatchObject({ topic: 'history', dedupeKey: `history:${phoneId}:0:1:` });
    const [h] = parseCoexSlice(slices[0]!.slice);
    expect(h).toMatchObject({ kind: 'history', progress: 100 });
    if (h?.kind !== 'history') throw new Error('expected history');
    expect(h.threads[0]!.messages.map((m) => [m.fromBusiness, m.status, m.text])).toEqual([
      [false, 'read', 'Is the masala chai back?'],
      [true, 'delivered', 'Yes, restocked!'],
    ]);
    const declined = routeMetaWebhook(
      hook('history', {
        history: [{ errors: [{ code: 2593109, title: 'History sharing declined' }] }],
      }),
    );
    expect(parseCoexSlice(declined[0]!.slice)).toEqual([{ kind: 'history_declined' }]);
  });

  it('routes and parses the app contacts', () => {
    const slices = routeMetaWebhook(
      hook('smb_app_state_sync', {
        state_sync: [
          {
            type: 'contact',
            contact: { full_name: 'Asha Rao', first_name: 'Asha', phone_number: '919876543211' },
            action: 'add',
            metadata: { timestamp: '1766600000' },
          },
          {
            type: 'contact',
            contact: { phone_number: '919876543212' },
            action: 'remove',
            metadata: { timestamp: '1766600001' },
          },
          { type: 'contact', contact: { phone_number: 'nope' }, action: 'add' },
        ],
      }),
    );
    expect(slices).toHaveLength(3);
    expect(parseCoexSlice(slices[0]!.slice)).toEqual([
      {
        kind: 'contact',
        action: 'add',
        phone: '+919876543211',
        fullName: 'Asha Rao',
        firstName: 'Asha',
      },
    ]);
    expect(parseCoexSlice(slices[1]!.slice)).toMatchObject([{ kind: 'contact', action: 'remove' }]);
    expect(parseCoexSlice(slices[2]!.slice)).toEqual([]);
  });
});

describe('Marketing Messages API helpers', () => {
  it('maps the sign-up states and the route from pricing', async () => {
    const { marketingMessagesStatus, routeFromPricing } = await import('./index');
    expect(
      ['ONBOARDED', 'ELIGIBLE', 'INELIGIBLE', 'weird', undefined].map(marketingMessagesStatus),
    ).toEqual(['onboarded', 'eligible', 'not_eligible', 'unknown', 'unknown']);
    expect(marketingMessagesStatus({ status: 'REQUEST_SENT', time: 'x' })).toBe('requested');
    expect(marketingMessagesStatus({ status: 'TERM_OF_SERVICE_SIGNED' })).toBe('onboarded');
    expect([
      routeFromPricing('marketing_lite'),
      routeFromPricing('marketing'),
      routeFromPricing('utility'),
    ]).toEqual(['mm_api', 'cloud_api', null]);
  });

  it('routes the terms-signed and re-categorised webhooks', () => {
    const terms = routeMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '2729063490586005',
          changes: [
            {
              field: 'account_update',
              value: {
                event: 'MM_LITE_TERMS_SIGNED',
                waba_info: { owner_business_id: '2729063490586005', waba_id: '102290129340398' },
              },
            },
          ],
        },
      ],
    });
    expect(terms[0]).toMatchObject({
      externalAccountId: '102290129340398',
      topic: 'account_update',
    });
    expect(parseMetaSlice(terms[0]!.slice)).toEqual([
      { kind: 'account_update', field: 'marketing_messages', value: 'onboarded' },
    ]);
    const cat = routeMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '102290129340398',
          changes: [
            {
              field: 'template_category_update',
              value: {
                message_template_id: 9876,
                message_template_name: 'order_update',
                previous_category: 'UTILITY',
                new_category: 'MARKETING',
              },
            },
          ],
        },
      ],
    });
    expect(parseMetaSlice(cat[0]!.slice)).toEqual([
      { kind: 'template_category', externalTemplateId: '9876', category: 'marketing' },
    ]);
  });
});
