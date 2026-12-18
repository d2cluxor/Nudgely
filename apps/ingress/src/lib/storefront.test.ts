import { describe, expect, it, vi } from 'vitest';
import type { InboundEvent } from './ingest';
import { cleanEvent, handleStorefrontEvents } from './storefront';

const WS = '0190f2a4-1111-7aaa-8bbb-123456789abc';
const now = () => new Date().toISOString();
const view = (over: Record<string, unknown> = {}) => ({
  id: 'ev-1',
  name: 'product_viewed',
  occurred_at: now(),
  customer_id: 'gid://shopify/Customer/123456',
  product_id: 'gid://shopify/Product/7000000001',
  consent: { analytics: true, marketing: true },
  ...over,
});
const post = (body: unknown) =>
  new Request(`https://go.test/storefront/${WS}/events`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('storefront events', () => {
  it('keeps a fixed shape and drops untrusted extras', () => {
    const e = cleanEvent(view({ title: '<script>', url: 'https://evil.test' }));
    expect(e).toMatchObject({
      id: 'ev-1',
      name: 'product_viewed',
      customer_id: 'gid://shopify/Customer/123456',
      click_token: null,
    });
    expect(Object.keys(e as object).sort()).toEqual([
      'click_token',
      'consent',
      'customer_id',
      'id',
      'name',
      'occurred_at',
      'product_id',
    ]);
  });

  it('drops declined, anonymous and malformed events before storing anything', () => {
    expect(cleanEvent(view({ consent: { analytics: false } }))).toBe('declined');
    expect(cleanEvent(view({ consent: false }))).toBe('declined');
    expect(cleanEvent(view({ customer_id: null }))).toBe('unidentified');
    expect(cleanEvent(view({ customer_id: null, click_token: 'Ab3kZ9qW2x' }))).toMatchObject({
      click_token: 'Ab3kZ9qW2x',
    });
    expect(cleanEvent(view({ customer_id: 'gid://shopify/Order/1' }))).toBe('unidentified');
    expect(cleanEvent(view({ name: 'page_viewed' }))).toBe('invalid');
    expect(cleanEvent(view({ product_id: null }))).toBe('invalid');
    expect(cleanEvent(view({ occurred_at: '2020-01-01T00:00:00Z' }))).toBe('invalid');
    expect(cleanEvent(view({ id: 'x'.repeat(65) }))).toBe('invalid');
    expect(
      cleanEvent({ id: 'a', name: 'product_added_to_cart', occurred_at: now(), customer_id: 42 }),
    ).toMatchObject({ customer_id: '42', product_id: null });
  });

  it('stores the rest for the workspace and reports counts', async () => {
    const ingest = vi.fn(async (_e: InboundEvent) => 'accepted' as const);
    const res = await handleStorefrontEvents(
      post({
        events: [
          view(),
          view({ id: 'ev-2', customer_id: null }),
          view({ id: 'ev-3', consent: { marketing: false } }),
        ],
      }),
      WS,
      ingest,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toMatchObject({ accepted: 1, unidentified: 1, declined: 1 });
    expect(ingest.mock.calls[0]![0]).toMatchObject({
      provider: 'storefront_pixel',
      externalAccountId: WS,
      topic: 'product_viewed',
      dedupeKey: 'ev-1',
    });
  });

  it('answers preflight, and rejects bad bodies, unknown workspaces and outages', async () => {
    const ingest = vi.fn(async (_e: InboundEvent) => 'accepted' as const);
    expect(
      (
        await handleStorefrontEvents(
          new Request('https://go.test/x', { method: 'OPTIONS' }),
          WS,
          ingest,
        )
      ).status,
    ).toBe(204);
    expect((await handleStorefrontEvents(post({ events: [view()] }), 'nope', ingest)).status).toBe(
      404,
    );
    expect((await handleStorefrontEvents(post('{'), WS, ingest)).status).toBe(400);
    expect((await handleStorefrontEvents(post({ events: [] }), WS, ingest)).status).toBe(400);
    expect(
      (
        await handleStorefrontEvents(
          post({ events: Array.from({ length: 26 }, () => view()) }),
          WS,
          ingest,
        )
      ).status,
    ).toBe(400);
    expect((await handleStorefrontEvents(post('x'.repeat(40_000)), WS, ingest)).status).toBe(413);
    expect(ingest).not.toHaveBeenCalled();
    const unrouted = vi.fn(async (_e: InboundEvent) => 'unrouted' as const);
    expect(
      (await handleStorefrontEvents(post({ events: [view(), view({ id: 'ev-2' })] }), WS, unrouted))
        .status,
    ).toBe(404);
    expect(unrouted).toHaveBeenCalledTimes(1);
    const down = await handleStorefrontEvents(post({ events: [view()] }), WS, async () => {
      throw new Error('db down');
    });
    expect(down.status).toBe(503);
  });
});
