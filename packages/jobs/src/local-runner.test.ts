import { describe, expect, it } from 'vitest';
import type { Pool } from '@nudgely/db';
import { LocalRunner } from './local-runner';
import { defineTask, uuidPayload, type Logger, type ScheduleDef } from './task';

const pool = {} as Pool;
const quiet: Logger = () => undefined;
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('LocalRunner', () => {
  it('respects queue limits and per-key serial order, and drops duplicate enqueues', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const t = defineTask<{ id: string; n: string }>({
      name: 'work',
      queue: 'q',
      retries: 0,
      concurrencyKey: (p) => p.id,
      idempotencyKey: (p) => `${p.id}:${p.n}`,
      parse: (raw) => raw as { id: string; n: string },
      async run(p) {
        active++;
        peak = Math.max(peak, active);
        order.push(`${p.id.slice(-1)}${p.n}`);
        await sleep(20);
        active--;
      },
    });
    const r = new LocalRunner({ pool, tasks: [t], queues: { q: 2 }, log: quiet });
    r.enqueue(t, { id: A, n: '1' });
    r.enqueue(t, { id: A, n: '1' }); // duplicate while pending
    r.enqueue(t, { id: A, n: '2' });
    r.enqueue(t, { id: B, n: '1' });
    r.enqueue(t, { id: B, n: '2' });
    await r.drain();
    expect(order.sort()).toEqual(['11', '12', '21', '22']);
    expect(peak).toBe(2); // two keys in parallel, never the same key twice
    expect(r.stats()).toMatchObject({ completed: 4, failed: 0 });
  });

  it('retries with backoff, then gives up', async () => {
    let calls = 0;
    const flaky = defineTask<{ workspaceId: string }>({
      name: 'flaky',
      queue: 'q',
      retries: 2,
      parse: uuidPayload('workspaceId'),
      async run() {
        calls++;
        if (calls < 3) throw new Error('db blip');
      },
    });
    const broken = defineTask<{ workspaceId: string }>({
      name: 'broken',
      queue: 'q',
      retries: 1,
      parse: uuidPayload('workspaceId'),
      run: () => Promise.reject(new Error('nope')),
    });
    const lines: string[] = [];
    const r = new LocalRunner({
      pool,
      tasks: [flaky, broken],
      log: (l, m) => lines.push(`${l}:${m}`),
      backoffMs: () => 5,
    });
    r.enqueue(flaky, { workspaceId: A });
    r.enqueue(broken, { workspaceId: A });
    await r.drain();
    expect(calls).toBe(3);
    expect(r.stats()).toMatchObject({ completed: 1, failed: 1, retried: 3 });
    expect(lines.filter((l) => l === 'error:task failed')).toHaveLength(1);
  });

  it('rejects bad payloads at enqueue', () => {
    const t = defineTask<{ workspaceId: string }>({
      name: 'ids',
      queue: 'q',
      retries: 0,
      parse: uuidPayload('workspaceId'),
      run: async () => undefined,
    });
    const r = new LocalRunner({ pool, tasks: [t], log: quiet });
    expect(() => r.enqueue(t, { workspaceId: 'x' })).toThrow(/uuid/);
    expect(() => r.enqueue(t, { workspaceId: A, phone: '+91' } as never)).toThrow(
      /unexpected payload keys: phone/,
    );
  });

  it('runs each schedule slot once, only when claimed, and skips slots too old to catch up', async () => {
    let now = Date.parse('2026-12-16T10:07:00Z');
    const ran: string[] = [];
    const claimed = new Set<string>();
    const sched = (name: string, cron: string, catchUpMinutes: number): ScheduleDef => ({
      name,
      cron,
      offsetMinutes: 0,
      catchUpMinutes,
      run: async ({ slot }) => void ran.push(`${name}@${slot.toISOString().slice(11, 16)}`),
    });
    const r = new LocalRunner({
      pool,
      tasks: [],
      schedules: [sched('five', '*/5 * * * *', 10), sched('daily', '0 3 * * *', 60)],
      log: quiet,
      now: () => now,
      claim: async (task, slot) => {
        const k = `${task}@${slot.toISOString()}`;
        if (claimed.has(k)) return false;
        claimed.add(k);
        return true;
      },
    });
    await r.tick();
    await r.tick(); // same slot: nothing new
    now += 4 * 60_000; // 10:11
    await r.tick();
    expect(ran).toEqual(['five@10:05', 'five@10:10']); // daily 03:00 is 7 h old: skipped
    claimed.add('five@2026-12-16T10:15:00.000Z'); // another worker took it
    now += 5 * 60_000;
    await r.tick();
    expect(ran).toHaveLength(2);
  });

  it('polls schedules that ask for it every few seconds, without claiming a slot', async () => {
    let polls = 0;
    const r = new LocalRunner({
      pool,
      tasks: [],
      schedules: [
        {
          name: 'fast',
          cron: '0 3 * * *',
          offsetMinutes: 0,
          catchUpMinutes: 0,
          pollEverySeconds: 1,
          run: async () => void polls++,
        },
      ],
      log: quiet,
      claim: async () => false, // no slot is ever claimed: only the poll can run it
    });
    r.start();
    await sleep(2300);
    await r.stop(100);
    expect(polls).toBeGreaterThanOrEqual(2);
  });
});
