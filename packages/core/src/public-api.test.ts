import { describe, expect, it } from 'vitest';
import {
  ALL_SCOPES,
  API_ENDPOINTS,
  ApiError,
  SCOPE_GROUPS,
  decodeCursor,
  encodeCursor,
  generateApiKey,
  openApiDocument,
  page,
  pageLimit,
  parseBearerKey,
} from './index';

describe('public API helpers', () => {
  it('generates keys that parse back and rejects anything else', () => {
    const live = generateApiKey('live');
    expect(live.key).toMatch(/^pk_live_[a-z0-9]{8}\.[A-Za-z0-9]{43}$/);
    expect(live.key.startsWith(`${live.prefix}.`)).toBe(true);
    expect(generateApiKey('test').key.startsWith('pk_test_')).toBe(true);
    expect(generateApiKey('live').key).not.toBe(live.key);
    expect(parseBearerKey(`Bearer ${live.key}`)).toMatchObject({
      prefix: live.prefix,
      key: live.key,
      env: 'live',
    });
    expect(parseBearerKey(`bearer ${live.key}`)?.env).toBe('live');
    for (const bad of [
      null,
      '',
      live.key,
      `Basic ${live.key}`,
      `Bearer ${live.key}x`,
      'Bearer pk_live_short.abc',
      `Bearer pk_prod_${live.key.slice(8)}`,
    ])
      expect(parseBearerKey(bad)).toBeNull();
  });

  it('pages with an opaque cursor and caps the limit', () => {
    expect(pageLimit(null)).toBe(50);
    expect(pageLimit('5')).toBe(5);
    expect(() => pageLimit('5000')).toThrow(ApiError);
    expect(() => pageLimit('abc')).toThrow(ApiError);
    const at = new Date('2026-12-01T10:00:00.000Z');
    const c = encodeCursor(at, '6f1c1f0e-1111-4c4c-8888-000000000001');
    expect(decodeCursor(c)).toEqual({ at, id: '6f1c1f0e-1111-4c4c-8888-000000000001' });
    expect(decodeCursor(null)).toBeNull();
    expect(() => decodeCursor('not-a-cursor')).toThrow(ApiError);
    const rows = [1, 2, 3].map((n) => ({
      id: `6f1c1f0e-1111-4c4c-8888-00000000000${n}`,
      created_at: new Date(at.getTime() - n * 1000),
    }));
    const p = page(rows, 2, (r) => r.created_at);
    expect(p.data.map((r) => r.id.slice(-1))).toEqual(['1', '2']);
    expect(p.has_more).toBe(true);
    expect(decodeCursor(p.next_cursor)?.id).toBe(rows[1]!.id);
    expect(page(rows, 3, (r) => r.created_at)).toMatchObject({
      has_more: false,
      next_cursor: null,
    });
  });

  it('shapes errors with a request id', () => {
    const e = new ApiError('rate_limited', 'rate_limited', 'Slow down.');
    expect(e.status).toBe(429);
    expect(e.body('req_1')).toEqual({
      error: {
        type: 'rate_limited',
        code: 'rate_limited',
        message: 'Slow down.',
        request_id: 'req_1',
      },
    });
  });

  it('lists every scope exactly once in the picker groups', () => {
    const grouped = SCOPE_GROUPS.flatMap((g) => g.scopes);
    expect([...grouped].sort()).toEqual([...ALL_SCOPES].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it('describes every endpoint in a valid-looking OpenAPI document', () => {
    const doc = openApiDocument('https://app.example.in/');
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers[0]!.url).toBe('https://app.example.in/v1');
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p)) as Array<{
      operationId: string;
      'x-scope': string;
      parameters?: Array<{ name: string; required?: boolean }>;
    }>;
    expect(ops).toHaveLength(API_ENDPOINTS.length);
    expect(new Set(ops.map((o) => o.operationId)).size).toBe(ops.length);
    for (const o of ops) expect(ALL_SCOPES).toContain(o['x-scope']);
    const send = (
      doc.paths['/messages'] as Record<
        string,
        { parameters: Array<{ name: string; required: boolean }> }
      >
    ).post!;
    expect(send.parameters.find((p) => p.name === 'Idempotency-Key')?.required).toBe(true);
    expect(
      (doc.paths['/contacts/{id}'] as Record<string, { parameters: Array<{ in: string }> }>).get!
        .parameters[0]!.in,
    ).toBe('path');
  });
});
