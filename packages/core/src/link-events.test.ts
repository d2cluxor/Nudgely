import { describe, expect, it } from 'vitest';
import { clickIdFromUrl, linkFunnel, mmLinkDedupeKey, pickTimeMatch } from './link-events';
import { parseMetaSlice, parseMetaUserActions, routeMetaWebhook } from './meta-whatsapp';

const hook = (actions: unknown[]) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA1',
      changes: [
        {
          field: 'messages',
          value: { metadata: { phone_number_id: 'PN1' }, user_actions: actions },
        },
      ],
    },
  ],
});

describe('Meta click and landing_page_view webhooks', () => {
  const click = {
    action_type: 'marketing_messages_link_click',
    timestamp: '1766800000',
    marketing_messages_link_click_data: {
      click_component: 'CTA',
      product_id: 'sku1',
      click_id: 'clk1',
      tracking_token: 'tok1',
    },
  };
  const view = {
    action_type: 'landing_page_view',
    timestamp: '1766800004',
    marketing_messages_link_click_data: { tracking_token: 'tok1', click_id: 'clk1' },
  };

  it('reads clicks (marketing_messages_link_click) and views; ignores unknown action types', () => {
    const a = parseMetaUserActions({
      user_actions: [click, view, { action_type: 'something_new', timestamp: '1' }],
    });
    expect(a[0]).toEqual({
      action: 'click',
      occurredAt: new Date(1766800000_000),
      trackingToken: 'tok1',
      clickId: 'clk1',
      clickComponent: 'cta',
      productId: 'sku1',
    });
    expect(a[1]).toEqual({
      action: 'landing_page_view',
      occurredAt: new Date(1766800004_000),
      trackingToken: 'tok1',
      clickId: 'clk1',
    });
    expect(a[2]!.action).toBe('other');
  });

  it('routes each action as its own deduped slice, and parses it into a link_action event', () => {
    const slices = routeMetaWebhook(
      hook([click, view, { action_type: 'something_new', timestamp: '1' }]),
    );
    expect(slices).toHaveLength(2);
    expect(slices.map((s) => s.dedupeKey)).toEqual([
      'ua:click:c:clk1',
      'ua:landing_page_view:c:clk1',
    ]);
    expect(slices[0]!.externalAccountId).toBe('PN1');
    const [ev] = parseMetaSlice(slices[1]!.slice);
    expect(ev).toEqual({
      kind: 'link_action',
      action: 'landing_page_view',
      occurredAt: new Date(1766800004_000),
      dedupeKey: 'landing_page_view:c:clk1',
      trackingToken: 'tok1',
      clickId: 'clk1',
    });
  });

  it('dedupes on click id, else tracking token and second, so a page view without a click is kept', () => {
    const at = new Date(1766800004_000);
    expect(mmLinkDedupeKey({ action: 'landing_page_view', clickId: 'c', occurredAt: at })).toBe(
      'landing_page_view:c:c',
    );
    expect(
      mmLinkDedupeKey({ action: 'landing_page_view', trackingToken: 't', occurredAt: at }),
    ).toBe('landing_page_view:t:t:1766800004');
    expect(mmLinkDedupeKey({ action: 'click', occurredAt: at })).toBe('click:n:1766800004');
    // The same view delivered twice by Meta gives the same key.
    const a = routeMetaWebhook(hook([view]))[0]!.dedupeKey;
    const b = routeMetaWebhook(hook([view]))[0]!.dedupeKey;
    expect(a).toBe(b);
  });
});

describe('mapping events to our messages', () => {
  it('reads Meta’s click id from the URL our short link was opened with', () => {
    expect(clickIdFromUrl('https://go.example.in/l/AbCdEfGhIj?click_id=abc123')).toBe('abc123');
    expect(clickIdFromUrl('https://go.example.in/l/AbCdEfGhIj?wa_click_id=x.y-z')).toBe('x.y-z');
    expect(
      clickIdFromUrl('https://go.example.in/l/AbCdEfGhIj?fbclid=IwAR2F4-dbP0l7Mn1IawQQGC_qa2'),
    ).toBe('IwAR2F4-dbP0l7Mn1IawQQGC_qa2');
    expect(clickIdFromUrl('https://go.example.in/l/AbCdEfGhIj')).toBeNull();
    expect(clickIdFromUrl('https://go.example.in/l/AbCdEfGhIj?click_id=%3Cscript%3E')).toBeNull();
    expect(clickIdFromUrl('not a url')).toBeNull();
  });

  it('matches by time only when exactly one open is near', () => {
    const at = new Date('2026-12-30T10:00:00Z');
    const a = { id: 'a', at: new Date('2026-12-30T10:00:20Z') };
    const b = { id: 'b', at: new Date('2026-12-30T10:00:40Z') };
    const far = { id: 'c', at: new Date('2026-12-30T10:05:00Z') };
    expect(pickTimeMatch([a, far], at)).toBe(a);
    expect(pickTimeMatch([a, b], at)).toBeNull();
    expect(pickTimeMatch([far], at)).toBeNull();
  });
});

describe('report numbers', () => {
  it('counts clicks and page views separately and flags a slow page', () => {
    const f = linkFunnel({ delivered: 1000, clicks: 100, pageViews: 30, viewsAvailable: true });
    expect(f.clickRate).toBe(0.1);
    expect(f.viewRate).toBe(0.3);
    expect(f.slowPage).toBe(true);
    expect(f.hint).toMatch(/30%/);
  });

  it('gives no hint with few clicks, a healthy ratio, or when page views are not available', () => {
    expect(
      linkFunnel({ delivered: 100, clicks: 10, pageViews: 1, viewsAvailable: true }).slowPage,
    ).toBe(false);
    expect(
      linkFunnel({ delivered: 1000, clicks: 100, pageViews: 80, viewsAvailable: true }).slowPage,
    ).toBe(false);
    expect(
      linkFunnel({ delivered: 1000, clicks: 100, pageViews: 0, viewsAvailable: false }).slowPage,
    ).toBe(false);
    // Views can exceed recorded clicks (a view without a click): capped at 100%.
    expect(
      linkFunnel({ delivered: 10, clicks: 2, pageViews: 3, viewsAvailable: true }).viewRate,
    ).toBe(1);
    expect(
      linkFunnel({ delivered: 0, clicks: 0, pageViews: 0, viewsAvailable: true }).clickRate,
    ).toBeNull();
  });
});
