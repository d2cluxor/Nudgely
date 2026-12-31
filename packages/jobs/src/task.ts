import type {
  AdapterContext,
  AiCopilot,
  AiResponder,
  PaymentGatewayProvider,
  VoiceBrain,
  WarehouseWriterFactory,
} from '@nudgely/core/ports';
import type { CredentialVault, IdentityHasher, Pool, WebhookTransport } from '@nudgely/db';

/**
 * Runtime-agnostic job contract (doc 04 §7). A task is a plain async function plus the queue
 * metadata the plan's Trigger.dev table names (queue, concurrency key, retries). The same
 * definitions run in the local runner today and can be wrapped by a Trigger.dev adapter later,
 * so the runtime can change without touching task code (ADR in doc 04: "runtime swap possible").
 *
 * Payloads carry ids only — never names, phone numbers or message text (doc 12 §2 residency
 * option b) — and every task re-validates its payload, since a hosted runtime sends it over the
 * network.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Structured log line. Fields must be ids, counts and durations only (no PII). */
export type Logger = (
  level: LogLevel,
  msg: string,
  fields?: Record<string, string | number | boolean | null>,
) => void;

export interface EnqueueOptions {
  delayMs?: number;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTask = TaskDef<any>;
export type Enqueue = <P>(task: TaskDef<P>, payload: P, opts?: EnqueueOptions) => void;

/** Process-wide services some tasks need (keys come from the worker's environment). */
export interface TaskServices {
  hasher?: IdentityHasher;
  vault?: CredentialVault;
  /** Tests swap in a fake; the worker uses the HTTPS transport. */
  webhookTransport?: WebhookTransport;
  /** Writes AI replies; defaults to Claude when ANTHROPIC_API_KEY is set, else the demo responder. */
  ai?: AiResponder;
  /** Copilot tasks (conversation tags); defaults to Claude when ANTHROPIC_API_KEY is set, else the demo copilot. */
  copilot?: AiCopilot;
  /** AI voice agent turns (H2); defaults to Claude when ANTHROPIC_API_KEY is set, else the demo brain. */
  voiceBrain?: VoiceBrain;
  /** Tests swap in a fake; the worker uses each brand's gateway (Razorpay, Cashfree or PayU). */
  paymentGateway?: PaymentGatewayProvider;
  /** Tests swap in a fake Web Push sender; the worker reads VAPID keys from its environment. */
  pushSender?: (
    target: { endpoint: string; p256dh: string; auth: string },
    payload: { title: string; body: string; url: string; tag: string },
  ) => Promise<{ status: number; error?: string }>;
  /** Tests swap in a fake Expo push sender (phone app); the worker posts to the Expo push service. */
  expoPushSender?: (
    target: { endpoint: string },
    payload: { title: string; body: string; url: string; tag: string },
  ) => Promise<{ status: number; error?: string }>;
  /** Tests swap in a fake media download; the worker uses the provider's adapter. */
  mediaDownloader?: (
    provider: string,
    ctx: AdapterContext,
    mediaId: string,
    opts: { maxBytes: number },
  ) => Promise<{ bytes: Uint8Array; mime: string | null }>;
  /** Tests swap in a fake system mailer (release-note emails); the worker uses Resend from its environment. */
  systemMail?: (mail: { to: string; subject: string; text: string; html: string }) => Promise<void>;
  /** Tests swap in a fake warehouse destination; the worker uses BigQuery / S3 (or WAREHOUSE_SANDBOX_DIR). */
  warehouseWriter?: WarehouseWriterFactory;
}

export interface TaskContext {
  pool: Pool;
  log: Logger;
  enqueue: Enqueue;
  attempt: number;
  services: TaskServices;
}

export interface TaskDef<P> {
  name: string;
  queue: string;
  retries: number;
  /** Runs with the same key never overlap. */
  concurrencyKey?: (p: NoInfer<P>) => string;
  /** While a run with this key is queued or running, identical enqueues are dropped. */
  idempotencyKey?: (p: NoInfer<P>) => string;
  parse: (raw: unknown) => P;
  run: (p: NoInfer<P>, ctx: TaskContext) => Promise<void>;
}

export interface ScheduleContext {
  pool: Pool;
  log: Logger;
  enqueue: Enqueue;
  slot: Date;
}

export interface ScheduleDef {
  name: string;
  /** 5-field cron, read in `offsetMinutes` local time (330 = IST). */
  cron: string;
  offsetMinutes: number;
  /** After downtime, a missed slot still runs if it is at most this old. */
  catchUpMinutes: number;
  /**
   * Also run every this many seconds on each worker, without claiming a slot. Only for schedules
   * that just find work and enqueue it idempotently (for example webhooks waiting to be applied),
   * so a reply reaches the inbox in seconds instead of at the next minute.
   */
  pollEverySeconds?: number;
  run: (ctx: ScheduleContext) => Promise<void>;
}

export function defineTask<P>(t: TaskDef<P>): TaskDef<P> {
  if (!/^[a-z0-9-]{1,64}$/.test(t.name)) throw new Error(`task name ${t.name} must be kebab-case`);
  return t;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Payload parser for objects whose listed keys must all be uuids (and nothing else). */
export function uuidPayload<K extends string>(...keys: K[]): (raw: unknown) => Record<K, string> {
  return (raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('payload must be an object');
    const o = raw as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => !(keys as string[]).includes(k));
    if (extra.length) throw new Error(`unexpected payload keys: ${extra.join(', ')}`);
    for (const k of keys)
      if (typeof o[k] !== 'string' || !UUID_RE.test(o[k] as string))
        throw new Error(`payload.${k} must be a uuid`);
    return o as Record<K, string>;
  };
}
