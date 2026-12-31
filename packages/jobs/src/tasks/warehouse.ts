import { warehouseSandboxDir, warehouseWriterFor } from '@nudgely/adapters';
import type { WarehouseWriterFactory } from '@nudgely/core/ports';
import {
  benchmarkBrandsDue,
  benchmarkPeriodEnd,
  computeBrandBenchmarks,
  publishBenchmarks,
  runWarehouseExport,
  warehouseExportsDue,
} from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef, type TaskContext } from '../task';

/**
 * Data warehouse export and benchmarks (H4, migration 107).
 *
 * - `warehouse-export-run` copies one export's new and changed rows to BigQuery or S3 (or the
 *   local sandbox folder when WAREHOUSE_SANDBOX_DIR is set). Failures are recorded on the run and
 *   back off inside runWarehouseExport (5, 15, 45 min … 6 h), so the task itself never retries.
 *   A big backfill continues in follow-up runs a minute apart.
 * - `warehouse-exports-sweep` (every 5 minutes) queues exports that are due.
 * - `benchmarks-brand` works out one brand's last-30-day numbers (nightly 02:40 IST); the
 *   `benchmarks-publish` schedule (05:10 IST) groups them into k-anonymous cohorts.
 */

function writerFactory(ctx: TaskContext): WarehouseWriterFactory {
  return (
    ctx.services.warehouseWriter ??
    ((t) => warehouseWriterFor(t, { sandboxDir: warehouseSandboxDir() }))
  );
}

export const warehouseExportRun = defineTask<{ workspaceId: string; exportId: string }>({
  name: 'warehouse-export-run',
  queue: 'analytics',
  retries: 0,
  concurrencyKey: (p) => `warehouse:${p.exportId}`,
  idempotencyKey: (p) => `warehouse-export:${p.exportId}`,
  parse: uuidPayload('workspaceId', 'exportId'),
  async run(p, ctx) {
    if (!ctx.services.vault) {
      ctx.log('warn', 'warehouse export skipped: vault not configured', {
        workspaceId: p.workspaceId,
        exportId: p.exportId,
      });
      return;
    }
    const s = await runWarehouseExport(
      ctx.pool,
      ctx.services.vault,
      writerFactory(ctx),
      p.workspaceId,
      p.exportId,
    );
    if (s.status === 'skipped') return;
    const total = Object.values(s.rows).reduce((a, b) => a + b, 0);
    ctx.log(s.status === 'succeeded' ? 'info' : 'warn', 'warehouse export', {
      workspaceId: p.workspaceId,
      exportId: p.exportId,
      status: s.status,
      rows: total,
      files: s.files,
      failedTables: Object.keys(s.errors).length,
      alerted: s.alerted,
    });
    if (s.more) ctx.enqueue(warehouseExportRun, p, { delayMs: 60_000 });
  },
});

/** Every 5 minutes: exports due a run (scheduled, retry after back-off, or "run now"). */
export const warehouseExportsSweep: ScheduleDef = {
  name: 'warehouse-exports-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const d of await warehouseExportsDue(pool, 200)) enqueue(warehouseExportRun, d);
  },
};

export const benchmarksBrand = defineTask<{ workspaceId: string }>({
  name: 'benchmarks-brand',
  queue: 'analytics',
  retries: 1,
  concurrencyKey: (p) => `benchmarks:${p.workspaceId}`,
  idempotencyKey: (p) => `benchmarks-brand:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await computeBrandBenchmarks(pool, p.workspaceId, benchmarkPeriodEnd());
    if (r)
      log('debug', 'benchmarks computed', {
        workspaceId: p.workspaceId,
        sizeBand: r.sizeBand,
        metrics: r.rows.filter((x) => x.value !== null).length,
      });
  },
});

/** Nightly 02:40 IST: every contributing brand. */
export const benchmarksNightly: ScheduleDef = {
  name: 'benchmarks-nightly',
  cron: '40 2 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 2 * 60,
  async run({ pool, enqueue, log }) {
    const ids = await benchmarkBrandsDue(pool, 20_000);
    for (const workspaceId of ids) enqueue(benchmarksBrand, { workspaceId });
    log('info', 'benchmarks queued', { brands: ids.length });
  },
};

/** 05:10 IST: group yesterday's numbers into cohorts (at least 10 brands each). */
export const benchmarksPublish: ScheduleDef = {
  name: 'benchmarks-publish',
  cron: '10 5 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 6 * 60,
  async run({ pool, log }) {
    const period = benchmarkPeriodEnd();
    const groups = await publishBenchmarks(pool, period);
    log('info', 'benchmarks published', { period, groups });
  },
};
