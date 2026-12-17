import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_EVENT_TYPES,
  checkEndpointUrl,
  classifyResponse,
  isPublicIp,
  nextRetryDelayMs,
  parseRetryAfter,
  webhookEnvelope,
} from './webhooks';

describe('webhook retry schedule', () => {
  it('follows the 12-attempt schedule with ±20% jitter', () => {
    expect(nextRetryDelayMs(1, 0.5)).toBe(30_000);
    expect(nextRetryDelayMs(1, 0)).toBe(24_000);
    expect(nextRetryDelayMs(1, 0.999999)).toBe(36_000);
    expect(nextRetryDelayMs(2, 0.5)).toBe(120_000);
    expect(nextRetryDelayMs(11, 0.5)).toBe(8 * 3_600_000);
    expect(nextRetryDelayMs(12, 0.5)).toBeNull();
  });

  it('honours Retry-After up to an hour, never sooner than the schedule', () => {
    expect(nextRetryDelayMs(1, 0.5, 120_000)).toBe(120_000);
    expect(nextRetryDelayMs(1, 0.5, 5_000)).toBe(30_000);
    expect(nextRetryDelayMs(1, 0.5, 10 * 3_600_000)).toBe(3_600_000);
    expect(parseRetryAfter('90')).toBe(90_000);
    expect(
      parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')),
    ).toBe(30_000);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('classifies responses', () => {
    expect(classifyResponse(200)).toBe('succeeded');
    expect(classifyResponse(204)).toBe('succeeded');
    expect(classifyResponse(301)).toBe('retry');
    expect(classifyResponse(410)).toBe('gone');
    expect(classifyResponse(500)).toBe('retry');
    expect(classifyResponse(null)).toBe('retry');
  });
});

describe('webhook endpoint addresses', () => {
  it('accepts public https addresses only', () => {
    expect(checkEndpointUrl('https://hooks.example.com/x').ok).toBe(true);
    expect(checkEndpointUrl('https://hooks.example.com:8443/x').ok).toBe(true);
    for (const bad of [
      'http://hooks.example.com/x',
      'not a url',
      'https://user:pw@hooks.example.com/x',
      'https://hooks.example.com:8080/x',
      'https://localhost/x',
      'https://api.internal/x',
      'https://127.0.0.1/x',
      'https://10.1.2.3/x',
      'https://169.254.169.254/latest',
      'https://[::1]/x',
      'https://[fd00::1]/x',
    ])
      expect(checkEndpointUrl(bad).ok, bad).toBe(false);
  });

  it('allows private addresses in local development when asked', () => {
    expect(checkEndpointUrl('https://localhost:9443/x', { allowPrivate: true }).ok).toBe(true);
    expect(checkEndpointUrl('http://localhost:9443/x', { allowPrivate: true }).ok).toBe(false);
  });

  it('knows private ranges', () => {
    for (const ip of [
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '127.0.0.1',
      '100.64.0.1',
      '169.254.1.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:10.0.0.1',
      '64:ff9b::a00:1',
    ])
      expect(isPublicIp(ip), ip).toBe(false);
    for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111'])
      expect(isPublicIp(ip), ip).toBe(true);
  });
});

describe('webhook envelope', () => {
  it('has a stable id, version and the object', () => {
    const e = webhookEnvelope({
      eventId: 'e1',
      type: 'consent.granted',
      createdAt: new Date('2026-12-01T10:00:00Z'),
      workspaceId: 'w1',
      object: { object: 'consent' },
      livemode: true,
    });
    expect(e).toEqual({
      id: 'e1',
      type: 'consent.granted',
      api_version: '2027-01-01',
      created_at: '2026-12-01T10:00:00.000Z',
      workspace_id: 'w1',
      livemode: true,
      data: { object: { object: 'consent' } },
    });
    expect(new Set(WEBHOOK_EVENT_TYPES.map((t) => t.type)).size).toBe(WEBHOOK_EVENT_TYPES.length);
  });
});
