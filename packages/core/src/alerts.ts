/**
 * Error alerts without a third-party SDK (doc 12 observability, minimum for launch).
 *
 * Set ALERT_WEBHOOK_URL to a Slack or Discord incoming-webhook URL (or any HTTPS endpoint that
 * accepts JSON). Errors from the web app, ingress and the worker post one short line there. The
 * body carries both `text` (Slack) and `content` (Discord). Never personal data: callers pass a
 * message and a few ids, and every value is cut short.
 *
 * Noise control: the same alert (source + title) is sent at most once per 10 minutes, and no more
 * than 30 alerts an hour per process. Sending never throws and never blocks for more than 5 s.
 */
export interface Alert {
  source: 'web' | 'ingress' | 'worker';
  title: string;
  detail?: Record<string, unknown>;
  /** The thrown error, for its type and stack trace (error tracking only; never in chat alerts). */
  error?: unknown;
}

export interface AlertSink {
  send(alert: Alert): Promise<void>;
}

const SAME_ALERT_MS = 10 * 60_000;
const HOURLY_CAP = 30;

export function formatAlert(a: Alert, env = 'production'): string {
  const bits = Object.entries(a.detail ?? {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .slice(0, 8)
    .map(([k, v]) => `${k}=${String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 160)}`);
  return `[nudgely ${env}] ${a.source}: ${a.title.slice(0, 200)}${bits.length ? ` (${bits.join(', ')})` : ''}`;
}

export class WebhookAlertSink implements AlertSink {
  readonly #seen = new Map<string, number>();
  #hour: number[] = [];

  constructor(
    private readonly url: string,
    private readonly env = 'production',
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when this alert is sent now (not a repeat, and under the hourly cap). */
  allow(a: Alert): boolean {
    const t = this.now();
    const key = `${a.source}:${a.title}`;
    const last = this.#seen.get(key);
    if (last !== undefined && t - last < SAME_ALERT_MS) return false;
    this.#hour = this.#hour.filter((x) => t - x < 3_600_000);
    if (this.#hour.length >= HOURLY_CAP) return false;
    this.#seen.set(key, t);
    this.#hour.push(t);
    if (this.#seen.size > 500) this.#seen.clear();
    return true;
  }

  async send(a: Alert): Promise<void> {
    if (!this.allow(a)) return;
    const text = formatAlert(a, this.env);
    try {
      await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, content: text }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // An alert that cannot be delivered must never break the request or the job.
    }
  }
}

// -- error tracking (Sentry protocol) -------------------------------------------------------
//
// SENTRY_DSN sends each error to Sentry or to a self-hosted GlitchTip (same protocol; GlitchTip
// can run on our own server in India, so error data never leaves the country). No SDK: one
// HTTPS POST per error to the DSN's envelope endpoint. Every string is scrubbed of email
// addresses, phone numbers, bearer tokens and long secrets before it leaves, and no request
// bodies, headers or cookies are ever sent.

export interface SentryDsn {
  publicKey: string;
  envelopeUrl: string;
}

/** Parses https://<key>@<host>[/<path>]/<project id>; null when it is not a valid https DSN. */
export function parseSentryDsn(dsn: string): SentryDsn | null {
  let u: URL;
  try {
    u = new URL(dsn);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.username) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  const project = parts.pop();
  if (!project || !/^\d+$/.test(project)) return null;
  const prefix = parts.length ? `/${parts.join('/')}` : '';
  return {
    publicKey: u.username,
    envelopeUrl: `https://${u.host}${prefix}/api/${project}/envelope/`,
  };
}

const SCRUB: [RegExp, string][] = [
  // Credentials inside URLs (postgres://user:pass@host) before the email rule sees "pass@host".
  [/(\w+:\/\/)[^\s:@/]+:[^\s@/]+@/g, '$1[credentials]@'],
  [/\b(basic|bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
  [/\beyJ[\w-]*\.[\w-]*\.[\w-]*/g, '[jwt]'],
  [/(password|passwd|pwd|token|secret)(%3D|%3A)[^\s&"']+/gi, '$1$2[redacted]'],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]'],
  [/(bearer|token|secret|key|password)(["'=:\s]+)[^\s"',&]+/gi, '$1$2[redacted]'],
  [/\+?\d[\d\s-]{8,}\d/g, '[number]'],
  // Sign-in codes, PINs and other short numbers (4 to 8 digits on their own).
  [/\b\d{4,8}\b/g, '[digits]'],
  // Quoted values in database errors ('invalid input ...: "Priya Sharma"') can be customer data.
  [/"[^"]{1,200}"/g, '"[value]"'],
  [/[A-Za-z0-9_-]{32,}/g, '[long-value]'],
];

/** Removes personal data and secrets from one string, and cuts it short. */
export function scrub(text: string, max = 300): string {
  let out = text.slice(0, max * 2);
  for (const [re, rep] of SCRUB) out = out.replace(re, rep);
  return out.slice(0, max);
}

interface Frame {
  function?: string;
  filename: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

/** V8 stack lines to Sentry frames (oldest first, as Sentry expects). Paths are made relative. */
export function stackFrames(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split('\n').slice(1, 40)) {
    const m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!m) continue;
    const file = m[2]!
      .replace(/^file:\/\//, '')
      .replace(/^.*?\/(apps|packages|node_modules)\//, '$1/');
    frames.push({
      function: m[1] ? scrub(m[1], 120) : undefined,
      filename: file,
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: !file.includes('node_modules') && !file.startsWith('node:'),
    });
  }
  return frames.reverse();
}

/** The Sentry event for one alert (exported for tests). */
export function sentryEvent(a: Alert, env: string, release: string | undefined, eventId: string) {
  const err = a.error instanceof Error ? a.error : undefined;
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.detail ?? {}).slice(0, 12)) {
    if (v === undefined || v === null || v === '') continue;
    extra[k] = scrub(typeof v === 'object' ? JSON.stringify(v) : String(v), 300);
  }
  const route = typeof a.detail?.route === 'string' ? a.detail.route : undefined;
  return {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    logger: a.source,
    environment: env,
    ...(release ? { release } : {}),
    message: { formatted: scrub(a.title, 200) },
    tags: { source: a.source, ...(route ? { route: scrub(route, 120) } : {}) },
    extra,
    ...(err
      ? {
          exception: {
            values: [
              {
                type: scrub(err.name, 80),
                value: scrub(err.message, 300),
                stacktrace: { frames: stackFrames(err.stack) },
              },
            ],
          },
        }
      : {}),
  };
}

const SENTRY_PER_MINUTE = 60;

export class SentryAlertSink implements AlertSink {
  #minute: number[] = [];

  constructor(
    private readonly dsn: SentryDsn,
    private readonly env = 'production',
    private readonly release?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async send(a: Alert): Promise<void> {
    const t = this.now();
    this.#minute = this.#minute.filter((x) => t - x < 60_000);
    if (this.#minute.length >= SENTRY_PER_MINUTE) return;
    this.#minute.push(t);
    try {
      // Building the event can throw too (odd error objects, circular detail): never let it.
      const eventId = crypto.randomUUID().replace(/-/g, '');
      const event = sentryEvent(a, this.env, this.release, eventId);
      const body = [
        JSON.stringify({ event_id: eventId, sent_at: new Date(t).toISOString() }),
        JSON.stringify({ type: 'event' }),
        JSON.stringify(event),
      ].join('\n');
      await this.fetchImpl(this.dsn.envelopeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${this.dsn.publicKey}, sentry_client=nudgely/1.0`,
        },
        body,
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Error tracking must never break the request or the job.
    }
  }
}

class FanOutSink implements AlertSink {
  constructor(private readonly sinks: AlertSink[]) {}
  async send(a: Alert): Promise<void> {
    await Promise.all(this.sinks.map((s) => s.send(a)));
  }
}

let sink: AlertSink | null | undefined;

/**
 * The process-wide sink: ALERT_WEBHOOK_URL (chat alerts, https only) and/or SENTRY_DSN (error
 * tracking), or null when neither is set. APP_RELEASE (e.g. the git commit) tags each error.
 */
export function alertSink(env: Record<string, string | undefined> = process.env): AlertSink | null {
  if (sink !== undefined) return sink;
  const name = env.APP_ENV || 'production';
  const sinks: AlertSink[] = [];
  const url = env.ALERT_WEBHOOK_URL ?? '';
  if (/^https:\/\//.test(url)) sinks.push(new WebhookAlertSink(url, name));
  const dsn = parseSentryDsn(env.SENTRY_DSN ?? '');
  if (dsn) sinks.push(new SentryAlertSink(dsn, name, env.APP_RELEASE || undefined));
  sink = sinks.length === 0 ? null : sinks.length === 1 ? sinks[0]! : new FanOutSink(sinks);
  return sink;
}

/** Fire and forget. */
export function reportError(alert: Alert): void {
  void alertSink()?.send(alert);
}

/** Tests only: forget the cached sink. */
export function resetAlertSinkForTests(): void {
  sink = undefined;
}
