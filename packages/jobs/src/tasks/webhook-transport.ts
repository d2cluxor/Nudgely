import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { WEBHOOK_TIMEOUT_MS, checkEndpointUrl, isPublicIp } from '@nudgely/core';
import type { WebhookTransport } from '@nudgely/db';

const EXCERPT_BYTES = 2048;

/**
 * The DNS answer is checked at connect time, inside the socket's own lookup, so a host that
 * resolves to a private address (or re-resolves to one after the URL check: DNS rebinding)
 * is refused before any byte is sent.
 */
export function publicOnlyLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 4);
      const list = addresses as LookupAddress[];
      const ok = allowPrivate ? list : list.filter((a) => isPublicIp(a.address));
      if (!ok.length) {
        const e = Object.assign(new Error(`${hostname} resolves to a private address`), {
          code: 'EPRIVATE',
        });
        return callback(e, '', 4);
      }
      if ((options as { all?: boolean }).all)
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, ok);
      callback(null, ok[0]!.address, ok[0]!.family);
    });
  };
}

/**
 * HTTPS POST for webhook deliveries: 10 s for the whole exchange, redirects are not followed
 * (a 3xx counts as a failure), and only the first 2 KB of the answer is kept.
 * `allowPrivate` is for local development only (WEBHOOKS_ALLOW_PRIVATE_NETWORK=1).
 */
export function httpsWebhookTransport(
  opts: { allowPrivate?: boolean; timeoutMs?: number } = {},
): WebhookTransport {
  const allowPrivate = Boolean(opts.allowPrivate);
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const lookup = publicOnlyLookup(allowPrivate);
  return (req) =>
    new Promise((resolve) => {
      const started = performance.now();
      const ms = () => Math.round(performance.now() - started);
      const checked = checkEndpointUrl(req.url, { allowPrivate });
      if (!checked.ok) return resolve({ status: null, durationMs: 0, error: checked.message });
      let settled = false;
      const done = (r: Parameters<typeof resolve>[0]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const body = Buffer.from(req.body, 'utf8');
      const r = request(
        checked.url,
        {
          method: 'POST',
          headers: { ...req.headers, 'content-length': String(body.length) },
          lookup,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            if (size < EXCERPT_BYTES) chunks.push(c.subarray(0, EXCERPT_BYTES - size));
            size += c.length;
            if (size > 64 * 1024) res.destroy(); // we only keep 2 KB; don't read a large body
          });
          const finish = () =>
            done({
              status: res.statusCode ?? null,
              excerpt: Buffer.concat(chunks).toString('utf8').slice(0, EXCERPT_BYTES) || null,
              durationMs: ms(),
              retryAfter:
                typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : null,
              error:
                res.statusCode && res.statusCode >= 300 && res.statusCode < 400
                  ? `Redirect to ${String(res.headers.location ?? '?').slice(0, 200)} not followed`
                  : null,
            });
          res.on('end', finish);
          res.on('close', finish);
          res.on('error', finish);
        },
      );
      const timer = setTimeout(() => {
        r.destroy();
        done({
          status: null,
          durationMs: ms(),
          error: `No answer within ${Math.round(timeoutMs / 1000)} s`,
        });
      }, timeoutMs);
      r.on('error', (err: NodeJS.ErrnoException) =>
        done({
          status: null,
          durationMs: ms(),
          error: (err.code ? `${err.code}: ` : '') + err.message.slice(0, 200),
        }),
      );
      r.end(body);
    });
}
