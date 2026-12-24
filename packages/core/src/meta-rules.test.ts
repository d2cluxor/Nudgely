import { describe, expect, it } from 'vitest';
import { billingCurrencyState, daysUntilInrDeadline, serviceUsage } from './meta-rules';
import { cleanBsuid, parseMetaSlice } from './meta-whatsapp';

describe('meta 2026 rules', () => {
  it('reads the billing currency', () => {
    expect(billingCurrencyState('INR')).toBe('ok');
    expect(billingCurrencyState('inr')).toBe('ok');
    expect(billingCurrencyState('USD')).toBe('not_inr');
    expect(billingCurrencyState(null)).toBe('unknown');
  });

  it('counts days to the INR deadline', () => {
    expect(daysUntilInrDeadline(new Date('2026-12-24T00:00:00Z'))).toBe(8);
    expect(daysUntilInrDeadline(new Date('2027-02-01T00:00:00Z'))).toBe(0);
  });

  it('splits service replies into free and charged', () => {
    expect(serviceUsage(0)).toEqual({ sent: 0, free: 0, charged: 0, percent: 0 });
    expect(serviceUsage(250)).toMatchObject({ free: 250, charged: 0, percent: 25 });
    expect(serviceUsage(1300)).toMatchObject({ free: 1000, charged: 300, percent: 100 });
  });

  it('keeps pricing type from status webhooks', () => {
    const [ev] = parseMetaSlice({
      type: 'status',
      status: {
        id: 'wamid.x',
        status: 'sent',
        timestamp: '1767000000',
        pricing: { billable: true, category: 'service', type: 'regular' },
      },
    });
    expect(ev).toMatchObject({
      kind: 'message_status',
      pricing: { category: 'service', billable: true, type: 'regular' },
    });
  });

  it('accepts an inbound message with only a BSUID', () => {
    const [ev] = parseMetaSlice({
      type: 'message',
      message: {
        id: 'wamid.in',
        from_user_id: 'IN.abc123XYZ',
        timestamp: '1767000000',
        type: 'text',
        text: { body: 'hi' },
      },
      contacts: [],
    });
    expect(ev).toMatchObject({
      kind: 'inbound_message',
      from: null,
      bsuid: 'IN.abc123XYZ',
      text: 'hi',
    });
  });

  it('keeps the phone and learns the BSUID when both arrive', () => {
    const [ev] = parseMetaSlice({
      type: 'message',
      message: {
        id: 'wamid.in2',
        from: '919876543210',
        timestamp: '1767000000',
        type: 'text',
        text: { body: 'hi' },
      },
      contacts: [{ wa_id: '919876543210', user_id: 'IN.zz99' }],
    });
    expect(ev).toMatchObject({ from: '+919876543210', bsuid: 'IN.zz99' });
  });

  it('drops a message with neither phone nor BSUID', () => {
    expect(
      parseMetaSlice({
        type: 'message',
        message: { id: 'w', type: 'text', text: { body: 'x' } },
        contacts: [],
      }),
    ).toEqual([]);
    expect(cleanBsuid('has space')).toBeUndefined();
  });
});
