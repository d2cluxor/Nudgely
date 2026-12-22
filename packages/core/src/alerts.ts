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

let sink: AlertSink | null | undefined;

/** The process-wide sink from ALERT_WEBHOOK_URL (https only), or null when unset. */
export function alertSink(env: Record<string, string | undefined> = process.env): AlertSink | null {
  if (sink !== undefined) return sink;
  const url = env.ALERT_WEBHOOK_URL ?? '';
  sink = /^https:\/\//.test(url) ? new WebhookAlertSink(url, env.APP_ENV || 'production') : null;
  return sink;
}

/** Fire and forget. */
export function reportError(alert: Alert): void {
  void alertSink()?.send(alert);
}
