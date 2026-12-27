// PM2 process file for one Ubuntu server (docs/DEPLOY.md). Run from the repository root:
//   pm2 start deploy/ecosystem.config.cjs && pm2 save
// Each app reads its own apps/<name>/.env.local (written by `pnpm setup:local -- --production`).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- PM2 reads CommonJS
const path = require('node:path');
const root = path.resolve(__dirname, '..');

// The running commit tags every error sent to error tracking (SENTRY_DSN), so a bug can be
// matched to the release that introduced it. `pm2 reload` after update.sh picks up the new one.
function release() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- PM2 reads CommonJS
    return require('node:child_process')
      .execSync('git rev-parse --short=12 HEAD', { cwd: root })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

const common = {
  env: { NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', APP_RELEASE: release() },
  max_memory_restart: '1G',
  kill_timeout: 30_000, // lets the worker finish running jobs on restart
  time: true,
  merge_logs: true,
};

module.exports = {
  apps: [
    {
      ...common,
      name: 'nudgely-web',
      cwd: path.join(root, 'apps/web'),
      script: 'node_modules/next/dist/bin/next',
      args: 'start --port 3000 --hostname 127.0.0.1',
    },
    {
      ...common,
      name: 'nudgely-ingress',
      cwd: path.join(root, 'apps/ingress'),
      script: 'node_modules/next/dist/bin/next',
      args: 'start --port 3001 --hostname 127.0.0.1',
    },
    {
      ...common,
      name: 'nudgely-worker',
      cwd: path.join(root, 'apps/worker'),
      script: 'dist/main.cjs',
      // One worker is enough at launch. More can run side by side: each schedule slot is claimed
      // in Postgres by one instance.
      instances: 1,
    },
  ],
};
