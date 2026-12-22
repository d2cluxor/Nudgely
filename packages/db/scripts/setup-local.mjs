#!/usr/bin/env node
/**
 * One-command local setup. Works on Windows, macOS and Linux (no psql needed).
 *
 *   pnpm setup:local                       # uses postgres@localhost:5432, password from PGPASSWORD
 *   pnpm setup:local -- postgres://postgres:secret@localhost:5432/postgres
 *   pnpm setup:local -- --force            # rewrite the settings files and reset the app passwords
 *
 * It creates the database (default "nudgely", or NUDGELY_DB), applies every migration and the seed
 * (all files are safe to re-run), creates the three login roles the apps connect as, and writes
 * apps/web/.env.local, apps/ingress/.env.local and apps/worker/.env.local with fresh secrets.
 * Settings files that already exist are left alone unless --force is given.
 *
 * `pnpm db:migrate` runs only the migration + seed part, against DATABASE_ADMIN_URL or the same
 * argument. Use it after pulling new code.
 *
 * On a server (docs/DEPLOY.md):
 *   pnpm setup:local -- --production --app-url=https://app.example.com --link-url=https://go.example.com
 * writes production settings instead: your two addresses, no sandbox channel, and placeholders for
 * the keys you add (email, Meta, Shopify, alerts, legal details). Files are readable by you only.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const force = args.includes('--force');
const migrateOnly = args.includes('--migrate-only');
const production = args.includes('--production');
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const appUrl = (flag('app-url') || 'http://localhost:3000').replace(/\/+$/, '');
const linkUrl = (flag('link-url') || 'http://localhost:3001').replace(/\/+$/, '');
if (production && (!/^https:\/\//.test(appUrl) || !/^https:\/\//.test(linkUrl))) {
  console.error('--production needs --app-url=https://... and --link-url=https://... (two subdomains).');
  process.exit(1);
}
const urlArg = args.find((a) => !a.startsWith('--'));
const adminUrl =
  urlArg || process.env.DATABASE_ADMIN_URL || 'postgres://postgres@localhost:5432/postgres';
const dbName = process.env.NUDGELY_DB || 'nudgely';

const ROLES = [
  { login: 'nudgely_app', group: 'app_user' },
  { login: 'nudgely_auth', group: 'app_auth' },
  { login: 'nudgely_ingress', group: 'app_ingress' },
];
const ENV_FILES = {
  web: join(ROOT, 'apps/web/.env.local'),
  ingress: join(ROOT, 'apps/ingress/.env.local'),
  worker: join(ROOT, 'apps/worker/.env.local'),
};

function withDatabase(url, db) {
  const u = new URL(url);
  u.pathname = '/' + db;
  return u;
}

async function connect(url) {
  const client = new pg.Client({ connectionString: url.toString() });
  try {
    await client.connect();
  } catch (err) {
    const u = new URL(url);
    console.error(`\nCould not connect to Postgres at ${u.hostname}:${u.port || 5432} as "${u.username}".`);
    console.error(`  ${err.message}`);
    console.error('Check that PostgreSQL 16 is running and the password is right. Either set it first:');
    console.error('  PowerShell:  $env:PGPASSWORD="your-postgres-password"');
    console.error('  bash:        export PGPASSWORD=your-postgres-password');
    console.error('or pass a full address: pnpm setup:local -- postgres://postgres:PASSWORD@localhost:5432/postgres\n');
    process.exit(1);
  }
  return client;
}

async function ensureDatabase() {
  const admin = await connect(adminUrl);
  const { rows } = await admin.query('select current_setting($1)::int as v', ['server_version_num']);
  if (rows[0].v < 160000) {
    console.warn(`Warning: PostgreSQL ${Math.floor(rows[0].v / 10000)} found; Nudgely is built for 16.`);
  }
  const exists = await admin.query('select 1 from pg_database where datname = $1', [dbName]);
  if (exists.rowCount === 0) {
    await admin.query(`create database "${dbName.replace(/"/g, '""')}"`);
    console.log(`Created database ${dbName}`);
  } else {
    console.log(`Database ${dbName} already exists`);
  }
  await admin.end();
}

async function migrate(client) {
  const dir = join(ROOT, 'db/migrations');
  const files = readdirSync(dir)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort()
    .map((f) => join(dir, f));
  files.push(join(ROOT, 'db/seed/001_seed.sql'));
  await client.query("set client_min_messages = 'warning'");
  for (const file of files) {
    try {
      // A multi-statement query runs as one transaction, but psql runs a file statement by
      // statement. Some files add enum values before their begin; (they must be committed before
      // use), so send what comes before the first begin; line on its own.
      const sql = readFileSync(file, 'utf8');
      const at = sql.search(/^begin;\s*$/im);
      if (at > 0 && sql.slice(0, at).replace(/--.*$/gm, '').trim()) {
        await client.query(sql.slice(0, at));
        await client.query(sql.slice(at));
      } else {
        await client.query(sql);
      }
    } catch (err) {
      console.error(`\nFailed in ${file.slice(ROOT.length + 1)}: ${err.message}`);
      process.exit(1);
    }
  }
  console.log(`Applied ${files.length - 1} migrations and the seed`);
}

const secret = (n = 32) => randomBytes(n).toString('base64');
const password = () => randomBytes(18).toString('hex');

async function setRoles(client) {
  const pw = {};
  for (const r of ROLES) {
    pw[r.login] = password();
    const exists = await client.query('select 1 from pg_roles where rolname = $1', [r.login]);
    // Role names are constants and the password is hex, so plain interpolation is safe here.
    await client.query(
      exists.rowCount === 0
        ? `create role ${r.login} login password '${pw[r.login]}'`
        : `alter role ${r.login} login password '${pw[r.login]}'`,
    );
    await client.query(`grant ${r.group} to ${r.login}`);
  }
  console.log(`Login roles ready: ${ROLES.map((r) => r.login).join(', ')}`);
  return pw;
}

function writeEnvFiles(pw) {
  const u = new URL(adminUrl);
  const host = `${u.hostname}:${u.port || 5432}`;
  const db = (login) => `postgres://${login}:${pw[login]}@${host}/${dbName}`;
  const kek = secret();
  const header = production
    ? '# Written by pnpm setup:local --production. Secrets: keep this file private (chmod 600) and\n' +
      '# back it up somewhere safe. LOCAL_KEK_BASE64 decrypts every stored token: losing it means\n' +
      '# reconnecting WhatsApp, Shopify and Razorpay for every workspace.\n'
    : '# Written by pnpm setup:local. Local development only; never use these values in production.\n';
  const lines = (obj, extra = '') =>
    header +
    Object.entries(obj)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') +
    '\n' +
    (production ? extra : '');
  const write = (file, text) => writeFileSync(file, text, { mode: 0o600 });
  const shared = production
    ? '\n# Error alerts to Slack or Discord (an https incoming-webhook URL)\nALERT_WEBHOOK_URL=\nAPP_ENV=production\n'
    : '';
  write(
    ENV_FILES.web,
    lines(
      {
        DATABASE_URL: db('nudgely_app'),
        AUTH_DATABASE_URL: db('nudgely_auth'),
        BETTER_AUTH_SECRET: secret(),
        BETTER_AUTH_URL: appUrl,
        LOCAL_KEK_BASE64: kek,
        ALLOW_LOCAL_KEK: '1',
        API_KEY_PEPPER_BASE64: secret(),
        ...(production ? { INGRESS_PUBLIC_URL: linkUrl } : { ENABLE_SANDBOX_CHANNEL: '1' }),
        LINK_BASE_URL: linkUrl,
      },
      shared +
        '\n# System email (sign-up verification, password reset, invitations): required in production\n' +
        'RESEND_API_KEY=\nMAIL_FROM=Nudgely <no-reply@yourdomain.com>\n' +
        '\n# Optional: Google sign-in\nGOOGLE_CLIENT_ID=\nGOOGLE_CLIENT_SECRET=\n' +
        '\n# Meta (WhatsApp) and Shopify apps: see .env.example for what each one is\n' +
        'META_APP_ID=\nMETA_APP_SECRET=\nMETA_WEBHOOK_VERIFY_TOKEN=\nSHOPIFY_API_KEY=\nSHOPIFY_API_SECRET=\n' +
        '\n# Optional: Claude writes the AI assistant replies\nANTHROPIC_API_KEY=\n' +
        '\n# Your own email: the first time you sign up and open /admin you become the platform owner\n' +
        'PLATFORM_OWNER_EMAILS=\n' +
        '\n# Shown on /privacy, /terms and /refund-policy\n' +
        'LEGAL_BUSINESS_NAME=\nLEGAL_CONTACT_EMAIL=\nLEGAL_ADDRESS=\nLEGAL_GRIEVANCE_OFFICER=\n',
    ),
  );
  write(
    ENV_FILES.ingress,
    lines(
      {
        INGRESS_DATABASE_URL: db('nudgely_ingress'),
        SHOPIFY_API_SECRET: production ? '' : 'local-test-secret',
      },
      shared + '\n# Same values as the web app\nMETA_APP_SECRET=\nMETA_WEBHOOK_VERIFY_TOKEN=\n',
    ),
  );
  write(
    ENV_FILES.worker,
    lines(
      {
        DATABASE_URL_WORKER: db('nudgely_app'),
        LOCAL_KEK_BASE64: kek,
        ALLOW_LOCAL_KEK: '1',
        LINK_BASE_URL: linkUrl,
        WORKER_HEALTH_PORT: '3002',
      },
      shared +
        '\n# Same values as the web app\nMETA_APP_ID=\nMETA_APP_SECRET=\nSHOPIFY_API_KEY=\nSHOPIFY_API_SECRET=\nANTHROPIC_API_KEY=\n',
    ),
  );
  console.log('Wrote apps/web/.env.local, apps/ingress/.env.local, apps/worker/.env.local');
}

if (!migrateOnly) await ensureDatabase();
const client = await connect(withDatabase(adminUrl, dbName));
await migrate(client);
if (!migrateOnly) {
  const present = Object.values(ENV_FILES).filter((f) => existsSync(f));
  if (present.length > 0 && !force) {
    console.log(
      'Settings files already exist, so logins and settings were left as they are.\n' +
        'Run "pnpm setup:local -- --force" to make fresh ones.',
    );
  } else {
    writeEnvFiles(await setRoles(client));
  }
}
await client.end();
console.log(
  migrateOnly
    ? 'Done.'
    : production
      ? '\nDone. Fill in the empty settings in apps/*/.env.local, then build and start (docs/DEPLOY.md).'
      : '\nDone. Start everything with:  pnpm dev\nThen open http://localhost:3000',
);
