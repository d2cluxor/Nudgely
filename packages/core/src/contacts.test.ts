import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  CONSENT_ACTIONS,
  CONSENT_PURPOSES,
  consentAllows,
  normalizeEmail,
  normalizePhone,
} from './index';

describe('normalizePhone', () => {
  it.each([
    ['98765 43210', '+919876543210'],
    ['+91 98765-43210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['0091 98765 43210', '+919876543210'],
    ['+1 415 555 2671', '+14155552671'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('%s → %s', (raw, e164) => {
    expect(normalizePhone(raw)).toMatchObject({ ok: true, e164 });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['12345', 'invalid'],
    ['not a phone', 'invalid'],
    ['+91 01234 56789', 'invalid'],
  ])('%j is rejected (%s)', (raw, reason) =>
    expect(normalizePhone(raw)).toEqual({ ok: false, reason }),
  );
});

describe('normalizeEmail', () => {
  it('lowercases and trims; rejects junk', () => {
    expect(normalizeEmail('  Asha.Rao@Example.COM ')).toBe('asha.rao@example.com');
    expect(normalizeEmail('asha@example')).toBeNull();
    expect(normalizeEmail('two words@example.com')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });
});

describe('consentAllows (doc 07 §8.3)', () => {
  it('withdrawn always wins, unknown is not enough for marketing', () => {
    expect(consentAllows('marketing', 'granted')).toBe(true);
    expect(consentAllows('marketing', 'unknown')).toBe(false);
    expect(consentAllows('marketing', 'withdrawn')).toBe(false);
    expect(consentAllows('marketing', 'unknown', { orderDerivedTransactional: true })).toBe(false);
  });
  it('transactional may rely on a recent order only when enabled and not withdrawn', () => {
    expect(consentAllows('transactional', 'unknown')).toBe(false);
    expect(consentAllows('transactional', 'unknown', { orderDerivedTransactional: true })).toBe(
      true,
    );
    expect(consentAllows('transactional', 'withdrawn', { orderDerivedTransactional: true })).toBe(
      false,
    );
  });
});

describe('consent enums match db/migrations/003', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/migrations/003_audience_and_consent.sql', import.meta.url)),
    'utf8',
  );
  const sqlEnum = (t: string) =>
    [
      ...(new RegExp(`create type ${t} as enum \\(([^)]*)\\)`).exec(sql)?.[1] ?? '').matchAll(
        /'([^']+)'/g,
      ),
    ].map((m) => m[1]);
  it.each([
    ['channel_type', CHANNELS],
    ['consent_purpose', CONSENT_PURPOSES],
    ['consent_action', CONSENT_ACTIONS],
  ] as const)('%s', (t, values) => expect([...values]).toEqual(sqlEnum(t)));
});
