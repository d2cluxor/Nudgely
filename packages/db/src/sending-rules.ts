import { assertCan, quietMinutes, sendingRuleProblems, type SendingRules, type WorkspaceRole } from '@nudgely/core';
import { messagingPolicies } from './campaigns';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Sending rules (FR-WS-010, doc 07 §9): marketing quiet hours and how many marketing messages
 * one customer can get a day and a week. Stored in `messaging_policies` (other keys there, such
 * as the email limits and confirmation replies, are kept). The audit trigger on the table
 * records every change.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export class SendingRulesError extends Error {
  constructor(
    public readonly code: 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'SendingRulesError';
  }
}

export interface SendingRulesView extends SendingRules {
  /** Hours of quiet a day, for the page. */
  quietHoursLength: number;
  updatedAt: Date | null;
  /** Marketing messages held back by these rules in the last 7 days. */
  heldBack: { frequencyCap: number; quietHoursExpired: number };
}

export async function getSendingRules(pool: Pool, actor: Actor): Promise<SendingRulesView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const pol = await messagingPolicies(db);
    const u = await db.query<{ updated_at: Date }>(`select updated_at from messaging_policies limit 1`);
    // Campaign skips are messages; journey skips are step runs (no message is made).
    const h = await db.query<{ cap: number; late: number }>(
      `select (select count(*) from messages where status = 'skipped' and skip_reason = 'frequency_cap'
                 and created_at > now() - interval '7 days')
            + (select count(*) from journey_step_runs where status = 'skipped' and outcome = 'skipped_frequency_cap'
                 and finished_at > now() - interval '7 days') as cap,
              (select count(*) from journey_step_runs where status = 'skipped' and outcome = 'skipped_max_delay'
                 and finished_at > now() - interval '7 days') as late`,
    );
    return {
      quiet: pol.quiet,
      dailyCap: pol.cap,
      weeklyCap: pol.weeklyCap,
      quietHoursLength: quietMinutes(pol.quiet) / 60,
      updatedAt: u.rows[0]?.updated_at ?? null,
      heldBack: { frequencyCap: Number(h.rows[0]!.cap), quietHoursExpired: Number(h.rows[0]!.late) },
    };
  });
}

export async function saveSendingRules(pool: Pool, actor: Actor, input: SendingRules): Promise<SendingRulesView> {
  assertCan(actor.role, 'workspace.settings.edit');
  const problems = sendingRuleProblems(input);
  if (problems.length) throw new SendingRulesError('invalid', problems.join(' '));
  const quiet = { start: input.quiet.start, end: input.quiet.end };
  const caps = { max: input.dailyCap, per: 'P1D', weekly_max: input.weeklyCap };
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `insert into messaging_policies (workspace_id, quiet_hours, freq_caps, updated_by, updated_at)
       values ($1,
               jsonb_build_object('marketing', '{"timezone":"contact_or_workspace","behaviour":"defer"}'::jsonb || $2::jsonb),
               jsonb_build_object('marketing', jsonb_build_object('whatsapp', $3::jsonb, 'email', '{"max":3,"per":"P1D"}'::jsonb)),
               $4, now())
       on conflict (workspace_id) do update set
         quiet_hours = messaging_policies.quiet_hours
           || jsonb_build_object('marketing', coalesce(messaging_policies.quiet_hours->'marketing', '{}') || $2::jsonb),
         freq_caps = messaging_policies.freq_caps
           || jsonb_build_object('marketing', coalesce(messaging_policies.freq_caps->'marketing', '{}')
                || jsonb_build_object('whatsapp', coalesce(messaging_policies.freq_caps#>'{marketing,whatsapp}', '{}') || $3::jsonb)),
         updated_by = excluded.updated_by, updated_at = now()
       where (messaging_policies.quiet_hours->'marketing'->>'start', messaging_policies.quiet_hours->'marketing'->>'end',
              messaging_policies.freq_caps#>>'{marketing,whatsapp,max}', messaging_policies.freq_caps#>>'{marketing,whatsapp,weekly_max}')
             is distinct from ($2::jsonb->>'start', $2::jsonb->>'end', $3::jsonb->>'max', $3::jsonb->>'weekly_max')`,
      [actor.workspaceId, JSON.stringify(quiet), JSON.stringify(caps), actor.userId],
    );
  });
  return getSendingRules(pool, actor);
}
