import {
  SupportError,
  cleanIncident,
  overallStatus,
  statusComponents,
  type ComponentStatus,
  type IncidentInput,
  type IncidentStatus,
  type StatusComponent,
  type StatusSignals,
} from '@nudgely/core';
import { withRole, withUser, type Pool } from './with-workspace';

/**
 * The public status page (F4, migration 092): one status per part of the service from the same
 * health numbers as /api/health/ready (counts only, no brand data), made worse by any open
 * incident staff posted in the console. Staff (owner, developer, support) post incidents and
 * updates; every staff level reads them.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StatusIncident {
  id: string;
  title: string;
  status: IncidentStatus;
  impact: 'degraded' | 'outage';
  components: StatusComponent[];
  startedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
  updates: Array<{ status: IncidentStatus; body: string; at: string }>;
}

export interface PublicStatus {
  overall: ComponentStatus;
  components: Record<StatusComponent, ComponentStatus>;
  incidents: StatusIncident[];
  checkedAt: string;
}

/** Built for the public page; if the database does not answer, everything reads as down. */
export async function publicStatus(pool: Pool, now = new Date()): Promise<PublicStatus> {
  const r = await withRole(pool, 'app_user', async (db) =>
    (await db.query<{ v: { signals: StatusSignals; incidents: StatusIncident[] } }>('select app.status_public() as v')).rows[0]!.v,
  ).catch(() => null);
  const signals = r?.signals ?? null;
  const incidents = r?.incidents ?? [];
  const components = statusComponents(signals, incidents);
  return { overall: overallStatus(components), components, incidents, checkedAt: now.toISOString() };
}

/** Open incidents for the dashboard banner (never throws). */
export async function openStatusIncidents(pool: Pool): Promise<Array<Pick<StatusIncident, 'id' | 'title' | 'status' | 'impact' | 'components'>>> {
  try {
    return await withRole(pool, 'app_user', async (db) => (await db.query<{ v: StatusIncident[] }>('select app.status_open_incidents() as v')).rows[0]!.v);
  } catch {
    return [];
  }
}

async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params])).rows[0]!.v);
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed') throw new SupportError('forbidden', 'You do not have access to that.');
    if (code === 'P0002') throw new SupportError('not_found', 'Incident not found.');
    if (code === '23514' || code === '22P02' || code === '23502') throw new SupportError('invalid', 'Some details are missing or not valid.');
    throw err;
  }
}

export function listStatusIncidents(pool: Pool, userId: string): Promise<StatusIncident[]> {
  return staffCall(pool, userId, 'app.si_console($1)', []);
}

export async function createStatusIncident(pool: Pool, userId: string, input: IncidentInput): Promise<string> {
  return staffCall(pool, userId, 'app.si_create($1, $2)', [JSON.stringify(cleanIncident(input))]);
}

/** A new update; it also moves the incident to the update's status. */
export async function updateStatusIncident(pool: Pool, userId: string, id: string, input: Omit<IncidentInput, 'title'> & { title?: string }): Promise<IncidentStatus> {
  if (!UUID_RE.test(id)) throw new SupportError('not_found', 'Incident not found.');
  const c = cleanIncident({ title: input.title ?? 'Update', ...input, components: input.components?.length ? input.components : ['web'] });
  return staffCall(pool, userId, 'app.si_update($1, $2, $3)', [
    id,
    JSON.stringify({ status: c.status, body: c.body, impact: input.impact ? c.impact : null, components: input.components?.length ? c.components : null }),
  ]);
}
