import { describe, expect, it, vi } from 'vitest';
import { handlePay, type PayDeps, type PayInfo } from './pay';

const TOKEN = 'Ab3kZ9qW2xAb3kZ9qW2xAb3k';
const req = (method = 'GET') => new Request(`https://go.test/pay/${TOKEN}`, { method });
const info = (over: Partial<PayInfo> = {}): PayInfo => ({
  shop: 'Chai <Co>',
  order_number: '#1001',
  amount: 1249,
  discount: 50,
  currency: 'INR',
  status: 'open',
  ...over,
});
const deps = (i: PayInfo | null, settle: PayDeps['settle'] = async () => 'paid'): PayDeps => ({
  lookup: vi.fn(async () => i),
  settle: vi.fn(settle),
});

describe('/pay/:token (test payment links)', () => {
  it('shows the amount, the saving and a pay button, escaped, and is clearly a test', async () => {
    const res = await handlePay(req(), TOKEN, deps(info()));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Test payment: no money moves');
    expect(html).toContain('Chai &lt;Co&gt;');
    expect(html).toContain('₹1,249');
    expect(html).toContain('You save ₹50');
    expect(html).toContain(`action="/pay/${TOKEN}"`);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('pays on POST and sends the browser back to the result', async () => {
    const d = deps(info());
    const res = await handlePay(req('POST'), TOKEN, d);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/pay/${TOKEN}`);
    expect(d.settle).toHaveBeenCalledWith(TOKEN);
    const paid = await (await handlePay(req(), TOKEN, deps(info({ status: 'paid' })))).text();
    expect(paid).toContain('Payment received');
  });

  it('never settles on GET, and handles bad, expired and unknown links and outages', async () => {
    const d = deps(info());
    await handlePay(req(), TOKEN, d);
    expect(d.settle).not.toHaveBeenCalled();
    expect((await handlePay(req(), '../etc', d)).status).toBe(404);
    expect(d.lookup).toHaveBeenCalledTimes(1);
    expect((await handlePay(req(), TOKEN, deps(null))).status).toBe(404);
    expect(
      (
        await handlePay(
          req('POST'),
          TOKEN,
          deps(null, async () => 'not_found'),
        )
      ).status,
    ).toBe(404);
    const expired = await handlePay(req(), TOKEN, deps(info({ status: 'expired' })));
    expect(expired.status).toBe(410);
    expect(await expired.text()).toContain('cash on delivery');
    const down = await handlePay(req(), TOKEN, {
      lookup: async () => {
        throw new Error('db down');
      },
      settle: async () => 'paid',
    });
    expect(down.status).toBe(503);
  });
});
