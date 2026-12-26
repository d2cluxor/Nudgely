import { describe, expect, it } from 'vitest';
import {
  cleanSmsTemplate,
  dltText,
  fillSms,
  headerProblem,
  isIndianMobile,
  promoWindow,
  sampleSms,
  smsSegments,
  smsTokensIn,
} from './sms';

describe('DLT templates', () => {
  const body = 'Hi {{first_name}}, order {{order_name}} is on its way: {{tracking_url}} - ROSECO';
  it('makes the exact DLT text', () => {
    expect(dltText(body)).toBe('Hi {#var#}, order {#var#} is on its way: {#url#} - ROSECO');
    expect(smsTokensIn(body)).toEqual(['first_name', 'order_name', 'tracking_url']);
  });
  it('fills values and reports missing or long ones', () => {
    const r = fillSms(body, {
      first_name: 'Aanya',
      order_name: '#1042',
      tracking_url: 'https://t.example/x',
    });
    expect(r.text).toBe('Hi Aanya, order #1042 is on its way: https://t.example/x - ROSECO');
    expect(r.missing).toEqual([]);
    expect(fillSms(body, { first_name: 'A'.repeat(31), order_name: '#1' }).tooLong).toEqual([
      'first_name',
    ]);
    expect(fillSms(body, { first_name: 'A', order_name: '#1' }).missing).toEqual(['tracking_url']);
    expect(sampleSms('{{brand_name}} says hi', 'Rose')).toBe('Rose says hi');
  });
  it('validates templates', () => {
    expect(
      cleanSmsTemplate({
        name: 'Ship',
        purpose: 'transactional',
        body,
        dltTemplateId: '1107161234567890123',
      }).ok,
    ).toBe(true);
    const bad = cleanSmsTemplate({
      name: 'x',
      purpose: 'transactional',
      body: 'Hi {#var#}',
      dltTemplateId: '',
    });
    expect(bad.ok).toBe(false);
    const promo = cleanSmsTemplate({
      name: 'Sale',
      purpose: 'marketing',
      body: 'Sale today {{checkout_url}}',
      dltTemplateId: '',
    });
    expect(promo.ok ? '' : promo.error).toMatch(/stop/i);
    expect(
      cleanSmsTemplate({
        name: 'x',
        purpose: 'transactional',
        body: 'Hi {{nope}}',
        dltTemplateId: '',
      }).ok,
    ).toBe(false);
    expect(
      cleanSmsTemplate({ name: 'x', purpose: 'transactional', body: 'Hi', dltTemplateId: '12ab' })
        .ok,
    ).toBe(false);
  });
});

describe('segments', () => {
  it('counts GSM-7 and Unicode parts', () => {
    expect(smsSegments('a'.repeat(160))).toMatchObject({ encoding: 'gsm7', segments: 1 });
    expect(smsSegments('a'.repeat(161))).toMatchObject({ encoding: 'gsm7', segments: 2 });
    expect(smsSegments('[]'.repeat(40)).units).toBe(160);
    expect(smsSegments('₹1,499')).toMatchObject({ encoding: 'ucs2', segments: 1 });
    expect(smsSegments('नमस्ते '.repeat(12))).toMatchObject({ encoding: 'ucs2', segments: 2 });
  });
});

describe('rules', () => {
  it('checks headers and numbers', () => {
    expect(headerProblem('ROSECO', 'service')).toBeNull();
    expect(headerProblem('Rose', 'service')).not.toBeNull();
    expect(headerProblem('123456', 'promotional')).toBeNull();
    expect(isIndianMobile('+919876543210')).toBe(true);
    expect(isIndianMobile('+14155550100')).toBe(false);
    expect(isIndianMobile('+911234567890')).toBe(false);
  });
  it('keeps promotional SMS to 10 am–9 pm India time', () => {
    expect(promoWindow(new Date('2026-12-26T06:00:00Z')).open).toBe(true); // 11:30 IST
    const late = promoWindow(new Date('2026-12-26T16:00:00Z')); // 21:30 IST
    expect(late.open).toBe(false);
    expect(late.next.toISOString()).toBe('2026-12-27T04:30:00.000Z'); // 10:00 IST next day
    const early = promoWindow(new Date('2026-12-26T02:00:00Z')); // 07:30 IST
    expect(early.next.toISOString()).toBe('2026-12-26T04:30:00.000Z');
  });
});
