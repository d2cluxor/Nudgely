import { describe, expect, it } from 'vitest';
import {
  SentryAlertSink,
  WebhookAlertSink,
  alertSink,
  formatAlert,
  parseSentryDsn,
  resetAlertSinkForTests,
  scrub,
  sentryEvent,
} from './alerts';

describe('alerts', () => {
  it('formats one short line with a few details', () => {
    expect(
      formatAlert(
        {
          source: 'worker',
          title: 'task failed',
          detail: { task: 'journeys-advance', attempt: 4, x: null },
        },
        'staging',
      ),
    ).toBe('[nudgely staging] worker: task failed (task=journeys-advance, attempt=4)');
  });

  it('posts Slack and Discord shaped JSON, once per alert per 10 minutes, at most 30 an hour', async () => {
    const bodies: string[] = [];
    let t = 0;
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response('ok');
    }) as unknown as typeof fetch;
    const s = new WebhookAlertSink('https://hooks.example/x', 'production', f, () => t);
    await s.send({ source: 'web', title: 'boom' });
    await s.send({ source: 'web', title: 'boom' });
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).toEqual({
      text: '[nudgely production] web: boom',
      content: '[nudgely production] web: boom',
    });
    t += 11 * 60_000;
    await s.send({ source: 'web', title: 'boom' });
    expect(bodies).toHaveLength(2);
    for (let i = 0; i < 40; i++) await s.send({ source: 'worker', title: `e${i}` });
    expect(bodies).toHaveLength(30);
  });

  it('never throws when the webhook is down, and needs an https URL', async () => {
    const s = new WebhookAlertSink('https://hooks.example/x', 'p', (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch);
    await expect(s.send({ source: 'ingress', title: 'x' })).resolves.toBeUndefined();
    expect(alertSink({ ALERT_WEBHOOK_URL: 'http://insecure' })).toBeNull();
  });
});

describe('error tracking (Sentry protocol)', () => {
  it('parses Sentry and GlitchTip DSNs, https only', () => {
    expect(parseSentryDsn('https://abc123@o1.ingest.sentry.io/42')).toEqual({
      publicKey: 'abc123',
      envelopeUrl: 'https://o1.ingest.sentry.io/api/42/envelope/',
    });
    expect(parseSentryDsn('https://k@errors.example.in/glitch/7')?.envelopeUrl).toBe(
      'https://errors.example.in/glitch/api/7/envelope/',
    );
    expect(parseSentryDsn('http://k@x.io/1')).toBeNull();
    expect(parseSentryDsn('https://x.io/1')).toBeNull();
    expect(parseSentryDsn('nonsense')).toBeNull();
  });

  it('scrubs emails, phone numbers, tokens and long secrets', () => {
    const out = scrub(
      'user a.b+c@shop.in phone +91 98765 43210 token=abcd1234 key ' + 'x'.repeat(40),
    );
    expect(out).not.toContain('shop.in');
    expect(out).not.toContain('98765');
    expect(out).not.toContain('abcd1234');
    expect(out).not.toContain('x'.repeat(40));
    expect(out).toContain('[email]');
  });

  it('scrubs URL credentials, basic auth, JWTs, encoded passwords, codes and quoted values', () => {
    const out = scrub(
      'connect postgres://nudgely_app:Sup3rS3cret!@localhost/db failed; Authorization: Basic dXNlcjpwYXNz; ' +
        'jwt eyJhbGc.eyJzdWI.sig; body password%3Dhunter2; code 482913; invalid input: "Priya Sharma"',
      600,
    );
    for (const leak of [
      'Sup3rS3cret',
      'nudgely_app',
      'dXNlcjpwYXNz',
      'eyJhbGc',
      'hunter2',
      '482913',
      'Priya',
    ])
      expect(out).not.toContain(leak);
    expect(out).toContain('postgres://[credentials]@localhost');
  });

  it('never throws from send, even for errors it cannot describe', async () => {
    const detail: Record<string, unknown> = {};
    detail.self = detail;
    const sink = new SentryAlertSink(
      parseSentryDsn('https://k@o1.ingest.sentry.io/42')!,
      'test',
      'r1',
      async () => new Response('ok'),
    );
    await expect(
      sink.send({ source: 'web', title: 'x', detail, error: { name: 7n } }),
    ).resolves.toBeUndefined();
  });

  it('builds an event with a stack trace and app-relative paths', () => {
    const err = new TypeError('bad value for buyer@x.com');
    err.stack = [
      'TypeError: bad value',
      '    at handle (/srv/nudgely/apps/web/.next/server/app/page.js:10:5)',
      '    at node:internal/process:1:1',
      '    at /srv/nudgely/node_modules/next/dist/server.js:3:9',
    ].join('\n');
    const e = sentryEvent(
      {
        source: 'web',
        title: '/w/[slug]: TypeError',
        detail: { route: '/w/[slug]', n: 2 },
        error: err,
      },
      'staging',
      'abc123',
      'f'.repeat(32),
    );
    expect(e.environment).toBe('staging');
    expect(e.release).toBe('abc123');
    expect(e.tags).toEqual({ source: 'web', route: '/w/[slug]' });
    const ex = e.exception!.values[0]!;
    expect(ex.type).toBe('TypeError');
    expect(ex.value).not.toContain('buyer@x.com');
    // Oldest first; our own code is in_app, Node and node_modules are not.
    expect(ex.stacktrace.frames.map((f) => [f.filename, f.in_app])).toEqual([
      ['node_modules/next/dist/server.js', false],
      ['node:internal/process', false],
      ['apps/web/.next/server/app/page.js', true],
    ]);
  });

  it('posts an envelope with the auth header, and caps at 60 a minute', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}');
    }) as unknown as typeof fetch;
    const s = new SentryAlertSink(
      parseSentryDsn('https://pub@e.example/9')!,
      'production',
      'r1',
      f,
      () => 1000,
    );
    await s.send({ source: 'worker', title: 'task failed', error: new Error('x') });
    expect(calls[0]!.url).toBe('https://e.example/api/9/envelope/');
    expect(String((calls[0]!.init.headers as Record<string, string>)['x-sentry-auth'])).toContain(
      'sentry_key=pub',
    );
    const lines = String(calls[0]!.init.body).split('\n');
    expect(JSON.parse(lines[1]!)).toEqual({ type: 'event' });
    expect(JSON.parse(lines[2]!).logger).toBe('worker');
    for (let i = 0; i < 70; i++) await s.send({ source: 'worker', title: `t${i}` });
    expect(calls).toHaveLength(60);
  });

  it('sends to both chat and error tracking when both are set', async () => {
    resetAlertSinkForTests();
    const s = alertSink({
      ALERT_WEBHOOK_URL: 'https://hooks.example/x',
      SENTRY_DSN: 'https://k@e.example/1',
    });
    expect(s).not.toBeNull();
    expect(s!.constructor.name).toBe('FanOutSink');
    resetAlertSinkForTests();
  });
});
