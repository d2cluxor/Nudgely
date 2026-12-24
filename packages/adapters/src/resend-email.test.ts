import { describe, expect, it } from 'vitest';
import type { ProviderError } from '@nudgely/core/ports';
import {
  ResendEmailProvider,
  parseResendEvent,
  resendRoute,
  signSvix,
  verifySvix,
} from './resend-email';
import { SandboxEmailProvider } from './sandbox-email';

const ctx = {
  workspaceId: 'w',
  channelAccountId: 'a',
  requestId: 'r',
  credentials: { use: () => Promise.reject(new Error('x')) },
};
const SECRET = `whsec_${Buffer.from('test-secret-key-32-bytes-long!!!').toString('base64')}`;

function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift()!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('Resend adapter', () => {
  it('adds a domain and shows full DNS names', async () => {
    const f = fakeFetch([
      {
        status: 200,
        body: {
          id: 'd_1',
          records: [
            {
              record: 'DKIM',
              name: 'resend._domainkey',
              type: 'TXT',
              value: 'p=MIG',
              status: 'not_started',
            },
            {
              record: 'SPF',
              name: 'send',
              type: 'MX',
              value: 'feedback-smtp.ap-northeast-1.amazonses.com',
              priority: 10,
              status: 'pending',
            },
            {
              record: 'SPF',
              name: 'send',
              type: 'TXT',
              value: 'v=spf1 include:amazonses.com ~all',
              status: 'verified',
            },
          ],
        },
      },
    ]);
    const p = new ResendEmailProvider({ apiKey: 're_x', fetchImpl: f.impl });
    const r = await p.createDomain(ctx, 'mail.kesar.in');
    expect(r.providerDomainId).toBe('d_1');
    expect(r.records).toEqual([
      {
        purpose: 'DKIM',
        type: 'TXT',
        name: 'resend._domainkey.mail.kesar.in',
        value: 'p=MIG',
        status: 'not_started',
      },
      {
        purpose: 'SPF',
        type: 'MX',
        name: 'send.mail.kesar.in',
        value: 'feedback-smtp.ap-northeast-1.amazonses.com',
        status: 'pending',
        priority: 10,
      },
      {
        purpose: 'SPF',
        type: 'TXT',
        name: 'send.mail.kesar.in',
        value: 'v=spf1 include:amazonses.com ~all',
        status: 'verified',
      },
    ]);
    const call = f.calls[0]!;
    expect(call.url).toBe('https://api.resend.com/domains');
    expect(JSON.parse(String(call.init.body))).toEqual({
      name: 'mail.kesar.in',
      region: 'ap-northeast-1',
    });
    const h = call.init.headers as Record<string, string>;
    expect(h['user-agent']).toBe('nudgely/1.0');
    expect(h.authorization).toBe('Bearer re_x');
  });

  it('sends with headers, tags and an idempotency key, and maps errors', async () => {
    const f = fakeFetch([
      { status: 200, body: { id: 'em_1' } },
      { status: 429, body: { name: 'rate_limit_exceeded' } },
      { status: 429, body: { name: 'daily_quota_exceeded' } },
      { status: 403, body: { name: 'validation_error', message: 'The domain is not verified' } },
      { status: 401, body: { name: 'missing_api_key' } },
    ]);
    const p = new ResendEmailProvider({ apiKey: 're_x', fetchImpl: f.impl });
    const msg = {
      from: '"Kesar" <hi@mail.kesar.in>',
      to: 'asha@example.in',
      replyTo: 'care@kesar.in',
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
      headers: { 'List-Unsubscribe': '<https://u/x>' },
      tags: { workspaceId: 'w1', messageId: 'm1', channelAccountId: 'a1' },
      idempotencyKey: 'email:m1',
    };
    expect((await p.send(ctx, msg)).providerMessageId).toBe('em_1');
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body).toMatchObject({
      to: ['asha@example.in'],
      reply_to: 'care@kesar.in',
      headers: { 'List-Unsubscribe': '<https://u/x>' },
    });
    expect(body.tags).toEqual([
      { name: 'workspace_id', value: 'w1' },
      { name: 'message_id', value: 'm1' },
      { name: 'channel_account_id', value: 'a1' },
    ]);
    expect((f.calls[0]!.init.headers as Record<string, string>)['idempotency-key']).toBe(
      'email:m1',
    );
    const err = async () =>
      p.send(ctx, msg).catch((e: ProviderError) => [e.kind, e.retryable, e.providerCode]);
    expect(await err()).toEqual(['rate_limited', true, 'rate_limit_exceeded']);
    expect(await err()).toEqual(['rate_limited', false, 'daily_quota_exceeded']);
    expect(await err()).toEqual(['bad_request', false, 'validation_error']);
    expect(await err()).toEqual(['auth_expired', false, 'missing_api_key']);
  });

  it('checks Svix signatures, rejecting tampering and old timestamps', () => {
    const now = 1_766_000_000_000;
    const body = '{"type":"email.delivered"}';
    const h = new Headers(signSvix(body, SECRET, now));
    expect(verifySvix(body, h, SECRET, now)).toBe(true);
    expect(verifySvix(body + ' ', h, SECRET, now)).toBe(false);
    expect(verifySvix(body, h, SECRET, now + 6 * 60_000)).toBe(false);
    expect(verifySvix(body, h, 'whsec_' + Buffer.from('other').toString('base64'), now)).toBe(
      false,
    );
    const multi = new Headers({
      ...signSvix(body, SECRET, now, 'msg_1'),
      'svix-signature': `v1,AAAA ${signSvix(body, SECRET, now, 'msg_1')['svix-signature']}`,
    });
    expect(verifySvix(body, multi, SECRET, now)).toBe(true);
    expect(
      new ResendEmailProvider({ apiKey: 'k', webhookSecret: SECRET, now: () => now }).verifyWebhook(
        body,
        h,
      ),
    ).toBe(true);
  });

  it('turns webhooks into events, routed by our tags', () => {
    const bounced = {
      type: 'email.bounced',
      created_at: '2026-12-24T10:00:00.000Z',
      data: {
        email_id: 'em_1',
        created_at: '2026-12-24T09:59:00.000Z',
        tags: { message_id: 'm1', channel_account_id: 'a1' },
        bounce: { type: 'Permanent', subType: 'General' },
      },
    };
    expect(parseResendEvent(bounced)).toEqual([
      {
        kind: 'email_event',
        providerMessageId: 'em_1',
        type: 'bounced',
        occurredAt: new Date('2026-12-24T09:59:00.000Z'),
        messageId: 'm1',
        bounceType: 'hard',
        detail: 'Permanent:General',
      },
    ]);
    expect(
      parseResendEvent({ ...bounced, data: { ...bounced.data, bounce: { type: 'Temporary' } } })[0],
    ).toMatchObject({ bounceType: 'soft' });
    expect(parseResendEvent({ type: 'domain.updated', data: {} })).toEqual([]);
    expect(resendRoute(bounced)).toEqual({
      accountId: 'a1',
      topic: 'email.bounced',
      dedupeKey: 'email.bounced:em_1',
    });
  });
});

describe('sandbox email', () => {
  it('is verified at once and simulates receipts', async () => {
    const s = new SandboxEmailProvider();
    expect((await s.getDomain(ctx, 'sandbox:test.nudgely')).status).toBe('verified');
    const at = new Date('2026-12-24T10:00:00Z');
    expect(
      s.receiptsFor('p1', 'asha@example.in', at, 'm1').map((e) => 'type' in e && e.type),
    ).toEqual(['delivered']);
    expect(s.receiptsFor('p1', 'x.bounce@example.in', at, 'm1')[0]).toMatchObject({
      type: 'bounced',
      bounceType: 'hard',
    });
    expect(
      s.receiptsFor('p1', 'complaint@example.in', at, 'm1').map((e) => 'type' in e && e.type),
    ).toEqual(['delivered', 'complained']);
  });
});
