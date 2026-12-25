import { describe, expect, it } from 'vitest';
import { AD_ATTRIBUTION_DAYS, adConversionEvent, parseAdReferral, parseMetaSlice } from './index';

const referral = {
  source_url: 'https://fb.me/3cr4Wqqkv',
  source_id: '120211234567890123',
  source_type: 'ad',
  headline: 'Masala chai, 20% off',
  body: 'Order on WhatsApp in 2 taps',
  media_type: 'image',
  image_url: 'https://scontent.example/ad.jpg',
  ctwa_clid:
    'ARAkLkA8rmlFeiCktEJQ-QTwRiyYHAFDLMNDBH0CD3qpjd0HR4irJ6LEkR7JwFF4XvnO2E4Nx0-eM-GABDLOPaOdRMv-_zfUQ2a',
  welcome_message: { text: 'Hi there!' },
};

describe('Click-to-WhatsApp ads', () => {
  it('reads the ad on the first message of a chat', () => {
    const [m] = parseMetaSlice({
      type: 'message',
      message: {
        id: 'wamid.ad1',
        from: '919876543210',
        timestamp: '1766300000',
        type: 'text',
        text: { body: 'Hi, is this available?' },
        referral,
      },
    });
    expect(m).toMatchObject({
      kind: 'inbound_message',
      text: 'Hi, is this available?',
      referral: {
        adId: '120211234567890123',
        sourceType: 'ad',
        sourceUrl: 'https://fb.me/3cr4Wqqkv',
        headline: 'Masala chai, 20% off',
        mediaType: 'image',
        mediaUrl: 'https://scontent.example/ad.jpg',
        ctwaClid: referral.ctwa_clid,
      },
    });
  });

  it('keeps Status ads without a click id, and drops non-ad referrals and bad values', () => {
    expect(parseAdReferral({ ...referral, ctwa_clid: undefined })).not.toHaveProperty('ctwaClid');
    expect(parseAdReferral({ ...referral, source_type: 'post' })).toBeNull();
    expect(parseAdReferral({ source_type: 'ad' })).toBeNull();
    expect(
      parseAdReferral({
        ...referral,
        source_url: 'javascript:alert(1)',
        image_url: 'http://x/y.jpg',
      }),
    ).toEqual(
      expect.not.objectContaining({ sourceUrl: expect.anything(), mediaUrl: expect.anything() }),
    );
  });

  it('builds the Conversions API event Meta expects', () => {
    expect(AD_ATTRIBUTION_DAYS).toBe(7);
    expect(
      adConversionEvent({
        eventName: 'Purchase',
        eventTime: new Date(1766300000_000),
        wabaId: '5550001112224',
        ctwaClid: 'clid1',
        value: 1299.499,
        currency: 'inr',
      }),
    ).toEqual({
      event_name: 'Purchase',
      event_time: 1766300000,
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: { whatsapp_business_account_id: '5550001112224', ctwa_clid: 'clid1' },
      custom_data: { currency: 'INR', value: 1299.5 },
    });
    expect(
      adConversionEvent({
        eventName: 'LeadSubmitted',
        eventTime: new Date(0),
        wabaId: '1',
        ctwaClid: 'c',
      }),
    ).not.toHaveProperty('custom_data');
  });
});
