import { isAllowedPushEndpoint, type PushPayload } from '@nudgely/core';
import {
  buildPushRequest,
  isValidVapidKeyPair,
  type PushSubscriptionKeys,
  type VapidKeys,
} from '@nudgely/crypto';

/**
 * Sends Web Push messages (BUILD-PLAN B10). Endpoints are re-checked here against the known
 * push services, redirects are never followed, and only the status code comes back.
 */
export interface WebPushResult {
  status: number;
  /** Short reason for logs (never the body of the response). */
  error?: string;
}
export type WebPushSend = (
  sub: PushSubscriptionKeys,
  payload: PushPayload,
  opts?: { urgency?: 'normal' | 'high'; ttlSeconds?: number },
) => Promise<WebPushResult>;

export interface WebPushConfig {
  vapid: VapidKeys;
  /** Origins of local fake push services (development and e2e only). */
  extraOrigins: string[];
}

/**
 * Reads VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT. Returns null (push switched off)
 * when they are missing or don't form a pair. PUSH_DEV_ORIGINS is ignored in production.
 */
export function webPushConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): WebPushConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey || !isValidVapidKeyPair(publicKey, privateKey)) return null;
  const subject = env.VAPID_SUBJECT?.trim() || 'mailto:support@nudgely.in';
  if (!/^(mailto:|https:\/\/)/.test(subject)) return null;
  const extraOrigins =
    env.NODE_ENV === 'production' && env.ALLOW_PUSH_DEV_ORIGINS !== '1'
      ? []
      : (env.PUSH_DEV_ORIGINS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(s));
  return { vapid: { publicKey, privateKey, subject }, extraOrigins };
}

export function webPushSender(
  cfg: WebPushConfig,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): WebPushSend {
  const f = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return async (sub, payload, o = {}) => {
    if (!isAllowedPushEndpoint(sub.endpoint, cfg.extraOrigins))
      return { status: 400, error: 'endpoint_not_allowed' };
    let req;
    try {
      req = buildPushRequest(sub, JSON.stringify(payload), cfg.vapid, {
        urgency: o.urgency ?? 'high',
        ttlSeconds: o.ttlSeconds ?? 3600,
        topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(-32),
      });
    } catch (e) {
      return { status: 400, error: e instanceof Error ? e.message.slice(0, 60) : 'encrypt_failed' };
    }
    try {
      const res = await f(req.url, {
        method: 'POST',
        headers: req.headers,
        body: new Uint8Array(req.body),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      return res.ok ? { status: res.status } : { status: res.status, error: `http_${res.status}` };
    } catch (e) {
      return {
        status: 0,
        error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network',
      };
    }
  };
}
