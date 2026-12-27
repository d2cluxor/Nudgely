import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { payuKeyValid } from '@nudgely/core/ports';
import { PayuProvider, payuHash, payuTxnId } from './payu';

type Call = { url: string; form: URLSearchParams };

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, form: new URLSearchParams(String(init.body)) });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const keys = { keyId: 'gtKFFx', keySecret: 'eCwWELxi', mode: 'test' as const };
const REF = '0190f3a2-7c1d-7e2a-9b3c-4d5e6f708192';
const TXN = payuTxnId(REF);
const input = {
  referenceId: REF,
  amount: 1249.5,
  currency: 'INR',
  description: 'Chai Co: order #1042',
  expiresAt: new Date(Date.now() + 24 * 3600_000),
  callbackUrl: 'https://l.example/pay/tok',
  customer: { name: 'Asha', phone: '+919812345678' },
};

describe('PayuProvider', () => {
  it('turns our uuid into a stable 25-character txnid', () => {
    expect(TXN).toMatch(/^[0-9a-z]{25}$/);
    expect(payuTxnId(REF)).toBe(TXN);
    expect(payuTxnId('0190f3a2-7c1d-7e2a-9b3c-4d5e6f708193')).not.toBe(TXN);
  });

  it('creates an invoice link with a signed form, notices off', async () => {
    const { fn, calls } = fakeFetch([
      { body: { 'Transaction Id': TXN, Status: 'Success', URL: 'https://pmny.in/AbCd' } },
    ]);
    const r = await new PayuProvider({ fetch: fn }).createLink(keys, input);
    expect(r).toEqual({
      id: TXN,
      url: 'https://pmny.in/AbCd',
      status: 'created',
      amountPaid: 0,
      paymentRef: null,
    });
    const c = calls[0]!;
    expect(c.url).toBe('https://test.payu.in/merchant/postservice.php?form=2');
    expect(c.form.get('command')).toBe('create_invoice');
    const var1 = c.form.get('var1')!;
    expect(JSON.parse(var1)).toMatchObject({
      amount: '1249.50',
      txnid: TXN,
      firstname: 'Asha',
      phone: '9812345678',
      validation_period: '24',
      time_unit: 'H',
      send_email_now: '0',
      send_sms: '0',
    });
    const expected = createHash('sha512')
      .update(`gtKFFx|create_invoice|${var1}|eCwWELxi`)
      .digest('hex');
    expect(c.form.get('hash')).toBe(expected);
    expect(payuHash('gtKFFx', 'create_invoice', var1, 'eCwWELxi')).toBe(expected);
  });

  it('uses the live host for live keys and reads a paid transaction', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          status: 1,
          msg: '1 out of 1 Transactions Fetched Successfully',
          transaction_details: {
            [TXN]: { mihpayid: '403993715531', status: 'success', amt: '1249.50' },
          },
        },
      },
    ]);
    const r = await new PayuProvider({ fetch: fn }).fetchLink({ ...keys, mode: 'live' }, TXN);
    expect(r).toMatchObject({ status: 'paid', amountPaid: 1249.5, paymentRef: '403993715531' });
    expect(calls[0]!.url).toBe('https://info.payu.in/merchant/postservice.php?form=2');
    expect(calls[0]!.form.get('var1')).toBe(TXN);
  });

  it('keeps an unpaid link open and refuses a duplicate txnid with a plain reason', async () => {
    const { fn } = fakeFetch([
      {
        body: {
          status: 1,
          transaction_details: { [TXN]: { mihpayid: 'Not Found', status: 'Not Found' } },
        },
      },
      { body: { status: 0, msg: 'Duplicate Transaction Id' } },
    ]);
    const p = new PayuProvider({ fetch: fn });
    expect(await p.fetchLink(keys, TXN)).toMatchObject({ status: 'created', paymentRef: null });
    await expect(p.createLink(keys, input)).rejects.toMatchObject({
      kind: 'bad_request',
      providerCode: expect.stringContaining('already has a link'),
    });
  });

  it('maps a wrong key or salt to auth_expired, outages to retryable', async () => {
    const bad = fakeFetch([{ body: { status: 0, msg: 'Invalid Hash.' } }]);
    await expect(new PayuProvider({ fetch: bad.fn }).verifyKeys(keys)).rejects.toMatchObject({
      kind: 'auth_expired',
    });
    const down = fakeFetch([{ status: 502, body: {} }]);
    await expect(new PayuProvider({ fetch: down.fn }).verifyKeys(keys)).rejects.toMatchObject({
      kind: 'provider_unavailable',
      retryable: true,
    });
  });

  it('refunds on the mihpayid with our token, then reads the request status', async () => {
    const rid = '0190f3a2-0000-7000-8000-000000000001';
    const { fn, calls } = fakeFetch([
      {
        body: {
          status: 1,
          msg: 'Refund Request Queued',
          request_id: 130977261,
          mihpayid: 403993715531,
        },
      },
      {
        body: {
          status: 1,
          transaction_details: { '130977261': { status: 'success', amount: '500.00' } },
        },
      },
      { body: { status: 0, msg: 'Refund amount exceeds the transaction amount' } },
    ]);
    const p = new PayuProvider({ fetch: fn });
    const r = await p.createRefund(keys, {
      paymentRef: '403993715531',
      refundId: rid,
      amount: 500,
    });
    expect(r).toMatchObject({ id: '130977261', status: 'pending', amount: 500 });
    expect(calls[0]!.form.get('command')).toBe('cancel_refund_transaction');
    expect(calls[0]!.form.get('var1')).toBe('403993715531');
    expect(calls[0]!.form.get('var2')).toBe(payuTxnId(rid));
    expect(calls[0]!.form.get('var3')).toBe('500.00');
    const f = await p.fetchRefund(keys, {
      paymentRef: '403993715531',
      refundId: rid,
      providerRefundId: '130977261',
    });
    expect(f).toMatchObject({ status: 'processed', amount: 500 });
    expect(calls[1]!.form.get('command')).toBe('check_action_status');
    await expect(
      p.createRefund(keys, { paymentRef: '403993715531', refundId: rid, amount: 5000 }),
    ).rejects.toMatchObject({
      kind: 'bad_request',
      providerCode: expect.stringContaining('exceeds'),
    });
  });

  it('checks merchant key shape', () => {
    expect(payuKeyValid('gtKFFx')).toBe(true);
    expect(payuKeyValid('bad key')).toBe(false);
  });
});
