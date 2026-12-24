import { signSvix } from '@nudgely/adapters/resend';
import { describe, expect, it } from 'vitest';
import { handleResendWebhook, handleUnsubscribe, type UnsubscribeDeps } from './email';
import type { InboundEvent } from './ingest';

const SECRET = `whsec_${Buffer.from('test-secret-for-svix').toString('base64')}`;
const NOW = 1_800_000_000_000;
const event = {
  type: 'email.bounced',
  created_at: '2027-01-01T00:00:00Z',
  data: {
    email_id: 'em_1',
    to: ['a@example.com'],
    tags: { channel_account_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', message_id: 'x' },
    bounce: { type: 'Permanent' },
  },
};

function post(body: string, headers: Record<string, string>) {
  return new Request('https://go.example.test/webhooks/email/resend', {
    method: 'POST',
    body,
    headers,
  });
}

describe('Resend webhook', () => {
  it('stores a signed event routed to the sender, and rejects a bad signature', async () => {
    const got: InboundEvent[] = [];
    const deps = {
      secrets: [SECRET],
      now: () => NOW,
      ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const),
    };
    const body = JSON.stringify(event);
    const ok = await handleResendWebhook(post(body, signSvix(body, SECRET, NOW)), deps);
    expect(ok.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'resend',
      externalAccountId: event.data.tags.channel_account_id,
      topic: 'email.bounced',
      dedupeKey: 'email.bounced:em_1',
    });
    const bad = await handleResendWebhook(
      post(body, signSvix(body.replace('em_1', 'em_2'), SECRET, NOW)),
      deps,
    );
    expect(bad.status).toBe(401);
    const old = await handleResendWebhook(
      post(body, signSvix(body, SECRET, NOW - 10 * 60_000)),
      deps,
    );
    expect(old.status).toBe(401);
    expect(got).toHaveLength(1);
  });

  it('acknowledges events for emails it did not send without storing them', async () => {
    const got: InboundEvent[] = [];
    const body = JSON.stringify({ type: 'email.sent', data: { email_id: 'em_9', tags: {} } });
    const r = await handleResendWebhook(post(body, signSvix(body, SECRET, NOW)), {
      secrets: [SECRET],
      now: () => NOW,
      ingest: async (e) => (got.push(e), 'accepted'),
    });
    expect(r.status).toBe(200);
    expect(got).toEqual([]);
  });
});

describe('unsubscribe page', () => {
  const token = 'AbCdEfGhIjKlMnOpQrStUvWx';
  const make = () => {
    const state = { done: false, via: '' };
    const deps: UnsubscribeDeps = {
      info: async (t) => (t === token ? { brand: 'Chai <Co>', done: state.done } : null),
      unsubscribe: async (t, via) =>
        t === token ? ((state.done = true), (state.via = via), { brand: 'Chai <Co>' }) : null,
    };
    return { state, deps };
  };

  it('asks before unsubscribing on GET (link scanners never unsubscribe anyone)', async () => {
    const { state, deps } = make();
    const r = await handleUnsubscribe(
      new Request(`https://go.example.test/u/${token}`),
      token,
      deps,
    );
    const html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain('Unsubscribe from Chai &lt;Co&gt;?');
    expect(html).toContain('<form method="post">');
    expect(state.done).toBe(false);
  });

  it('unsubscribes from the button and from a mail app’s one-click request', async () => {
    let { state, deps } = make();
    let r = await handleUnsubscribe(
      new Request(`https://go.example.test/u/${token}`, { method: 'POST', body: '' }),
      token,
      deps,
    );
    expect(r.status).toBe(303);
    expect(state).toEqual({ done: true, via: 'page' });
    expect(
      await (
        await handleUnsubscribe(new Request(`https://go.example.test/u/${token}`), token, deps)
      ).text(),
    ).toContain('You are unsubscribed');
    ({ state, deps } = make());
    r = await handleUnsubscribe(
      new Request(`https://go.example.test/u/${token}`, {
        method: 'POST',
        body: 'List-Unsubscribe=One-Click',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }),
      token,
      deps,
    );
    expect(r.status).toBe(200);
    expect(state.via).toBe('one_click');
  });

  it('shows not found for a bad or unknown token', async () => {
    const { deps } = make();
    expect(
      (await handleUnsubscribe(new Request('https://go.example.test/u/x'), 'x', deps)).status,
    ).toBe(404);
    expect(
      (
        await handleUnsubscribe(
          new Request('https://go.example.test/u/ZZZZZZZZZZZZZZZZZZZZZZZZ'),
          'ZZZZZZZZZZZZZZZZZZZZZZZZ',
          deps,
        )
      ).status,
    ).toBe(404);
  });
});
