import { claimScheduleSlot, type Pool } from '@nudgely/db';
import { parseCron, previousSlot, type Cron } from './cron';
import type { AnyTask, EnqueueOptions, Logger, ScheduleDef, TaskDef, TaskServices } from './task';

/**
 * In-process job runner for local development, tests and a single always-on worker container.
 * It implements the parts of doc 04 §7 the tasks rely on: queues with concurrency limits,
 * per-key serial execution, idempotent enqueue while a run is pending, retries with exponential
 * backoff, and cron schedules that only one worker instance runs per slot (claimScheduleSlot).
 *
 * Jobs live in memory: on restart, queued work is lost and rediscovered by the next sweep. That
 * is acceptable because every task here is a recompute that sweeps find again; tasks that must
 * not be lost (sends, webhooks) keep their state in Postgres tables (doc 04 §6) and are not
 * queued here.
 */
interface Job {
  seq: number;
  task: AnyTask;
  payload: unknown;
  key: string | null;
  concurrencyKey: string | null;
  attempt: number;
  runAt: number;
}

export interface LocalRunnerOptions {
  pool: Pool;
  tasks: AnyTask[];
  schedules?: ScheduleDef[];
  /** Concurrency per queue; queues not listed get 1. */
  queues?: Record<string, number>;
  log?: Logger;
  now?: () => number;
  /** Schedule check interval (default 30 s). */
  tickMs?: number;
  backoffMs?: (attempt: number) => number;
  claim?: (task: string, slot: Date) => Promise<boolean>;
  services?: TaskServices;
}

export interface RunnerStats {
  queued: number;
  running: number;
  completed: number;
  failed: number;
  retried: number;
  lastTickAt: string | null;
  schedules: Record<string, string | null>;
}

const defaultBackoff = (attempt: number) =>
  Math.min(5 * 60_000, 1000 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4);

export const consoleLogger: Logger = (level, msg, fields) => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields });
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
};

export class LocalRunner {
  private readonly pool: Pool;
  private readonly tasks = new Map<string, AnyTask>();
  private readonly schedules: { def: ScheduleDef; cron: Cron; last: number }[];
  private readonly queues: Record<string, number>;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly backoff: (attempt: number) => number;
  private readonly claim: (task: string, slot: Date) => Promise<boolean>;
  private readonly services: TaskServices;

  private queue: Job[] = [];
  private running = new Map<number, Job>();
  private runningPerQueue = new Map<string, number>();
  private pendingKeys = new Set<string>();
  private busyConcurrencyKeys = new Set<string>();
  private seq = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private wake: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private ticking: Promise<void> | null = null;
  private idleWaiters: (() => void)[] = [];
  private counters = { completed: 0, failed: 0, retried: 0 };
  private lastTickAt: number | null = null;

  constructor(opts: LocalRunnerOptions) {
    this.pool = opts.pool;
    for (const t of opts.tasks) {
      if (this.tasks.has(t.name)) throw new Error(`duplicate task ${t.name}`);
      this.tasks.set(t.name, t);
    }
    this.schedules = (opts.schedules ?? []).map((def) => ({
      def,
      cron: parseCron(def.cron),
      last: 0,
    }));
    this.queues = opts.queues ?? {};
    this.log = opts.log ?? consoleLogger;
    this.now = opts.now ?? Date.now;
    this.tickMs = opts.tickMs ?? 30_000;
    this.backoff = opts.backoffMs ?? defaultBackoff;
    this.claim = opts.claim ?? ((task, slot) => claimScheduleSlot(this.pool, task, slot));
    this.services = opts.services ?? {};
  }

  /** Queue a run. Payloads are re-parsed here, as a hosted runtime would on receipt. */
  enqueue = <P>(task: TaskDef<P>, payload: P, opts: EnqueueOptions = {}): void => {
    if (this.stopping) return;
    if (this.tasks.get(task.name) !== task) throw new Error(`task ${task.name} is not registered`);
    const parsed = task.parse(payload);
    const key = task.idempotencyKey?.(parsed) ?? null;
    if (key && this.pendingKeys.has(key)) return;
    if (key) this.pendingKeys.add(key);
    this.queue.push({
      seq: ++this.seq,
      task,
      payload: parsed,
      key,
      concurrencyKey: task.concurrencyKey ? `${task.name}:${task.concurrencyKey(parsed)}` : null,
      attempt: 1,
      runAt: this.now() + (opts.delayMs ?? 0),
    });
    this.pump();
  };

  start(): void {
    this.stopping = false;
    void this.tick();
    this.timers.push(setInterval(() => void this.tick(), this.tickMs));
    this.timers.push(setInterval(() => this.pump(), 1000));
    for (const s of this.schedules) {
      const every = s.def.pollEverySeconds;
      if (!every || every < 1) continue;
      let busy = false;
      this.timers.push(
        setInterval(() => {
          if (busy || this.stopping) return;
          busy = true;
          s.def
            .run({
              pool: this.pool,
              log: this.log,
              enqueue: this.enqueue,
              slot: new Date(this.now()),
            })
            .catch((err) =>
              this.log('warn', 'schedule poll failed', {
                schedule: s.def.name,
                error: errText(err),
              }),
            )
            .finally(() => (busy = false));
        }, every * 1000),
      );
    }
    this.log('info', 'runner started', {
      tasks: this.tasks.size,
      schedules: this.schedules.length,
    });
  }

  /** Stop scheduling, drop queued work, and wait (up to timeoutMs) for running jobs. */
  async stop(timeoutMs = 30_000): Promise<void> {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.wake) clearTimeout(this.wake);
    const dropped = this.queue.length;
    this.queue = [];
    this.pendingKeys = new Set(
      [...this.running.values()].map((j) => j.key).filter((k): k is string => !!k),
    );
    await this.ticking;
    const done = this.drain();
    const timeout = new Promise<'timeout'>((r) =>
      setTimeout(() => r('timeout'), timeoutMs).unref?.(),
    );
    const result = await Promise.race([done.then(() => 'ok' as const), timeout]);
    this.log(result === 'ok' ? 'info' : 'warn', 'runner stopped', {
      dropped,
      stillRunning: this.running.size,
    });
  }

  /** Resolves when nothing is queued or running. */
  drain(): Promise<void> {
    if (!this.queue.length && !this.running.size) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** Check schedules once (also called by the interval). */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick().finally(() => (this.ticking = null));
    return this.ticking;
  }

  stats(): RunnerStats {
    return {
      queued: this.queue.length,
      running: this.running.size,
      ...this.counters,
      lastTickAt: this.lastTickAt ? new Date(this.lastTickAt).toISOString() : null,
      schedules: Object.fromEntries(
        this.schedules.map((s) => [s.def.name, s.last ? new Date(s.last).toISOString() : null]),
      ),
    };
  }

  private async runTick(): Promise<void> {
    const now = this.now();
    this.lastTickAt = now;
    for (const s of this.schedules) {
      if (this.stopping) return;
      const slot = previousSlot(s.cron, new Date(now), s.def.offsetMinutes);
      if (!slot || slot.getTime() <= s.last) continue;
      s.last = slot.getTime();
      if (now - slot.getTime() > s.def.catchUpMinutes * 60_000) continue; // too old to catch up
      try {
        if (!(await this.claim(s.def.name, slot))) continue; // another worker has it
        await s.def.run({ pool: this.pool, log: this.log, enqueue: this.enqueue, slot });
      } catch (err) {
        this.log('error', 'schedule failed', {
          schedule: s.def.name,
          slot: slot.toISOString(),
          error: errText(err),
        });
      }
    }
  }

  private pump(): void {
    if (this.wake) {
      clearTimeout(this.wake);
      this.wake = null;
    }
    const now = this.now();
    let nextAt = Infinity;
    this.queue.sort((a, b) => a.runAt - b.runAt || a.seq - b.seq);
    for (const job of [...this.queue]) {
      if (job.runAt > now) {
        nextAt = Math.min(nextAt, job.runAt);
        continue;
      }
      const inQueue = this.runningPerQueue.get(job.task.queue) ?? 0;
      if (inQueue >= (this.queues[job.task.queue] ?? 1)) continue;
      if (job.concurrencyKey && this.busyConcurrencyKeys.has(job.concurrencyKey)) continue;
      this.queue.splice(this.queue.indexOf(job), 1);
      this.startJob(job);
    }
    if (nextAt < Infinity && !this.stopping)
      this.wake = setTimeout(() => this.pump(), Math.max(10, nextAt - now));
    this.checkIdle();
  }

  private startJob(job: Job): void {
    this.running.set(job.seq, job);
    this.runningPerQueue.set(job.task.queue, (this.runningPerQueue.get(job.task.queue) ?? 0) + 1);
    if (job.concurrencyKey) this.busyConcurrencyKeys.add(job.concurrencyKey);
    const started = this.now();
    job.task
      .run(job.payload, {
        pool: this.pool,
        log: this.log,
        enqueue: this.enqueue,
        attempt: job.attempt,
        services: this.services,
      })
      .then(
        () => {
          this.counters.completed++;
          this.finish(job, null);
        },
        (err: unknown) => {
          const retry = job.attempt <= job.task.retries && !this.stopping;
          this.log(retry ? 'warn' : 'error', retry ? 'task failed, will retry' : 'task failed', {
            task: job.task.name,
            attempt: job.attempt,
            ms: this.now() - started,
            error: errText(err),
          });
          if (!retry) this.counters.failed++;
          this.finish(job, retry ? this.now() + this.backoff(job.attempt) : null);
        },
      );
  }

  private finish(job: Job, retryAt: number | null): void {
    this.running.delete(job.seq);
    this.runningPerQueue.set(job.task.queue, (this.runningPerQueue.get(job.task.queue) ?? 1) - 1);
    if (job.concurrencyKey) this.busyConcurrencyKeys.delete(job.concurrencyKey);
    if (retryAt !== null) {
      this.counters.retried++;
      this.queue.push({ ...job, attempt: job.attempt + 1, runAt: retryAt });
    } else if (job.key) {
      this.pendingKeys.delete(job.key);
    }
    this.pump();
  }

  private checkIdle(): void {
    if (this.queue.length || this.running.size) return;
    const w = this.idleWaiters;
    this.idleWaiters = [];
    for (const r of w) r();
  }
}

/** Error text for logs: message only, truncated; stack traces stay out of structured logs. */
function errText(err: unknown): string {
  const m = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return m.slice(0, 300);
}
