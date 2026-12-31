import { assertCan, type WorkspaceRole } from '@nudgely/core';
import {
  BUILT_IN_TOPICS,
  INSIGHT_LIMITS,
  buildClassifyPrompt,
  groupQuestions,
  handledBy,
  insightBatchSize,
  parseClassification,
  rate,
  topicKeyFrom,
  topicProblems,
  type HandledBy,
  type InsightTopic,
  type QuestionGroup,
  type Sentiment,
} from '@nudgely/core/conversation-insights';
import { AiProviderError, type AiCopilot } from '@nudgely/core/ports';
import { chatTurns, copilotSettingsIn, type ChatTurn } from './ai-copilot';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Conversation analytics (A2; README "Conversation analytics"). Closing a chat queues it; a
 * nightly sweep queues every chat with new customer messages. The worker tags each queued chat
 * once per conversation (the messages since its last tag): who handled it (rules), and topic,
 * sentiment, resolution and any unanswered question (one copilot call that sees only the first
 * and last few messages, with personal data removed). A daily cap per brand bounds the cost;
 * chats over the cap wait for the next day.
 */
export class InsightError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'InsightError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const IST_DAY = `(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
/** How far back a chat's first tag looks. */
const FIRST_LOOKBACK_DAYS = 7;

async function audit(db: Queryable, a: Actor, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [a.workspaceId, a.userId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------
async function topicsIn(db: Queryable): Promise<InsightTopic[]> {
  const r = await db.query<{ key: string; label: string }>(`select key, label from insight_topics order by created_at, key`);
  const builtIn = BUILT_IN_TOPICS.map((t) => ({ key: t.key, label: t.label, builtIn: true }));
  // "Other" stays last.
  return [...builtIn.filter((t) => t.key !== 'other'), ...r.rows.map((t) => ({ ...t, builtIn: false })), builtIn.find((t) => t.key === 'other')!];
}

export async function listInsightTopics(pool: Pool, actor: Actor): Promise<InsightTopic[]> {
  assertCan(actor.role, 'analytics.read');
  return withWorkspace(pool, ctx(actor), topicsIn);
}

export async function addInsightTopic(pool: Pool, actor: Actor, label: string): Promise<string> {
  assertCan(actor.role, 'ai.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const problem = topicProblems(label, await topicsIn(db));
    if (problem) throw new InsightError('invalid', problem);
    const key = topicKeyFrom(label);
    await db.query(`insert into insight_topics (workspace_id, key, label, created_by) values ($1, $2, $3, $4)`, [
      actor.workspaceId, key, label.trim(), actor.userId,
    ]);
    await audit(db, actor, 'ai.insight_topic_added', 'insight_topics', null, { key });
    return key;
  });
}

export async function deleteInsightTopic(pool: Pool, actor: Actor, key: string): Promise<void> {
  assertCan(actor.role, 'ai.manage');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`delete from insight_topics where key = $1`, [key]);
    if (!r.rowCount) throw new InsightError('not_found', 'Topic not found (built-in topics cannot be removed).');
    await audit(db, actor, 'ai.insight_topic_deleted', 'insight_topics', null, { key });
  });
}

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------
/** Queue one chat for tagging (closing a chat calls this inside its transaction). */
export async function queueConversationInsight(db: Queryable, workspaceId: string, contactId: string, reason: 'closed' | 'nightly' = 'closed'): Promise<void> {
  await db.query(
    `insert into conversation_insight_queue (workspace_id, contact_id, reason)
     select $1, $2, $3 where coalesce((select insights_enabled from ai_settings), true)
     on conflict (workspace_id, contact_id) do nothing`,
    [workspaceId, contactId, reason],
  );
}

/** Nightly: queue every chat whose customer wrote since its last tag (within the last day and a half). */
export async function queueNightlyInsights(pool: Pool, workspaceId: string): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query(
      `insert into conversation_insight_queue (workspace_id, contact_id, reason)
       select $1, i.contact_id, 'nightly'
         from inbound_messages i
        where i.contact_id is not null and i.received_at > now() - interval '36 hours'
          and coalesce((select insights_enabled from ai_settings), true)
        group by i.contact_id
       having max(i.received_at) > coalesce((select max(l.ended_at) from conversation_labels l where l.contact_id = i.contact_id), '-infinity')
       on conflict (workspace_id, contact_id) do nothing`,
      [workspaceId],
    );
    return r.rowCount ?? 0;
  });
}

export async function workspacesWithInsightWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_insight_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export async function workspacesWithRecentChats(pool: Pool, since: Date, limit = 1000): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_recent_chats($1, $2)`, [since, limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
export interface InsightRunSummary {
  labelled: number;
  skipped: number;
  failed: number;
  /** Left in the queue because today's cap is reached. */
  deferred: number;
}

interface Job {
  contactId: string;
  since: Date;
  turns: ChatTurn[];
  handled: HandledBy;
  handoffReason: string | null;
  agent: string | null;
  firstReplySeconds: number | null;
}

/** Tags queued chats of one workspace. The copilot is called outside any transaction. */
export async function runConversationInsights(
  pool: Pool,
  workspaceId: string,
  copilot: AiCopilot,
  opts: { limit?: number; deadlineMs?: number } = {},
): Promise<InsightRunSummary> {
  const sum: InsightRunSummary = { labelled: 0, skipped: 0, failed: 0, deferred: 0 };
  const started = Date.now();
  const prepared = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = await copilotSettingsIn(db);
    if (!s.insightsEnabled) {
      const r = await db.query(`delete from conversation_insight_queue`);
      sum.skipped += r.rowCount ?? 0;
      return null;
    }
    const pending = await db.query<{ n: number }>(`select count(*)::int as n from conversation_insight_queue where attempts < 3`);
    const used = await db.query<{ n: number }>(`select count(*)::int as n from conversation_labels where created_at >= ${IST_DAY} and model <> 'rules'`);
    const take = insightBatchSize(pending.rows[0]!.n, used.rows[0]!.n, s.insightsDailyCap, opts.limit ?? INSIGHT_LIMITS.batch);
    sum.deferred = Math.max(0, pending.rows[0]!.n - take);
    if (!take) return null;
    const q = await db.query<{ contact_id: string }>(
      // The rows are picked once in a materialized CTE: a LIMIT ... SKIP LOCKED subquery inside
      // UPDATE ... IN (...) can be re-run by the planner and claim more rows than the limit.
      `with picked as materialized (
         select workspace_id, contact_id from conversation_insight_queue where attempts < 3
          order by queued_at limit $1 for update skip locked)
       update conversation_insight_queue q set attempts = q.attempts + 1
         from picked p where q.workspace_id = p.workspace_id and q.contact_id = p.contact_id
       returning q.contact_id`,
      [take],
    );
    const topics = await topicsIn(db);
    const jobs: Job[] = [];
    for (const { contact_id: contactId } of q.rows) {
      const last = await db.query<{ ended_at: Date }>(`select max(ended_at) as ended_at from conversation_labels where contact_id = $1`, [contactId]);
      const since = last.rows[0]?.ended_at ?? new Date(Date.now() - FIRST_LOOKBACK_DAYS * 86_400_000);
      const turns = await chatTurns(db, contactId, { since, limit: 60 });
      if (!turns.some((t) => t.kind === 'customer')) {
        await db.query(`delete from conversation_insight_queue where contact_id = $1`, [contactId]);
        sum.skipped++;
        continue;
      }
      const ai = turns.filter((t) => t.kind === 'ai');
      const agents = turns.filter((t) => t.kind === 'agent');
      const firstCustomer = turns.find((t) => t.kind === 'customer')!;
      const firstReply = turns.find((t) => t.from === 'business' && t.at > firstCustomer.at && (t.kind === 'ai' || t.kind === 'agent'));
      const counts = new Map<string, number>();
      for (const t of agents) if (t.by) counts.set(t.by, (counts.get(t.by) ?? 0) + 1);
      const assignee = await db.query<{ assigned_user_id: string | null }>(`select assigned_user_id from conversation_states where contact_id = $1`, [contactId]);
      const hr = await db.query<{ handoff_reason: string | null }>(`select handoff_reason from ai_chat_state where contact_id = $1`, [contactId]);
      jobs.push({
        contactId,
        since: firstCustomer.at,
        turns,
        handled: handledBy({ aiReplies: ai.length, aiHandoff: ai.some((t) => t.handoff), agentReplies: agents.length }),
        handoffReason: ai.some((t) => t.handoff) ? (hr.rows[0]?.handoff_reason ?? null) : null,
        agent: [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (agents.length ? (assignee.rows[0]?.assigned_user_id ?? null) : null),
        firstReplySeconds: firstReply ? Math.round((firstReply.at.getTime() - firstCustomer.at.getTime()) / 1000) : null,
      });
    }
    return { jobs, topics };
  });
  if (!prepared) return sum;

  const keys = prepared.topics.map((t) => t.key);
  for (const job of prepared.jobs) {
    if (opts.deadlineMs && Date.now() - started > opts.deadlineMs) break;
    let label: ReturnType<typeof parseClassification> = null;
    let model = 'demo';
    try {
      const res = await copilot.run(
        buildClassifyPrompt({ topics: prepared.topics, turns: job.turns, handledBy: job.handled, handoffReason: job.handoffReason }),
      );
      label = parseClassification(res.output, keys);
      model = res.model;
    } catch (err) {
      if (!(err instanceof AiProviderError)) throw err;
    }
    if (!label) {
      sum.failed++;
      continue; // stays queued (attempts counted) and is retried up to three times
    }
    const ended = job.turns.at(-1)!.at;
    const count = (k: ChatTurn['kind']) => job.turns.filter((t) => t.kind === k).length;
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(
        `insert into conversation_labels (workspace_id, contact_id, started_at, ended_at, handled_by, topic, sentiment, resolved, handover_reason,
                                          unanswered_question, agent_user_id, customer_turns, ai_turns, agent_turns, first_reply_seconds, model, version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         on conflict (workspace_id, contact_id, started_at) do update set ended_at = excluded.ended_at, handled_by = excluded.handled_by,
           topic = excluded.topic, sentiment = excluded.sentiment, resolved = excluded.resolved, handover_reason = excluded.handover_reason,
           unanswered_question = excluded.unanswered_question, agent_user_id = excluded.agent_user_id, customer_turns = excluded.customer_turns,
           ai_turns = excluded.ai_turns, agent_turns = excluded.agent_turns, first_reply_seconds = excluded.first_reply_seconds,
           model = excluded.model, version = excluded.version`,
        [workspaceId, job.contactId, job.since, ended, job.handled, label.topic, label.sentiment, label.resolved,
         job.handled === 'handover' ? (label.handoverReason ?? job.handoffReason ?? 'needed a person') : null,
         label.unansweredQuestion, job.agent, count('customer'), count('ai'), count('agent'), job.firstReplySeconds,
         model.slice(0, 100), INSIGHT_LIMITS.version],
      );
      await db.query(`delete from conversation_insight_queue where contact_id = $1`, [job.contactId]);
    });
    sum.labelled++;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
export interface InsightsReport {
  days: number;
  total: number;
  byHandled: Record<HandledBy, number>;
  /** Chats the AI handled (fully or with a handover) that it resolved on its own, in %. */
  aiResolutionRate: number | null;
  resolvedRate: number | null;
  handoverReasons: Array<{ reason: string; count: number }>;
  topics: Array<{ key: string; label: string; count: number }>;
  /** Per week (Monday, India time): count per topic key. */
  topicsByWeek: Array<{ week: string; counts: Record<string, number> }>;
  sentimentByWeek: Array<{ week: string; positive: number; neutral: number; negative: number }>;
  questions: Array<QuestionGroup & { added: boolean }>;
  agents: Array<{ userId: string; name: string; chats: number; resolvedRate: number | null; negativeRate: number | null; medianFirstReplyMinutes: number | null }>;
  pending: number;
  usedToday: number;
  dailyCap: number;
  enabled: boolean;
}

export async function conversationInsights(pool: Pool, actor: Actor, opts: { days?: number } = {}): Promise<InsightsReport> {
  assertCan(actor.role, 'analytics.read');
  const days = Math.min(Math.max(Math.round(opts.days ?? 30), 1), 180);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const since = `now() - make_interval(days => $1)`;
    const [s, topics, handled, reasons, byTopic, weeks, sentiment, qs, kb, agents, pending, used] = await Promise.all([
      copilotSettingsIn(db),
      topicsIn(db),
      db.query<{ handled_by: HandledBy; n: number; resolved: number }>(
        `select handled_by, count(*)::int as n, count(*) filter (where resolved)::int as resolved from conversation_labels where ended_at > ${since} group by 1`,
        [days],
      ),
      db.query<{ reason: string; n: number }>(
        `select lower(handover_reason) as reason, count(*)::int as n from conversation_labels
          where ended_at > ${since} and handled_by = 'handover' and handover_reason is not null group by 1 order by 2 desc limit 8`,
        [days],
      ),
      db.query<{ topic: string; n: number }>(`select topic, count(*)::int as n from conversation_labels where ended_at > ${since} group by 1 order by 2 desc`, [days]),
      db.query<{ week: string; topic: string; n: number }>(
        `select to_char(date_trunc('week', ended_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD') as week, topic, count(*)::int as n
           from conversation_labels where ended_at > ${since} group by 1, 2 order by 1`,
        [days],
      ),
      db.query<{ week: string; sentiment: Sentiment; n: number }>(
        `select to_char(date_trunc('week', ended_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD') as week, sentiment, count(*)::int as n
           from conversation_labels where ended_at > ${since} group by 1, 2 order by 1`,
        [days],
      ),
      db.query<{ q: string; added: boolean }>(
        `select unanswered_question as q, kb_added_at is not null as added from conversation_labels
          where ended_at > ${since} and unanswered_question is not null order by ended_at desc limit 500`,
        [days],
      ),
      db.query<{ title: string }>(`select title from ai_knowledge`),
      db.query<{ user_id: string; name: string; chats: number; resolved: number; negative: number; median: number | null }>(
        `select l.agent_user_id as user_id, coalesce(nullif(u.name, ''), u.email::text) as name, count(*)::int as chats,
                count(*) filter (where l.resolved)::int as resolved, count(*) filter (where l.sentiment = 'negative')::int as negative,
                percentile_cont(0.5) within group (order by l.first_reply_seconds) filter (where l.handled_by = 'agent') as median
           from conversation_labels l join users u on u.id = l.agent_user_id
          where l.ended_at > ${since} and l.agent_user_id is not null group by 1, 2 order by 3 desc limit 50`,
        [days],
      ),
      db.query<{ n: number }>(`select count(*)::int as n from conversation_insight_queue where attempts < 3`),
      db.query<{ n: number }>(`select count(*)::int as n from conversation_labels where created_at >= ${IST_DAY} and model <> 'rules'`),
    ]);
    const byHandled: Record<HandledBy, number> = { ai: 0, handover: 0, agent: 0, none: 0 };
    let resolved = 0;
    for (const r of handled.rows) {
      byHandled[r.handled_by] = r.n;
      resolved += r.resolved;
    }
    const total = Object.values(byHandled).reduce((a, b) => a + b, 0);
    const aiResolved = handled.rows.find((r) => r.handled_by === 'ai')?.resolved ?? 0;
    const label = (k: string) => topics.find((t) => t.key === k)?.label ?? k;
    const weekMap = new Map<string, Record<string, number>>();
    for (const r of weeks.rows) weekMap.set(r.week, { ...(weekMap.get(r.week) ?? {}), [r.topic]: r.n });
    const sentMap = new Map<string, { positive: number; neutral: number; negative: number }>();
    for (const r of sentiment.rows) {
      const w = sentMap.get(r.week) ?? { positive: 0, neutral: 0, negative: 0 };
      w[r.sentiment] = r.n;
      sentMap.set(r.week, w);
    }
    const addedSet = new Set(qs.rows.filter((r) => r.added).map((r) => r.q));
    const open = qs.rows.filter((r) => !r.added).map((r) => r.q);
    return {
      days,
      total,
      byHandled,
      aiResolutionRate: rate(aiResolved, byHandled.ai + byHandled.handover),
      resolvedRate: rate(resolved, total),
      handoverReasons: reasons.rows.map((r) => ({ reason: r.reason, count: r.n })),
      topics: byTopic.rows.map((r) => ({ key: r.topic, label: label(r.topic), count: r.n })),
      topicsByWeek: [...weekMap.entries()].map(([week, counts]) => ({ week, counts })),
      sentimentByWeek: [...sentMap.entries()].map(([week, v]) => ({ week, ...v })),
      questions: groupQuestions(open, kb.rows.map((k) => k.title), 10).map((g) => ({ ...g, added: addedSet.has(g.question) })),
      agents: agents.rows.map((a) => ({
        userId: a.user_id,
        name: a.name,
        chats: a.chats,
        resolvedRate: rate(a.resolved, a.chats),
        negativeRate: rate(a.negative, a.chats),
        medianFirstReplyMinutes: a.median != null ? Math.round(Number(a.median) / 6) / 10 : null,
      })),
      pending: pending.rows[0]!.n,
      usedToday: used.rows[0]!.n,
      dailyCap: s.insightsDailyCap,
      enabled: s.insightsEnabled,
    };
  });
}

/**
 * One click from "top unanswered questions": adds the question to the knowledge base as an FAQ
 * that is switched off until someone writes the answer, and marks those questions as handled.
 */
export async function addQuestionToKnowledge(pool: Pool, actor: Actor, question: string, answer?: string | null): Promise<string> {
  assertCan(actor.role, 'ai.manage');
  const q = question.trim().replace(/\s+/g, ' ').slice(0, 200);
  if (q.length < 5) throw new InsightError('invalid', 'That question is too short.');
  const a = answer?.trim() ?? '';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const count = await db.query<{ n: number }>(`select count(*)::int as n from ai_knowledge`);
    if ((count.rows[0]?.n ?? 0) >= 500) throw new InsightError('invalid', 'You can keep up to 500 knowledge-base entries.');
    const existing = await db.query<{ id: string }>(`select id from ai_knowledge where lower(title) = lower($1)`, [q]);
    let id = existing.rows[0]?.id;
    if (!id) {
      const r = await db.query<{ id: string }>(
        `insert into ai_knowledge (workspace_id, kind, title, content, enabled, created_by) values ($1, 'faq', $2, $3, $4, $5) returning id`,
        [actor.workspaceId, q, a || 'Write the answer here, then switch this entry on.', !!a, actor.userId],
      );
      id = r.rows[0]!.id;
    }
    await db.query(
      `update conversation_labels set kb_added_at = now() where unanswered_question is not null and kb_added_at is null and lower(unanswered_question) = lower($1)`,
      [q],
    );
    await audit(db, actor, 'ai.knowledge_added', 'ai_knowledge', id, { kind: 'faq', from: 'unanswered_question', enabled: !!a });
    return id;
  });
}

/** The latest tag of one chat, for the inbox side panel. */
export async function latestConversationLabel(pool: Pool, actor: Actor, contactId: string) {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ handled_by: HandledBy; topic: string; sentiment: Sentiment; resolved: boolean; ended_at: Date }>(
      `select handled_by, topic, sentiment, resolved, ended_at from conversation_labels where contact_id = $1 order by ended_at desc limit 1`,
      [contactId],
    );
    const x = r.rows[0];
    if (!x) return null;
    const topics = await topicsIn(db);
    return { handledBy: x.handled_by, topic: topics.find((t) => t.key === x.topic)?.label ?? x.topic, sentiment: x.sentiment, resolved: x.resolved, endedAt: x.ended_at };
  });
}
