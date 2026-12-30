import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FLOW_ACTION_FIELDS,
  FLOW_ACTION_HANDLES,
  FLOW_TRIGGER_FIELDS,
  FLOW_TRIGGER_HANDLES,
  buildFlowTriggerPayload,
  cleanFlowTag,
  parseFlowActionRequest,
  parseFlowVariables,
  parseOptInRequest,
  parseOrderMessageRequest,
  shopifyLegacyId,
} from './shopify-extensions';

const EXT_DIR = fileURLToPath(new URL('../../../shopify/extensions', import.meta.url));

/** handle → field keys (and types) from each extension TOML (simple line parser). */
function tomls() {
  return readdirSync(EXT_DIR).flatMap((dir) => {
    let text: string;
    try {
      text = readFileSync(join(EXT_DIR, dir, 'shopify.extension.toml'), 'utf8');
    } catch {
      return [];
    }
    const type = /^\s*type = "([^"]+)"/m.exec(text)?.[1];
    const handle = /^\s*handle = "([^"]+)"/m.exec(text)?.[1];
    const keys = [...text.matchAll(/^\s*key = "([^"]+)"/gm)].map((m) => m[1]!);
    const refs = [...text.matchAll(/^\s*type = "(customer_reference|order_reference)"/gm)].map(
      (m) => m[1]!,
    );
    return [{ dir, type, handle, keys, refs }];
  });
}

describe('extension TOMLs match the code', () => {
  const all = tomls();
  it('every Flow action handle and field key', () => {
    const actions = all.filter((t) => t.type === 'flow_action');
    expect(actions.map((a) => a.handle).sort()).toEqual([...FLOW_ACTION_HANDLES].sort());
    for (const a of actions) {
      expect(a.keys.sort(), a.handle).toEqual(
        [...FLOW_ACTION_FIELDS[a.handle as keyof typeof FLOW_ACTION_FIELDS]].sort(),
      );
      expect(a.refs).toEqual(['customer_reference']);
    }
  });
  it('every Flow trigger handle and field key (letters and spaces only)', () => {
    const triggers = all.filter((t) => t.type === 'flow_trigger');
    expect(triggers.map((a) => a.handle).sort()).toEqual([...FLOW_TRIGGER_HANDLES].sort());
    for (const t of triggers) {
      expect(t.keys.sort(), t.handle).toEqual(
        [...FLOW_TRIGGER_FIELDS[t.handle as keyof typeof FLOW_TRIGGER_FIELDS]].sort(),
      );
      for (const k of t.keys) expect(k).toMatch(/^[A-Za-z ]+$/);
    }
  });
});

describe('Flow action requests', () => {
  const body = (o: Record<string, unknown> = {}) =>
    JSON.stringify({
      shop_id: 9,
      shopify_domain: 'Glow.myshopify.com',
      action_run_id: 'r1',
      handle: 'nudgely-add-contact-tag',
      properties: { customer_id: 'gid://shopify/Customer/42', tag: ' vip ', junk: 'x' },
      ...o,
    });
  it('parses a valid request, keeping only our fields', () => {
    const r = parseFlowActionRequest(body());
    expect(r).toEqual({
      ok: true,
      request: {
        handle: 'nudgely-add-contact-tag',
        shopDomain: 'glow.myshopify.com',
        shopId: 9,
        actionRunId: 'r1',
        customerId: '42',
        properties: { tag: 'vip' },
      },
    });
  });
  it('401 for a body not starting with { or not an object, 404 for a foreign handle, 400 for missing data', () => {
    expect(parseFlowActionRequest(' {}')).toMatchObject({ ok: false, status: 401 });
    expect(parseFlowActionRequest('{bad')).toMatchObject({ ok: false, status: 401 });
    expect(parseFlowActionRequest(body({ handle: undefined }))).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(parseFlowActionRequest(body({ shopify_domain: 'evil.com' }))).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(parseFlowActionRequest(body({ action_run_id: '' }))).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(parseFlowActionRequest(body({ properties: { tag: 'x' } }))).toMatchObject({
      ok: false,
      status: 400,
    });
  });
  it('reads Shopify ids', () => {
    expect(shopifyLegacyId('gid://shopify/Order/123', 'Order')).toBe('123');
    expect(shopifyLegacyId('gid://shopify/Customer/123', 'Order')).toBeNull();
    expect(shopifyLegacyId(77, 'Customer')).toBe('77');
    expect(shopifyLegacyId('abc', 'Customer')).toBeNull();
  });
  it('template values: ordered lines or slot=value', () => {
    expect(parseFlowVariables('Asha\nbody.3=Gold\n#1001')).toEqual({
      'body.1': 'Asha',
      'body.3': 'Gold',
      'body.2': '#1001',
    });
    expect(parseFlowVariables('2=Two\nheader.1=Hi')).toEqual({ 'body.2': 'Two', 'header.1': 'Hi' });
    expect(parseFlowVariables(undefined)).toEqual({});
  });
  it('tags', () => {
    expect(cleanFlowTag('  vip   2026 ')).toBe('vip 2026');
    expect(cleanFlowTag('<script>')).toBeNull();
    expect(cleanFlowTag('')).toBeNull();
  });
});

describe('Flow trigger payloads', () => {
  it('builds every trigger with all its fields and a numeric customer_id', () => {
    const a = buildFlowTriggerPayload({
      kind: 'opted_in',
      customerId: 'gid://shopify/Customer/42',
      channel: 'whatsapp',
      purpose: 'marketing',
      source: null,
    })!;
    expect(a).toEqual({
      handle: 'nudgely-customer-opted-in',
      payload: { customer_id: 42, Channel: 'whatsapp', Purpose: 'marketing', Source: '' },
    });
    const b = buildFlowTriggerPayload({
      kind: 'message_failed',
      customerId: '42',
      template: 'sale',
      errorCode: '131049',
      errorMessage: 'limit\n reached',
      campaign: null,
    })!;
    expect(b.payload).toEqual({
      customer_id: 42,
      Template: 'sale',
      'Error code': '131049',
      'Error message': 'limit reached',
      Campaign: '',
    });
    const c = buildFlowTriggerPayload({
      kind: 'handed_to_agent',
      customerId: '42',
      reason: 'asked for a refund',
      inboxUrl: 'https://app.example.com/w/glow/inbox?c=1',
    })!;
    expect(c.handle).toBe('nudgely-conversation-handed-to-agent');
    for (const x of [a, b, c])
      expect(
        Object.keys(x.payload)
          .filter((k) => k !== 'customer_id')
          .sort(),
      ).toEqual([...FLOW_TRIGGER_FIELDS[x.handle]].sort());
  });
  it('skips contacts without a Shopify customer id and bad links', () => {
    expect(
      buildFlowTriggerPayload({
        kind: 'opted_in',
        customerId: 'not-shopify',
        channel: 'whatsapp',
        purpose: 'marketing',
        source: null,
      }),
    ).toBeNull();
    expect(
      buildFlowTriggerPayload({
        kind: 'handed_to_agent',
        customerId: '1',
        reason: null,
        inboxUrl: 'javascript:alert(1)',
      }),
    ).toBeNull();
  });
  it('caps long text so the payload stays under 50,000 bytes', () => {
    const p = buildFlowTriggerPayload({
      kind: 'message_failed',
      customerId: '1',
      template: 'x'.repeat(9999),
      errorCode: 'y'.repeat(999),
      errorMessage: 'z'.repeat(99999),
      campaign: null,
    })!;
    expect(JSON.stringify(p.payload).length).toBeLessThan(1000);
  });
});

describe('opt-in and order message input', () => {
  const ok = {
    order_id: 'gid://shopify/Order/5',
    phone: '+91 98765 43210',
    order_updates: true,
    transactional_notice: '3',
  };
  it('needs the order-updates tick; marketing is separate and needs its notice', () => {
    expect(parseOptInRequest(ok)).toMatchObject({
      ok: true,
      value: {
        orderId: '5',
        marketing: false,
        marketingNotice: null,
        target: 'purchase.thank-you.block.render',
      },
    });
    expect(parseOptInRequest({ ...ok, order_updates: 'yes' })).toMatchObject({ ok: false });
    expect(parseOptInRequest({ ...ok, marketing: true })).toMatchObject({ ok: false });
    expect(
      parseOptInRequest({
        ...ok,
        marketing: true,
        marketing_notice: '2',
        target: 'customer-account.order-status.block.render',
      }),
    ).toMatchObject({
      ok: true,
      value: {
        marketing: true,
        marketingNotice: '2',
        target: 'customer-account.order-status.block.render',
      },
    });
    expect(parseOptInRequest({ ...ok, marketing: 'true', marketing_notice: '2' })).toMatchObject({
      ok: true,
      value: { marketing: false },
    });
  });
  it('order message: template id and slot names checked', () => {
    const t = '0190a000-0000-7000-8000-000000000002';
    expect(
      parseOrderMessageRequest({
        order_id: '5',
        template_id: t,
        variables: { 'body.1': 'Asha', 'button.0': 'x' },
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseOrderMessageRequest({ order_id: '5', template_id: t, variables: { 'body.1': 3 } }),
    ).toMatchObject({ ok: false });
    expect(parseOrderMessageRequest({ order_id: '5', template_id: 'x' })).toMatchObject({
      ok: false,
    });
  });
});
