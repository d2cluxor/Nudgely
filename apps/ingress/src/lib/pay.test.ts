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

describe('/pay/:token (Razorpay links)', () => {
  const rzp = (over: Partial<PayInfo> = {}) =>
    info({ provider: 'razorpay', test: false, redirect: 'https://rzp.io/i/abc', ...over });
  const at = (q = '') => new Request(`https://go.test/pay/${TOKEN}${q}`);

  it('sends the customer on to Razorpay', async () => {
    const res = await handlePay(at(), TOKEN, deps(rzp()));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://rzp.io/i/abc');
  });

  it('waits for the link to exist, without a test badge', async () => {
    const res = await handlePay(at(), TOKEN, deps(rzp({ redirect: null })));
    const html = await res.text();
    expect(html).toContain('Getting your payment page ready');
    expect(html).toContain('http-equiv="refresh"');
    expect(html).not.toContain('Test payment');
  });

  it('asks for a check when the customer comes back, and never trusts the query', async () => {
    const d = { ...deps(rzp()), requestCheck: vi.fn(async () => {}) };
    const res = await handlePay(
      at(
        '?razorpay_payment_id=pay_1&razorpay_payment_link_id=plink_1&razorpay_payment_link_status=paid',
      ),
      TOKEN,
      d,
    );
    expect(d.requestCheck).toHaveBeenCalledWith(TOKEN);
    expect(d.settle).not.toHaveBeenCalled();
    const html = await res.text();
    expect(html).toContain('Confirming your payment');
    expect(html).toContain(`/pay/${TOKEN}?checking=1`);
    const paid = await (
      await handlePay(at('?checking=1'), TOKEN, deps(rzp({ status: 'paid' })))
    ).text();
    expect(paid).toContain('Payment received');
    expect(paid).not.toContain('Test payment');
  });

  it('asks for a check when the customer comes back from Cashfree', async () => {
    const d = {
      ...deps(rzp({ provider: 'cashfree', redirect: 'https://payments.cashfree.com/links/x' })),
      requestCheck: vi.fn(async () => {}),
    };
    const html = await (await handlePay(at('?returned=cashfree'), TOKEN, d)).text();
    expect(d.requestCheck).toHaveBeenCalledWith(TOKEN);
    expect(html).toContain('Confirming your payment');
  });

  it('marks Razorpay test-mode links as tests', async () => {
    const html = await (
      await handlePay(at(), TOKEN, deps(rzp({ test: true, redirect: null })))
    ).text();
    expect(html).toContain('Test payment: no money moves');
  });
});
