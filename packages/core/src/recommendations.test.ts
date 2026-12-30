import { describe, expect, it } from 'vitest';
import {
  catalogRetailerId,
  mergePairCandidates,
  pickRecommendations,
  scorePairs,
  type RecCandidate,
  type RecProduct,
} from './recommendations';

describe('bought-together pairs', () => {
  it('scores by lift with a minimum support', () => {
    // 10 orders. A and B together 3 times; C is a bestseller in 8 orders.
    const orders = [
      ['A', 'B'],
      ['A', 'B', 'C'],
      ['A', 'B', 'C'],
      ['C'],
      ['C'],
      ['C', 'D'],
      ['C', 'D'],
      ['C', 'A'],
      ['C'],
      ['E'],
    ];
    const pairs = scorePairs(orders, { minSupport: 3 });
    // P(A)=4/10, P(B)=3/10, P(AB)=3/10 → lift = 0.3 / 0.12 = 2.5
    expect(pairs.find((p) => p.a === 'A' && p.b === 'B')).toEqual({
      a: 'A',
      b: 'B',
      coOrders: 3,
      lift: 2.5,
    });
    expect(pairs.find((p) => p.a === 'B' && p.b === 'A')?.lift).toBe(2.5);
    // A and C share 3 orders but C is everywhere: lift = 0.3 / (0.4 × 0.8) = 0.938
    expect(pairs.find((p) => p.a === 'A' && p.b === 'C')).toEqual({
      a: 'A',
      b: 'C',
      coOrders: 3,
      lift: 0.938,
    });
    // C and D only twice: below support
    expect(pairs.some((p) => p.a === 'C' && p.b === 'D')).toBe(false);
    // A's best partner comes first
    expect(pairs.filter((p) => p.a === 'A').map((p) => p.b)).toEqual(['B', 'C']);
  });

  it('keeps the best partners per product and ignores huge orders and duplicates', () => {
    const orders = [
      ['A', 'A', 'B'],
      ['A', 'B'],
      ['A', 'C'],
      ['A', 'C'],
      Array.from({ length: 40 }, (_, i) => `X${i}`),
    ];
    const pairs = scorePairs(orders, { minSupport: 2, perProduct: 1 });
    expect(pairs.filter((p) => p.a === 'A')).toHaveLength(1);
    expect(pairs.some((p) => p.a.startsWith('X'))).toBe(false);
  });

  it('merges partners of several seeds by best lift', () => {
    expect(
      mergePairCandidates([
        { other: 'B', lift: 1.2 },
        { other: 'B', lift: 2 },
        { other: 'C', lift: 1.5 },
      ]),
    ).toEqual([
      { productId: 'B', source: 'bought_together', score: 2 },
      { productId: 'C', source: 'bought_together', score: 1.5 },
    ]);
  });
});

describe('picking recommendations', () => {
  const prod = (id: string, over: Partial<RecProduct> = {}): RecProduct => ({
    id,
    title: id,
    url: `https://shop.example/products/${id}`,
    imageUrl: null,
    price: 100,
    productType: 'Hair',
    variantExternalId: '1',
    inStock: true,
    active: true,
    ...over,
  });
  const products = new Map(
    ['B', 'C', 'D', 'E', 'F', 'G']
      .map((id) => [id, prod(id)] as const)
      .concat([
        ['OOS', prod('OOS', { inStock: false })],
        ['DRAFT', prod('DRAFT', { active: false })],
      ]),
  );
  const candidates: RecCandidate[] = [
    { productId: 'OOS', source: 'bought_together', score: 9 },
    { productId: 'B', source: 'bought_together', score: 3 },
    { productId: 'C', source: 'bought_together', score: 2 },
    { productId: 'DRAFT', source: 'browsed', score: 5 },
    { productId: 'D', source: 'browsed', score: 4 },
    { productId: 'B', source: 'browsed', score: 3 },
    { productId: 'E', source: 'top_in_category', score: 50 },
    { productId: 'F', source: 'bestseller', score: 90 },
    { productId: 'GONE', source: 'bestseller', score: 99 },
  ];

  it('goes through sources in order, leaving out stock-outs, drafts and duplicates', () => {
    const r = pickRecommendations(candidates, products, { count: 5 });
    expect(r.map((x) => [x.id, x.source])).toEqual([
      ['B', 'bought_together'],
      ['C', 'bought_together'],
      ['D', 'browsed'],
      ['E', 'top_in_category'],
      ['F', 'bestseller'],
    ]);
  });

  it('leaves out already bought and just bought products', () => {
    const r = pickRecommendations(candidates, products, { count: 3, exclude: ['B', 'D'] });
    expect(r.map((x) => x.id)).toEqual(['C', 'E', 'F']);
  });

  it('follows the strategy', () => {
    expect(
      pickRecommendations(candidates, products, { strategy: 'browsed', count: 2 }).map((x) => x.id),
    ).toEqual(['D', 'B']);
    expect(
      pickRecommendations(candidates, products, { strategy: 'top_in_category', count: 2 }).map(
        (x) => x.id,
      ),
    ).toEqual(['E', 'F']);
    expect(pickRecommendations([], products)).toEqual([]);
  });
});

describe('catalog ids', () => {
  const catalog = new Set(['shopify_IN_111_222', 'SKU-9', '555']);
  it('matches the Facebook channel format, variant ids and SKUs', () => {
    expect(
      catalogRetailerId(
        { productExternalId: '111', variantExternalIds: ['222'], skus: [] },
        catalog,
      ),
    ).toBe('shopify_IN_111_222');
    expect(
      catalogRetailerId({ productExternalId: '1', variantExternalIds: ['555'], skus: [] }, catalog),
    ).toBe('555');
    expect(
      catalogRetailerId(
        { productExternalId: '1', variantExternalIds: ['2'], skus: ['SKU-9'] },
        catalog,
      ),
    ).toBe('SKU-9');
    expect(
      catalogRetailerId({ productExternalId: '1', variantExternalIds: ['2'], skus: [] }, catalog),
    ).toBeNull();
  });
});
