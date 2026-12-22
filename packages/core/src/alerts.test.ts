import { describe, expect, it } from 'vitest';
import { WebhookAlertSink, alertSink, formatAlert } from './alerts';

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
