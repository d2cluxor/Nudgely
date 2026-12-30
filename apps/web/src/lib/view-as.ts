import type { WorkspaceRole } from '@nudgely/core';

/**
 * Pure helpers for staff "view as brand" (migration 103). The database is the real wall (a write
 * guard trigger on every tenant table); these keep the web layer in step with it.
 */

/** Header the proxy sets to the page path, so view-as page views can be logged. */
export const PATH_HEADER = 'x-nudgely-path';

/**
 * The brand role a view-as session gets in the app's permission checks.
 * Read only → analyst: sees reports, campaigns, journeys and masked contacts, cannot send.
 * Make changes → admin: the database guard still blocks billing, credentials, keys, team,
 * exports, erasure and sending, and server actions in those areas refuse view-as outright.
 */
export function viewAsRole(effectiveMode: 'read' | 'write'): WorkspaceRole {
  return effectiveMode === 'write' ? 'admin' : 'analyst';
}

/** True when this request runs a server action (header from JS, or a no-JS form post). */
export function isActionRequest(h: { get(name: string): string | null }): boolean {
  if (h.get('next-action')) return true;
  const type = h.get('content-type') ?? '';
  return /multipart\/form-data|application\/x-www-form-urlencoded/i.test(type);
}

/** Whole minutes left (never below 0), rounded up so "ends in 1 min" shows until the end. */
export function minutesLeft(expiresAt: string | Date, now: number = Date.now()): number {
  const ms = new Date(expiresAt).getTime() - now;
  return ms <= 0 ? 0 : Math.ceil(ms / 60_000);
}

/** "Viewing as Ghee Co — read only — ends in 24 min". */
export function viewAsBannerText(
  brand: string,
  mode: 'read' | 'write',
  expiresAt: string | Date,
  now: number = Date.now(),
): string {
  const left = minutesLeft(expiresAt, now);
  const ends = left === 0 ? 'ending now' : `ends in ${left} min`;
  return `Viewing as ${brand} — ${mode === 'write' ? 'can make changes' : 'read only'} — ${ends}`;
}

export class ViewAsBlockedError extends Error {
  constructor(message = 'Not available while Nudgely support is viewing this brand.') {
    super(message);
    this.name = 'ViewAsBlocked';
  }
}
