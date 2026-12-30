import { describe, expect, it } from 'vitest';
import { ProviderError } from '@nudgely/core/ports';
import { SandboxDiscountProvider, ShopifyAdminClient } from './shopify';

function fakeFetch(responses: unknown[]) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fn = (async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    calls.push({ query: b.query, variables: b.variables });
    return new Response(JSON.stringify(responses.shift() ?? {}), { status: 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const shop = 'brand.myshopify.com';
const make = (f: typeof fetch) =>
  new ShopifyAdminClient({ fetch: f, sleep: async () => {} }).discountProvider(shop, 'shpat_x');

describe('Shopify discount pools', () => {
  it('creates the discount, adds codes and reads the job', async () => {
    const { fn, calls } = fakeFetch([
      {
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/1' },
            userErrors: [],
          },
        },
      },
      {
        data: {
          discountRedeemCodeBulkAdd: {
            bulkCreation: { id: 'gid://shopify/DiscountRedeemCodeBulkCreation/9' },
            userErrors: [],
          },
        },
      },
      {
        data: {
          discountRedeemCodeBulkCreation: {
            done: true,
            importedCount: 1,
            failedCount: 1,
            codes: {
              nodes: [
                { code: 'GLOW-AAAA2222', errors: [] },
                { code: 'GLOW-BBBB3333', errors: [{ message: 'taken' }] },
              ],
            },
          },
        },
      },
    ]);
    const p = make(fn);
    expect(await p.createDiscount({ code: 'GLOW-FIRST222' })).toEqual({
      discountId: 'gid://shopify/DiscountCodeNode/1',
    });
    expect(calls[0]!.query).toContain('discountCodeBasicCreate');
    expect(calls[0]!.variables).toEqual({ basicCodeDiscount: { code: 'GLOW-FIRST222' } });
    expect(
      await p.addCodes('gid://shopify/DiscountCodeNode/1', ['GLOW-AAAA2222', 'GLOW-BBBB3333']),
    ).toEqual({
      jobId: 'gid://shopify/DiscountRedeemCodeBulkCreation/9',
    });
    expect(calls[1]!.variables).toEqual({
      discountId: 'gid://shopify/DiscountCodeNode/1',
      codes: [{ code: 'GLOW-AAAA2222' }, { code: 'GLOW-BBBB3333' }],
    });
    expect(await p.jobStatus('gid://shopify/DiscountRedeemCodeBulkCreation/9')).toEqual({
      done: true,
      imported: 1,
      failed: 1,
      failedCodes: ['GLOW-BBBB3333'],
    });
  });

  it('turns user errors into a refusal', async () => {
    const { fn } = fakeFetch([
      {
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: null,
            userErrors: [{ message: 'Code must be unique' }],
          },
        },
      },
    ]);
    await expect(make(fn).createDiscount({})).rejects.toMatchObject({
      kind: 'bad_request',
      providerCode: 'Code must be unique',
    });
    await expect(make(fn).addCodes('x', [])).rejects.toBeInstanceOf(ProviderError);
  });

  it('sandbox accepts codes at once, except refused ones', async () => {
    const s = new SandboxDiscountProvider(new Set(['B-BBBBBBBB']));
    const { discountId } = await s.createDiscount();
    const { jobId } = await s.addCodes(discountId, ['A-AAAAAAAA', 'B-BBBBBBBB']);
    expect(await s.jobStatus(jobId)).toEqual({
      done: true,
      imported: 1,
      failed: 1,
      failedCodes: ['B-BBBBBBBB'],
    });
    expect(s.sandbox).toBe(true);
  });
});
