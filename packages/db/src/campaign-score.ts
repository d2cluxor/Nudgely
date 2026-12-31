import { assertCan, messagingTierLimit, type TemplateCategory, type WorkspaceRole } from '@nudgely/core';
import {
  buildTemplateCheckPrompt,
  parseTemplateCheck,
  scoreCampaign,
  templateRuleFindings,
  type CampaignScore,
  type TemplateAiCheck,
} from '@nudgely/core/campaign-score';
import { fromMetaComponents, type VariableSpec } from '@nudgely/core/templates';
import type { AiCopilot } from '@nudgely/core/ports';
import { runCopilotRequest } from './ai-copilot';
import { approvedTemplate, reviewCampaign } from './campaigns';
import { viewAsModeIn } from './view-as';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Pre-send campaign score and AI template pre-check (A4; README "Pre-send campaign score").
 * The score combines the campaign review (audience, consent, frequency cap, cost, quiet hours)
 * with the number's quality and messaging limit, past opt-outs of similar campaigns, link checks
 * and, when someone ran it, the AI check of the template version. It is saved with the campaign
 * (campaign_prechecks) and snapshotted when an owner or admin approves it (E3).
 * Only hard errors block: the send gate already refuses those (missing variables, no audience).
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class PrecheckError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'PrecheckError';
  }
}

/** Opt-outs (WhatsApp consent withdrawn within 3 days) per delivered message, past 90 days, same category. */
async function pastOptOuts(db: Queryable, campaignId: string, category: TemplateCategory | null): Promise<{ rate: number | null; campaigns: number }> {
  const r = await db.query<{ campaigns: number; delivered: number; opted_out: number }>(
    `with past as (
       select c.id from campaigns c join templates t on t.id = c.template_id
        where c.id <> $1 and c.status in ('running', 'completed') and c.channel = 'whatsapp'
          and ($2::text is null or t.category::text = $2) and c.created_at > now() - interval '90 days'
        order by c.created_at desc limit 20)
     select (select count(*)::int from past) as campaigns,
            count(*) filter (where m.status in ('delivered', 'read'))::int as delivered,
            count(distinct m.contact_id) filter (where exists (
              select 1 from consent_events e where e.contact_id = m.contact_id and e.channel = 'whatsapp' and e.action = 'withdraw'
                 and e.occurred_at between coalesce(m.sent_at, m.created_at) and coalesce(m.sent_at, m.created_at) + interval '3 days'))::int as opted_out
       from messages m where m.campaign_id in (select id from past)`,
    [campaignId, category],
  );
  const x = r.rows[0]!;
  return { rate: x.delivered > 0 ? x.opted_out / x.delivered : null, campaigns: x.campaigns };
}

async function cachedAiCheck(db: Queryable, versionId: string | null): Promise<TemplateAiCheck | null> {
  if (!versionId) return null;
  const r = await db.query<{ result: TemplateAiCheck }>(`select result from template_prechecks where template_version_id = $1`, [versionId]);
  return r.rows[0]?.result ?? null;
}

export interface CampaignScoreView extends CampaignScore {
  computedAt: Date;
  templateVersionId: string | null;
  approval: { score: number; at: Date; by: string | null } | null;
}

/** Computes (and saves) the pre-send score of a draft, scheduled or waiting campaign. */
export async function campaignPreSendScore(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignScoreView | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  const review = await reviewCampaign(pool, actor, campaignId);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ template_id: string | null; link_url: string | null; scheduled_at: Date | null }>(
      `select template_id, link_url, scheduled_at from campaigns where id = $1`,
      [campaignId],
    );
    if (!c.rows[0]) return null;
    const t = review.channel === 'whatsapp' && c.rows[0].template_id ? await approvedTemplate(db, c.rows[0].template_id) : null;
    const tpl = t?.approved ?? null;
    const acc = review.account
      ? await db.query<{ quality_rating: string | null; messaging_limit_tier: string | null }>(
          `select quality_rating, messaging_limit_tier from channel_accounts where id = $1`,
          [review.account.id],
        )
      : null;
    const past = review.channel === 'whatsapp' ? await pastOptOuts(db, campaignId, review.category) : { rate: null, campaigns: 0 };
    const ai = await cachedAiCheck(db, tpl?.versionId ?? null);
    const score = scoreCampaign({
      channel: review.channel,
      audience: review.audience,
      sendable: review.sendable,
      excluded: review.excluded,
      messagingLimit: messagingTierLimit(acc?.rows[0]?.messaging_limit_tier),
      qualityRating: acc?.rows[0]?.quality_rating ?? null,
      category: review.category,
      template: tpl?.draft ?? null,
      problems: review.problems,
      pastOptOutRate: past.rate,
      pastCampaigns: past.campaigns,
      sendAt: review.sendAt,
      deferredTo: review.deferredTo,
      linkUrl: c.rows[0].link_url,
      estimatedCost: review.estimatedCost,
      ai,
    });
    // Staff viewing the brand (migration 109): show the score without saving it, so a page view
    // is never a write (refused in read only, a logged "change" in make-changes mode).
    type Saved = { computed_at: Date; approval_score: number | null; approval_at: Date | null; by: string | null };
    const saved = (await viewAsModeIn(db))
      ? await db.query<Saved>(
          `select now() as computed_at, p.approval_score, p.approval_at,
                  (select coalesce(u.name, u.email::text) from users u where u.id = p.approval_by) as by
             from (select 1) x left join campaign_prechecks p on p.campaign_id = $1`,
          [campaignId],
        )
      : await db.query<Saved>(
          `insert into campaign_prechecks (workspace_id, campaign_id, score, blocked, items, ai_checked, computed_at)
           values ($1, $2, $3, $4, $5, $6, now())
           on conflict (workspace_id, campaign_id) do update set score = excluded.score, blocked = excluded.blocked, items = excluded.items,
             ai_checked = excluded.ai_checked, computed_at = now()
           returning computed_at, approval_score, approval_at, (select coalesce(u.name, u.email::text) from users u where u.id = campaign_prechecks.approval_by) as by`,
          [actor.workspaceId, campaignId, score.score, score.blocked, JSON.stringify(score.items), score.aiChecked],
        );
    const s = saved.rows[0]!;
    return {
      ...score,
      computedAt: s.computed_at,
      templateVersionId: tpl?.versionId ?? null,
      approval: s.approval_score != null && s.approval_at ? { score: s.approval_score, at: s.approval_at, by: s.by } : null,
    };
  });
}

/** Keeps the score shown to the approver with the approval (audit trail, E3). */
export async function recordApprovalScore(pool: Pool, actor: Actor, campaignId: string): Promise<number | null> {
  assertCan(actor.role, 'campaigns.send');
  const s = await campaignPreSendScore(pool, actor, campaignId);
  if (!s) return null;
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update campaign_prechecks set approval_score = $2, approval_items = $3, approval_at = now(), approval_by = $4 where campaign_id = $1`,
      [campaignId, s.score, JSON.stringify(s.items), actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'campaign.score_at_approval', 'campaigns', $3, $4)`,
      [actor.workspaceId, actor.userId, campaignId, { score: s.score, blocked: s.blocked, warnings: s.items.filter((i) => i.level === 'warning').length }],
    );
  });
  return s.score;
}

// ---------------------------------------------------------------------------
// AI template pre-check
// ---------------------------------------------------------------------------
export interface TemplatePrecheckView {
  versionId: string;
  ai: TemplateAiCheck | null;
  rules: TemplateAiCheck;
  model: string | null;
  checkedAt: Date | null;
}

async function currentVersion(db: Queryable, templateId: string) {
  const r = await db.query<{ version_id: string; components: Array<Record<string, unknown>>; variable_bindings: Record<string, VariableSpec>; name: string; category: TemplateCategory; language: string }>(
    `select v.id as version_id, v.components, v.variable_bindings, t.name, t.category, t.language
       from templates t join template_versions v on v.id = t.current_version_id where t.id = $1 and t.channel = 'whatsapp'`,
    [templateId],
  );
  const x = r.rows[0];
  if (!x) return null;
  return { versionId: x.version_id, draft: fromMetaComponents(x.components, x.variable_bindings, x) };
}

/** The rule checks and the saved AI check of a template's current version. */
export async function templatePrecheck(pool: Pool, actor: Actor, templateId: string): Promise<TemplatePrecheckView | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(templateId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const v = await currentVersion(db, templateId);
    if (!v) return null;
    const r = await db.query<{ result: TemplateAiCheck; model: string; created_at: Date }>(
      `select result, model, created_at from template_prechecks where template_version_id = $1`,
      [v.versionId],
    );
    return { versionId: v.versionId, ai: r.rows[0]?.result ?? null, rules: templateRuleFindings(v.draft), model: r.rows[0]?.model ?? null, checkedAt: r.rows[0]?.created_at ?? null };
  });
}

/**
 * Runs the AI check (one copilot action) on a template's current version, or on its approved
 * version (`approved`, from the campaign page: that is what the campaign sends), and saves it.
 */
export async function runTemplatePrecheck(
  pool: Pool,
  actor: Actor,
  copilot: AiCopilot,
  templateId: string,
  opts: { approved?: boolean } = {},
): Promise<TemplateAiCheck> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(templateId)) throw new PrecheckError('not_found', 'Template not found.');
  const v = await withWorkspace(pool, ctx(actor), async (db) => {
    if (!opts.approved) return currentVersion(db, templateId);
    const a = (await approvedTemplate(db, templateId))?.approved;
    return a ? { versionId: a.versionId, draft: a.draft } : null;
  });
  if (!v) throw new PrecheckError('not_found', opts.approved ? 'The template has no approved version yet.' : 'Template not found.');
  if (!v.draft.body.trim()) throw new PrecheckError('invalid', 'Write the message first.');
  const { value, model } = await runCopilotRequest(pool, actor, copilot, 'template_check', buildTemplateCheckPrompt(v.draft), parseTemplateCheck);
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into template_prechecks (workspace_id, template_version_id, result, model, checked_by)
       values ($1, $2, $3, $4, $5)
       on conflict (workspace_id, template_version_id) do update set result = excluded.result, model = excluded.model,
         checked_by = excluded.checked_by, created_at = now()`,
      [actor.workspaceId, v.versionId, JSON.stringify(value), model.slice(0, 100), actor.userId],
    );
  });
  return value;
}

/** The template a campaign sends (to offer the AI check from the campaign page). */
export async function campaignTemplateId(pool: Pool, actor: Actor, campaignId: string): Promise<string | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ template_id: string | null }>(`select template_id from campaigns where id = $1`, [campaignId]);
    return r.rows[0]?.template_id ?? null;
  });
}
