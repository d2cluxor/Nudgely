import { describe, expect, it } from 'vitest';
import { EXPO_PUSH_URL, expoPushConfigFromEnv, expoPushSender } from './expo-push';

const token = 'ExponentPushToken[abcdefghijklmnop]';
const payload = {
  title: 'Meera · Chai Co',
  body: 'Is the masala chai back in stock?',
  url: '/w/chai/inbox?c=0b8e6f6c-3c0e-4f0e-9a43-6a8f8a3f2b11',
  tag: 'chat-0b8e6f6c',
};

function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  return { f, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('expo push sender', () => {
  it('reads config from env; the access token is optional', () => {
    expect(expoPushConfigFromEnv({})).toEqual({ accessToken: null, url: EXPO_PUSH_URL });
    expect(
      expoPushConfigFromEnv({
        EXPO_ACCESS_TOKEN: ' tok ',
        EXPO_PUSH_URL: 'http://localhost:3999/push',
      }),
    ).toEqual({ accessToken: 'tok', url: 'http://localhost:3999/push' });
    expect(expoPushConfigFromEnv({ EXPO_PUSH_URL: 'ftp://x' }).url).toBe(EXPO_PUSH_URL);
  });

  it('posts the Expo message with the right headers and maps ok to 200', async () => {
    const { f, calls } = fakeFetch(() => json({ data: { status: 'ok', id: 'x' } }));
    const send = expoPushSender({ accessToken: 'secret', fetch: f });
    expect(await send({ endpoint: token }, payload)).toEqual({ status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(EXPO_PUSH_URL);
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h).toMatchObject({
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret',
    });
    const msg = JSON.parse(String(calls[0]!.init.body));
    expect(msg).toMatchObject({
      to: token,
      title: payload.title,
      channelId: 'messages',
      data: { slug: 'chai', contactId: '0b8e6f6c-3c0e-4f0e-9a43-6a8f8a3f2b11' },
    });
  });

  it('sends no Authorization header without a token and honours a custom url', async () => {
    const { f, calls } = fakeFetch(() => json({ data: [{ status: 'ok' }] }));
    const send = expoPushSender({ url: 'http://localhost:3999/push', fetch: f });
    expect(await send({ endpoint: token }, payload)).toEqual({ status: 200 });
    expect(calls[0]!.url).toBe('http://localhost:3999/push');
    expect(calls[0]!.init.headers).not.toHaveProperty('Authorization');
  });

  it('maps Expo ticket errors to statuses', async () => {
    const ticket = (error: string) =>
      expoPushSender({
        fetch: fakeFetch(() =>
          json({ data: { status: 'error', message: 'm', details: { error } } }),
        ).f,
      })({ endpoint: token }, payload);
    expect(await ticket('DeviceNotRegistered')).toEqual({
      status: 410,
      error: 'device_not_registered',
    });
    expect((await ticket('MessageRateExceeded')).status).toBe(429);
    expect((await ticket('InvalidCredentials')).status).toBe(401);
    expect(await ticket('MessageTooBig')).toEqual({ status: 400, error: 'MessageTooBig' });
    expect((await ticket('X'.repeat(200))).error).toHaveLength(80);
  });

  it('passes HTTP 429 and 5xx through, and reports network errors as status 0', async () => {
    const at = (status: number) =>
      expoPushSender({ fetch: fakeFetch(() => new Response('busy', { status })).f })(
        { endpoint: token },
        payload,
      );
    expect((await at(429)).status).toBe(429);
    expect((await at(503)).status).toBe(503);
    const down = expoPushSender({
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    expect(await down({ endpoint: token }, payload)).toEqual({ status: 0, error: 'send_failed' });
  });

  it('times out', async () => {
    const slow = expoPushSender({
      timeoutMs: 20,
      fetch: ((_u: string, init?: RequestInit) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        })) as typeof fetch,
    });
    expect(await slow({ endpoint: token }, payload)).toEqual({ status: 0, error: 'timeout' });
  });

  it('treats an unreadable answer as a failure', async () => {
    const send = expoPushSender({
      fetch: fakeFetch(() => new Response('<html>', { status: 400 })).f,
    });
    expect(await send({ endpoint: token }, payload)).toEqual({ status: 400, error: 'http_400' });
  });
});
