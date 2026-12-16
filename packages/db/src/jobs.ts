import { withRole, type Pool } from './with-workspace';

/**
 * Cross-tenant work discovery for the worker (doc 04 §6 step 3, ADR-004). Each call runs as
 * app_user with no tenant GUC and goes through a SECURITY DEFINER sweep that returns ids only;
 * the task then opens withWorkspace() for each id it was handed.
 */
export async function dueSegments(pool: Pool, limit = 200): Promise<{ workspaceId: string; segmentId: string }[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_segment_id: string }>('select * from app.due_segments($1)', [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, segmentId: x.out_segment_id }));
  });
}

/** Open workspaces with at least one order, in id order after `after` (for paging). */
export async function workspacesWithOrders(pool: Pool, after: string | null, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select * from app.workspaces_with_orders($1, $2)', [after, limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/**
 * Claims one scheduled slot (e.g. "rfm-nightly" at 2026-12-17T21:00Z). True for exactly one
 * caller across all worker instances; works through transaction-mode poolers (no session locks).
 */
export async function claimScheduleSlot(pool: Pool, task: string, slot: Date): Promise<boolean> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ ok: boolean }>('select app.claim_schedule_slot($1, $2) as ok', [task, slot]);
    return r.rows[0]!.ok;
  });
}

/** Scheduled campaigns whose time has come. */
export async function dueCampaigns(pool: Pool, limit = 100): Promise<{ workspaceId: string; campaignId: string }[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_campaign_id: string }>('select * from app.due_campaigns($1)', [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, campaignId: x.out_campaign_id }));
  });
}

/** Runs still sending for running campaigns (picked up again after a worker restart). */
export async function activeCampaignRuns(pool: Pool, limit = 100): Promise<{ workspaceId: string; runId: string }[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_run_id: string }>('select * from app.active_campaign_runs($1)', [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, runId: x.out_run_id }));
  });
}
