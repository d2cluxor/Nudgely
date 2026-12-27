import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACTOR_TYPES,
  API_SCOPES,
  BILLING_CHANNELS,
  WORKSPACE_ROLES,
  WORKSPACE_STATUSES,
} from './index';

// Guards against the TypeScript constants drifting from the SQL in db/migrations.
const migration = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../db/migrations/${name}`, import.meta.url)), 'utf8');

function sqlEnum(sql: string, type: string): string[] {
  const m = new RegExp(`create type ${type} as enum \\(([^)]*)\\)`).exec(sql);
  if (!m?.[1]) throw new Error(`enum ${type} not found`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

describe('TS constants match the SQL schema', () => {
  const m001 = migration('001_extensions_and_tenancy.sql');

  it.each([
    ['workspace_role', WORKSPACE_ROLES],
    ['actor_type', ACTOR_TYPES],
    ['workspace_status', WORKSPACE_STATUSES],
    ['billing_channel', BILLING_CHANNELS],
  ] as const)('enum %s', (type, values) => {
    expect([...values]).toEqual(sqlEnum(m001, type));
  });

  it('API scopes match app.api_scopes() as last defined', () => {
    const dir = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
    const re = /function app\.api_scopes\(\)[\s\S]*?array\[([\s\S]*?)\]::text\[\]/;
    const latest = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => re.test(migration(f)))
      .at(-1)!;
    const body = re.exec(migration(latest));
    const sqlScopes = [...(body?.[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect([...API_SCOPES]).toEqual(sqlScopes);
  });
});
