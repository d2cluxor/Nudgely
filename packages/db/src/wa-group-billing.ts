import {
  estimateGroupPostCost,
  groupCostLine,
  groupPostCharge,
  type GroupCostEstimate,
  type GroupPricingCategory,
} from '@nudgely/core';
import { currentBrandMarkupTerms } from './agency-markup';
import type { Queryable } from './with-workspace';

/**
 * What WhatsApp group posts cost, and how they count toward the brand's bill and limits
 * (migration 114). Pure pricing rules are in core/wa-groups.ts; this file reads the facts
 * (members, service messages used this month, agency markup) and writes the cost record.
 *
 * Group numbers are on Meta's Cloud API, so Meta bills the brand directly (merchant_direct_meta):
 * nothing is taken from the Nudgely wallet, as with 1:1 messages. The cost goes to message_charges
 * and shows in this month's spend next to the 1:1 estimate. Kept free of campaigns.ts and
 * wa-groups.ts imports so both (and journeys) can use it.
 */

/**
 * Midnight on the 1st of this month, India time. Meta's month (free tier reset) runs at 12am in
 * the Messaging account's time zone (checked 2 Jan 2027: .../whatsapp/pricing); we assume IST.
 */
export function monthStartIstUtc(now = new Date()): Date {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000);
}

/**
 * SQL selecting `created_at` of every marketing group post `contactExpr` received in the last
 * 7 days (a member when it was posted). UNION ALL it with the 1:1 marketing messages a frequency
 * cap counts, so a group post counts like a marketing message to each member.
 */
export function groupMarketingForContactSql(contactExpr: string): string {
  return `select gm.created_at from wa_group_messages gm
            join wa_group_participants gp on gp.group_id = gm.group_id and gp.contact_id = ${contactExpr}
           where gm.direction = 'out' and gm.pricing_category = 'group_marketing'
             and gm.status in ('queued', 'sending', 'sent', 'delivered', 'read')
             and gm.created_at > now() - interval '7 days'
             and gp.status in ('member', 'left', 'removed', 'removing')
             and (gp.joined_at is null or gp.joined_at <= gm.created_at)
             and (gp.left_at is null or gp.left_at > gm.created_at)`;
}

/** Members a post to this group goes to right now. */
export async function groupMemberCount(db: Queryable, groupId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from wa_group_participants where group_id = $1 and status in ('member', 'removing')`,
    [groupId],
  );
  return r.rows[0]?.n ?? 0;
}

/** Service (free-form) deliveries this number used this month: group posts and 1:1 service messages. */
export async function serviceUsedThisMonth(db: Queryable, channelAccountId: string, now = new Date()): Promise<number> {
  const from = monthStartIstUtc(now);
  const r = await db.query<{ n: number }>(
    `select (select coalesce(sum(m.delivered_count), 0) from wa_group_messages m join wa_groups g on g.id = m.group_id
              where g.channel_account_id = $1 and m.direction = 'out' and m.pricing_category = 'group_service' and m.sent_at >= $2)::int
          + (select count(*) from messages
              where channel_account_id = $1 and channel = 'whatsapp' and pricing_category = 'service'
                and status in ('delivered', 'read') and sent_at >= $2)::int as n`,
    [channelAccountId, from],
  );
  return r.rows[0]?.n ?? 0;
}

export interface GroupPostCostFacts {
  members: number;
  markupPercent: number;
  /** Per category, for the post form. */
  estimates: Record<GroupPricingCategory, GroupCostEstimate & { line: string }>;
}

/** Cost of posting to a group now, for each kind of post (the form picks by what is chosen). */
export async function groupPostCostFacts(
  db: Queryable,
  g: { id: string; channel_account_id: string; last_inbound_at: Date | null },
  now = new Date(),
): Promise<GroupPostCostFacts> {
  const members = await groupMemberCount(db, g.id);
  const used = await serviceUsedThisMonth(db, g.channel_account_id, now);
  const markupPercent = (await currentBrandMarkupTerms(db)).messagePercent;
  const windowOpen = !!g.last_inbound_at && now.getTime() - g.last_inbound_at.getTime() < 24 * 3_600_000;
  const one = (category: GroupPricingCategory) => {
    const e = estimateGroupPostCost({ category, members, windowOpen, serviceUsedThisMonth: used, markupPercent, at: now });
    return { ...e, line: groupCostLine(e) };
  };
  return {
    members,
    markupPercent,
    estimates: { group_marketing: one('group_marketing'), group_utility: one('group_utility'), group_service: one('group_service') },
  };
}

async function billingMode(db: Queryable, messageId: string): Promise<string> {
  const r = await db.query<{ mode: string | null }>(
    `select a.whatsapp_billing_mode::text as mode from wa_group_messages m join wa_groups g on g.id = m.group_id
       join channel_accounts a on a.id = g.channel_account_id where m.id = $1`,
    [messageId],
  );
  return r.rows[0]?.mode ?? 'merchant_direct_meta';
}

/** The cost record a post starts with (message_charges source 'estimate'). */
export async function recordGroupEstimate(
  db: Queryable,
  workspaceId: string,
  messageId: string,
  e: Pick<GroupCostEstimate, 'metaMinor' | 'markupMinor' | 'category'>,
): Promise<void> {
  const mode = await billingMode(db, messageId);
  await db.query(
    `insert into message_charges (workspace_id, message_id, message_created_at, channel, billing_mode, pricing_category, unit_cost, platform_fee, source)
     select $1, m.id, m.created_at, 'whatsapp', $2, $3, $4, $5, 'estimate' from wa_group_messages m where m.id = $6
     on conflict (workspace_id, message_id, source) do nothing`,
    [workspaceId, mode, e.category, e.metaMinor / 100, e.markupMinor / 100, messageId],
  );
}

/**
 * Works out what a sent post costs now (members reached so far, or members at send time) and
 * writes it to the post and to message_charges ('provider_reported'). Safe to run again: the
 * record follows the latest delivery counts and never goes negative.
 */
export async function recordGroupCharge(db: Queryable, workspaceId: string, messageId: string): Promise<number | null> {
  const r = await db.query<{
    pricing_category: GroupPricingCategory | null; members_at_send: number | null; expected_billable: number | null;
    markup_percent: string; billable: boolean | null; delivered_count: number; status: string; created_at: Date; sent_at: Date | null;
  }>(
    `select pricing_category, members_at_send, expected_billable, markup_percent::text, billable, delivered_count, status, created_at, sent_at
       from wa_group_messages where id = $1 and direction = 'out' for update`,
    [messageId],
  );
  const m = r.rows[0];
  if (!m?.pricing_category || m.members_at_send === null) return null;
  if (m.status === 'queued' || m.status === 'sending') return null;
  const c = groupPostCharge({
    category: m.pricing_category,
    membersAtSend: m.members_at_send,
    reached: m.delivered_count > 0 ? m.delivered_count : null,
    billable: m.billable,
    expectedBillableMembers: m.expected_billable ?? m.members_at_send,
    markupPercent: Number(m.markup_percent),
    failed: m.status === 'failed',
  });
  await db.query(`update wa_group_messages set charge_minor = $2, charged_at = now() where id = $1`, [messageId, c.totalMinor]);
  const mode = await billingMode(db, messageId);
  await db.query(
    `insert into message_charges (workspace_id, message_id, message_created_at, channel, billing_mode, pricing_category, unit_cost, platform_fee, source, occurred_at)
     values ($1, $2, $3, 'whatsapp', $4, $5, $6, $7, 'provider_reported', coalesce($8, now()))
     on conflict (workspace_id, message_id, source) do update set unit_cost = excluded.unit_cost, platform_fee = excluded.platform_fee`,
    [workspaceId, messageId, m.created_at, mode, m.pricing_category, c.metaMinor / 100, (c.totalMinor - c.metaMinor) / 100, m.sent_at],
  );
  return c.totalMinor;
}

export interface GroupSpend {
  posts: number;
  /** Members reached (or members at send time where Meta reported nothing). */
  deliveries: number;
  amountMinor: number;
}

/** Group posts sent since `from` and what they cost (message_charges, kept after a group is deleted). */
export async function groupSpendSince(db: Queryable, from: Date): Promise<GroupSpend> {
  const r = await db.query<{ posts: number; amount: string | null; deliveries: number }>(
    `select count(*)::int as posts, coalesce(sum(amount), 0)::text as amount,
            (select coalesce(sum(greatest(m.delivered_count, case when m.delivered_count = 0 and m.status <> 'failed' then coalesce(m.members_at_send, 0) else 0 end)), 0)::int
               from wa_group_messages m where m.direction = 'out' and m.sent_at >= $1 and m.pricing_category is not null) as deliveries
       from message_charges where source = 'provider_reported' and pricing_category like 'group\\_%' and occurred_at >= $1`,
    [from],
  );
  const x = r.rows[0];
  return { posts: x?.posts ?? 0, deliveries: x?.deliveries ?? 0, amountMinor: Math.round(Number(x?.amount ?? 0) * 100) };
}
