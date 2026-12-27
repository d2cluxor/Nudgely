import { describe, expect, it } from 'vitest';
import * as core from '@nudgely/core/mobile';
import {
  formatCodeInput,
  formatPairCode,
  isUnfamiliarServer,
  normalizePairCode,
  normalizeServerUrl,
  parsePairInput,
  parsePairLink,
  serverLabel,
} from './pair';

describe('copies stay in step with @nudgely/core/mobile', () => {
  const codes = ['ab12-cd34', 'AB12CD34', 'oiL0-0000', 'abc', 'UUUU-UUUU', ' 1234 5678 '];
  const servers = [
    'app.nudgely.in',
    'https://app.nudgely.in/',
    'http://192.168.1.5:3000',
    'http://example.com',
    'https://u:p@x.in',
    '',
  ];
  const links = [
    core.pairLink('https://app.nudgely.in', 'AB12CD34'),
    'nudgely://pair?server=http%3A%2F%2Fevil.com&code=AB12CD34',
    'https://app.nudgely.in',
    'junk',
  ];
  it('matches', () => {
    for (const c of codes) expect(normalizePairCode(c)).toBe(core.normalizePairCode(c));
    for (const s of servers) expect(normalizeServerUrl(s)).toBe(core.normalizeServerUrl(s));
    for (const l of links) expect(parsePairLink(l)).toEqual(core.parsePairLink(l));
    expect(formatPairCode('AB12CD34')).toBe(core.formatPairCode('AB12CD34'));
  });
});

describe('formatCodeInput', () => {
  it('formats as XXXX-XXXX while typing', () => {
    expect(formatCodeInput('ab1')).toBe('AB1');
    expect(formatCodeInput('ab12')).toBe('AB12');
    expect(formatCodeInput('ab12c')).toBe('AB12-C');
    expect(formatCodeInput('ab12-cd34')).toBe('AB12-CD34');
    expect(formatCodeInput('ab12cd34ef')).toBe('AB12-CD34');
  });
  it('fixes misreads and drops other characters', () => {
    expect(formatCodeInput('o i l u!')).toBe('011');
  });
});

describe('parsePairInput', () => {
  it('accepts a server and code', () => {
    expect(parsePairInput('app.nudgely.in', 'ab12-cd34')).toEqual({
      ok: true,
      server: 'https://app.nudgely.in',
      code: 'AB12CD34',
    });
  });
  it('accepts a pasted link in either box', () => {
    const link = core.pairLink('https://app.nudgely.in', 'AB12CD34');
    expect(parsePairInput('', link)).toMatchObject({ ok: true, code: 'AB12CD34' });
    expect(parsePairInput(link, '')).toMatchObject({ ok: true, server: 'https://app.nudgely.in' });
  });
  it('explains what is wrong', () => {
    expect(parsePairInput('', 'AB12CD34')).toMatchObject({ ok: false, field: 'server' });
    expect(parsePairInput('http://example.com', 'AB12CD34')).toMatchObject({
      ok: false,
      field: 'server',
    });
    expect(parsePairInput('app.nudgely.in', '')).toMatchObject({ ok: false, field: 'code' });
    expect(parsePairInput('app.nudgely.in', 'AB12')).toMatchObject({ ok: false, field: 'code' });
  });
  it('labels a server without the scheme', () => {
    expect(serverLabel('https://app.nudgely.in')).toBe('app.nudgely.in');
  });
});

describe('isUnfamiliarServer', () => {
  it('warns only when a known server differs', () => {
    expect(isUnfamiliarServer('https://app.nudgely.in', [])).toBe(false);
    expect(isUnfamiliarServer('https://app.nudgely.in', [null, undefined])).toBe(false);
    expect(isUnfamiliarServer('https://app.nudgely.in', ['app.nudgely.in/'])).toBe(false);
    expect(isUnfamiliarServer('https://evil.example', ['https://app.nudgely.in'])).toBe(true);
    expect(
      isUnfamiliarServer('https://app.nudgely.in', [
        'https://app.nudgely.in',
        'http://localhost:3000',
      ]),
    ).toBe(true);
  });
});
