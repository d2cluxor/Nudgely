import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { reportError } from '@nudgely/core/alerts';
import { keyProviderFromEnv } from '@nudgely/crypto';
import { CredentialVault, IdentityHasher, createPool } from '@nudgely/db';
import {
  ALL_SCHEDULES,
  ALL_TASKS,
  DEFAULT_QUEUES,
  LocalRunner,
  consoleLogger,
  type Logger,
} from '@nudgely/jobs';
import { readConfig } from './config';

/**
 * Background worker: runs the scheduled sweeps and recompute tasks in @nudgely/jobs with the
 * in-process LocalRunner. One container is enough in P1; more can run side by side because each
 * schedule slot is claimed in Postgres by exactly one instance.
 *
 * Connects as a login role granted app_user (doc 05 §7); every query still goes through
 * withWorkspace()/withRole(), so RLS applies exactly as in the web app.
 */
// Local runs: read apps/worker/.env.local (written by `pnpm setup:local`). Variables already set in
// the environment win, so production settings are never overridden by a stray file.
const envFile = resolve(process.cwd(), '.env.local');
if (existsSync(envFile)) {
  for (const [k, v] of Object.entries(parseEnv(readFileSync(envFile, 'utf8')))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const config = readConfig(process.env);
// Errors (a task that failed for good, a schedule that failed) also go to ALERT_WEBHOOK_URL.
const log: Logger = (level, msg, fields) => {
  consoleLogger(level, msg, fields);
  if (level === 'error') reportError({ source: 'worker', title: msg, detail: fields });
};
process.on('unhandledRejection', (err) =>
  log('error', 'unhandled rejection', {
    error: String(err instanceof Error ? err.message : err).slice(0, 200),
  }),
);
const pool = createPool(config.databaseUrl, config.poolSize);
pool.on('error', (err) =>
  log('error', 'idle db client error', { error: err.message.slice(0, 200) }),
);

// Contact matching hashes phone/email with the workspace key, so the Shopify normaliser needs keys.
const keys = keyProviderFromEnv(process.env);
const hasher = new IdentityHasher(keys);
const vault = new CredentialVault(keys);

const runner = new LocalRunner({
  pool,
  services: { hasher, vault },
  tasks: ALL_TASKS,
  schedules: ALL_SCHEDULES,
  queues: { ...DEFAULT_QUEUES, ...config.queues },
  log,
});
runner.start();

// Liveness/readiness for the container platform: 200 while the schedule loop is ticking.
const health = config.healthPort
  ? createServer((req, res) => {
      if (req.url !== '/health') {
        res.writeHead(404).end();
        return;
      }
      const s = runner.stats();
      const stale = !s.lastTickAt || Date.now() - Date.parse(s.lastTickAt) > 120_000;
      res
        .writeHead(stale ? 503 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: stale ? 'stale' : 'ok', service: 'worker', ...s }));
    }).listen(config.healthPort, '0.0.0.0', () =>
      log('info', 'health endpoint listening', { port: config.healthPort }),
    )
  : null;

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'shutting down', { signal });
  health?.close();
  await runner.stop(config.shutdownTimeoutMs);
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) =>
  log('error', 'unhandled rejection', { error: String(err).slice(0, 300) }),
);
