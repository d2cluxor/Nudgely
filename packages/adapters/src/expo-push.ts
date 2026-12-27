import { expoPushMessage, type PushPayload } from '@nudgely/core';

/**
 * Sends native phone notifications through the Expo push service (BUILD-PLAN C10). The phone
 * app registers an Expo push token per brand; this posts one message per token and maps Expo's
 * answer onto the same `{ status }` shape as Web Push, so a dead token (DeviceNotRegistered)
 * comes back as 410 and the subscription is deleted like an expired browser one.
 */
export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export interface ExpoPushConfig {
  /** Optional: only needed when "enhanced push security" is switched on in the Expo account. */
  accessToken: string | null;
  url: string;
}

export type ExpoPushSend = (
  t: { endpoint: string },
  payload: PushPayload,
) => Promise<{ status: number; error?: string }>;

/**
 * Reads EXPO_ACCESS_TOKEN (optional) and EXPO_PUSH_URL (a stand-in service for tests). Expo
 * sends without an access token, so this always returns a config.
 */
export function expoPushConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ExpoPushConfig {
  const url = env.EXPO_PUSH_URL?.trim();
  return {
    accessToken: env.EXPO_ACCESS_TOKEN?.trim() || null,
    url: url && /^https?:\/\//.test(url) ? url : EXPO_PUSH_URL,
  };
}

interface ExpoTicket {
  status?: string;
  message?: string;
  details?: { error?: string };
}

const ERROR_STATUS: Record<string, { status: number; error: string }> = {
  DeviceNotRegistered: { status: 410, error: 'device_not_registered' },
  MessageRateExceeded: { status: 429, error: 'rate_limited' },
  InvalidCredentials: { status: 401, error: 'invalid_credentials' },
};

export function expoPushSender(
  opts: {
    accessToken?: string | null;
    url?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
  } = {},
): ExpoPushSend {
  const f = opts.fetch ?? fetch;
  const url = opts.url ?? EXPO_PUSH_URL;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return async (t, payload) => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    };
    if (opts.accessToken) headers.Authorization = `Bearer ${opts.accessToken}`;
    let res: Response;
    try {
      res = await f(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(expoPushMessage(t.endpoint, payload)),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      return {
        status: 0,
        error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'send_failed',
      };
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, error: `http_${res.status}` };
    }
    type ExpoAnswer = { data?: ExpoTicket | ExpoTicket[]; errors?: { code?: string }[] };
    const body = (await res.json().catch(() => null)) as ExpoAnswer | null;
    // One message sent, so `data` is one ticket (Expo answers with an array for a batch).
    const data = body?.data;
    const ticket = Array.isArray(data) ? data[0] : data;
    if (res.ok && ticket?.status === 'ok') return { status: 200 };
    if (ticket?.status === 'error') {
      const code = ticket.details?.error ?? 'expo_error';
      return ERROR_STATUS[code] ?? { status: 400, error: code.slice(0, 80) };
    }
    if (res.status === 401 || res.status === 403)
      return { status: 401, error: 'invalid_credentials' };
    const code = body?.errors?.[0]?.code;
    return { status: 400, error: (code ?? `http_${res.status}`).slice(0, 80) };
  };
}
