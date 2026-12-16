import 'server-only';
import { createPool, type Pool } from '@nudgely/db';

// Two pools, two database roles (doc 10 §7.2):
//  - app pool:  login role in app_user  → every query through withWorkspace()/withUser() under RLS
//  - auth pool: login role in app_auth  → Better Auth only (users + auth_* tables, no tenant data)
// In local dev both may point at the same superuser URL; withWorkspace() still switches to app_user.
const globalPools = globalThis as unknown as { __nudgelyAppPool?: Pool; __nudgelyAuthPool?: Pool };

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export function appPool(): Pool {
  globalPools.__nudgelyAppPool ??= createPool(required('DATABASE_URL'));
  return globalPools.__nudgelyAppPool;
}

export function authPool(): Pool {
  globalPools.__nudgelyAuthPool ??= createPool(
    process.env.AUTH_DATABASE_URL ?? required('DATABASE_URL'),
    5,
  );
  return globalPools.__nudgelyAuthPool;
}
