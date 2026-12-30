import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  CODE_ALPHABET,
  DiscountPoolInputError,
  batches,
  collectionGid,
  describePool,
  discountCreateInput,
  generateCodes,
  normaliseCode,
  orderDiscountCodes,
  parsePoolSpec,
  poolUsable,
  readBulkJob,
  topUpCount,
} from './discount-pools';
import { buildSendComponents, broadcastBindingProblems, templateCommerceNeeds } from './campaigns';
import type { TemplateDraft } from './templates';

const now = new Date('2026-12-30T06:00:00Z');

describe('code pool settings', () => {
  it('parses a percentage pool with defaults', () => {
    const p = parsePoolSpec(
      { name: 'Winter 20', prefix: 'glow!', valueType: 'percentage', value: '20' },
      now,
    );
    expect(p).toMatchObject({
      name: 'Winter 20',
      title: 'Winter 20',
      prefix: 'GLOW',
      valueType: 'percentage',
      value: 20,
      appliesTo: 'all',
      collectionIds: [],
      oncePerCustomer: true,
      targetSize: 500,
      lowWater: 100,
    });
    expect(p.startsAt).toEqual(now);
  });

  it('parses a fixed amount on collections with a minimum order and an end date', () => {
    const p = parsePoolSpec(
      {
        name: 'Hair',
        prefix: 'HAIR',
        valueType: 'fixed_amount',
        value: '₹150',
        minSubtotal: '999',
        appliesTo: 'collections',
        collectionIds: '123, gid://shopify/Collection/456 123',
        endsAt: '2027-01-31',
        oncePerCustomer: 'false',
      },
      now,
    );
    expect(p.collectionIds).toEqual([
      'gid://shopify/Collection/123',
      'gid://shopify/Collection/456',
    ]);
    expect(p.minSubtotal).toBe(999);
    expect(p.oncePerCustomer).toBe(false);
    expect(p.endsAt?.toISOString()).toBe('2027-01-31T18:29:59.000Z');
    expect(describePool(p)).toBe('₹150 off, selected collections, orders over ₹999, until 31 Jan');
  });

  it.each([
    [{ prefix: 'GLOW', value: 10 }, 'name'],
    [{ name: 'x', prefix: 'G', value: 10 }, 'prefix'],
    [{ name: 'x', prefix: 'TOOLONGX', value: 10 }, 'prefix'],
    [{ name: 'x', prefix: 'GLOW', value: 120 }, 'percentage'],
    [{ name: 'x', prefix: 'GLOW', value: 12.5 }, 'percentage'],
    [{ name: 'x', prefix: 'GLOW', value: 10, appliesTo: 'collections' }, 'collection'],
    [
      { name: 'x', prefix: 'GLOW', value: 10, collectionIds: 'abc', appliesTo: 'collections' },
      'collection id',
    ],
    [{ name: 'x', prefix: 'GLOW', value: 10, endsAt: '2026-01-01' }, 'future'],
    [{ name: 'x', prefix: 'GLOW', value: 10, targetSize: 50 }, 'codes ready'],
    [{ name: 'x', prefix: 'GLOW', value: 10, targetSize: 200, lowWater: 300 }, 'top-up'],
  ])('refuses %o', (raw, word) => {
    expect(() => parsePoolSpec(raw as Record<string, unknown>, now)).toThrow(
      DiscountPoolInputError,
    );
    expect(() => parsePoolSpec(raw as Record<string, unknown>, now)).toThrow(new RegExp(word, 'i'));
  });

  it('reads collection ids', () => {
    expect(collectionGid('42')).toBe('gid://shopify/Collection/42');
    expect(collectionGid('gid://shopify/Product/42')).toBeNull();
  });
});

describe('codes', () => {
  it('generates distinct codes of at most 15 characters from the safe alphabet', () => {
    const codes = generateCodes('GLOWUP', 500, (n) => randomBytes(n));
    expect(new Set(codes).size).toBe(500);
    for (const c of codes) {
      expect(c.length).toBeLessThanOrEqual(15);
      expect(c).toMatch(new RegExp(`^GLOWUP-[${CODE_ALPHABET}]{8}$`));
    }
  });

  it('skips codes already taken', () => {
    let call = 0;
    // Deterministic bytes: the first code is taken, so another is generated.
    const rnd = (n: number) => new Uint8Array(n).fill(call++);
    const taken = new Set(['AB-AAAAAAAA']);
    const codes = generateCodes('AB', 1, rnd, taken);
    expect(codes).toEqual(['AB-BBBBBBBB']);
  });

  it('normalises codes from orders (case-insensitive, deduplicated)', () => {
    expect(
      orderDiscountCodes({
        discount_codes: [
          { code: 'glow-abcd2345', amount: '100.00' },
          { code: 'GLOW-ABCD2345' },
          'SALE10',
          { code: 'x' },
        ],
      }),
    ).toEqual(['GLOW-ABCD2345', 'SALE10']);
    expect(orderDiscountCodes({})).toEqual([]);
    expect(normaliseCode(' bad code ')).toBeNull();
  });
});

describe('top-up', () => {
  const p = { targetSize: 500, lowWater: 100 };
  it('adds nothing while enough codes are free or on the way', () => {
    expect(topUpCount(p, 300, 0)).toBe(0);
    expect(topUpCount(p, 100, 0)).toBe(0);
    expect(topUpCount(p, 20, 100)).toBe(0);
  });
  it('fills up to the target when low', () => {
    expect(topUpCount(p, 0, 0)).toBe(500);
    expect(topUpCount(p, 99, 0)).toBe(401);
    expect(topUpCount(p, 40, 50)).toBe(410);
  });
  it('splits into batches of 100', () => {
    expect(batches(Array.from({ length: 250 }, (_, i) => i)).map((b) => b.length)).toEqual([
      100, 100, 50,
    ]);
  });
  it('only hands out codes from an active pool in its dates', () => {
    const base = {
      status: 'active' as const,
      startsAt: new Date(now.getTime() - 1000),
      endsAt: null,
    };
    expect(poolUsable(base, now)).toBe(true);
    expect(poolUsable({ ...base, status: 'paused' }, now)).toBe(false);
    expect(poolUsable({ ...base, endsAt: new Date(now.getTime() - 1) }, now)).toBe(false);
    expect(poolUsable({ ...base, startsAt: new Date(now.getTime() + 3_600_000) }, now)).toBe(false);
  });
});

describe('Shopify input and jobs', () => {
  it('builds discountCodeBasicCreate input', () => {
    const p = parsePoolSpec(
      {
        name: 'Hair',
        prefix: 'HAIR',
        valueType: 'percentage',
        value: 15,
        minSubtotal: 500,
        appliesTo: 'collections',
        collectionIds: '9',
      },
      now,
    );
    const input = discountCreateInput(p, 'HAIR-AAAA2222');
    expect(input).toMatchObject({
      code: 'HAIR-AAAA2222',
      usageLimit: 1,
      appliesOncePerCustomer: true,
      minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: '500.00' } },
      customerGets: {
        value: { percentage: 0.15 },
        items: { collections: { add: ['gid://shopify/Collection/9'] } },
      },
    });
    const fixed = discountCreateInput(
      { ...p, valueType: 'fixed_amount', value: 100, appliesTo: 'all', collectionIds: [] },
      'X',
    );
    expect(fixed.customerGets).toEqual({
      value: { discountAmount: { amount: '100.00', appliesOnEachItem: false } },
      items: { all: true },
    });
  });

  it('reads a bulk job', () => {
    expect(
      readBulkJob({
        done: true,
        importedCount: 99,
        failedCount: 1,
        codes: {
          nodes: [
            { code: 'hair-aaaa2222', errors: [{ message: 'taken' }] },
            { code: 'HAIR-BBBB3333', errors: [] },
          ],
        },
      }),
    ).toEqual({ done: true, imported: 99, failed: 1, failedCodes: ['HAIR-AAAA2222'] });
    expect(readBulkJob(null)).toEqual({ done: false, imported: 0, failed: 0, failedCodes: [] });
  });
});

describe('templates with codes, reorder links and recommendations', () => {
  const draft: TemplateDraft = {
    name: 'offer',
    category: 'marketing',
    language: 'en',
    header: { type: 'none' },
    body: 'Hi {{1}}, your code {{2}}. Try {{3}}: {{4}}',
    footer: '',
    buttons: [
      { type: 'copy_code', example: 'SAMPLE10' },
      { type: 'url', text: 'Reorder', url: 'https://go.example.in/l/{{1}}' },
    ],
    variables: {
      'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
      'body.2': { sample: 'GLOW-AB12CD34', binding: 'discount.code' },
      'body.3': { sample: 'Shampoo', binding: 'rec.1.title' },
      'body.4': { sample: 'https://x', binding: 'rec.1.url' },
      'button.1.1': { sample: 'abc', binding: 'reorder.url' },
    },
  } as TemplateDraft;

  it('says what the send needs', () => {
    expect(templateCommerceNeeds(draft)).toEqual({
      discount: true,
      recs: 1,
      reorder: true,
      recButtons: false,
    });
  });

  it('fills the code in the body and the copy-code button', () => {
    const { components, missing } = buildSendComponents(draft, {
      firstName: 'Asha',
      discountCode: 'GLOW-AB12CD34',
      recs: [{ title: 'Conditioner', url: 'https://shop.example/products/c' }],
      reorderLinkCode: 'Zx81',
      reorderUrl: 'https://go.example.in/l/Zx81',
    });
    expect(missing).toEqual([]);
    expect(JSON.stringify(components)).toContain('"coupon_code":"GLOW-AB12CD34"');
    const body = components.find((c) => (c as { type: string }).type === 'body') as {
      parameters: Array<{ text: string }>;
    };
    expect(body.parameters.map((p) => p.text)).toEqual([
      'Asha',
      'GLOW-AB12CD34',
      'Conditioner',
      'https://shop.example/products/c',
    ]);
    expect(JSON.stringify(components)).toContain('"text":"Zx81"');
  });

  it('reports a missing code and keeps the sample in the button without a pool', () => {
    const { components, missing } = buildSendComponents(draft, { firstName: 'Asha' });
    expect(missing).toEqual(expect.arrayContaining(['body.2', 'body.3', 'body.4', 'button.1.1']));
    expect(JSON.stringify(components)).toContain('"coupon_code":"SAMPLE10"');
  });

  it('lets a campaign with a code pool fill the code', () => {
    const d = {
      ...draft,
      variables: { 'body.2': { sample: 'X', binding: 'discount.code' as const } },
      body: 'Code {{2}}',
      buttons: [],
    };
    expect(broadcastBindingProblems(d as TemplateDraft)).toEqual(['body.2']);
    expect(broadcastBindingProblems(d as TemplateDraft, { discountPool: true })).toEqual([]);
  });
});
