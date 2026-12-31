-- 114: WhatsApp group posts count toward the brand's bill and limits (J2), and the AI voice
-- agent's daily cap counts only the calls it places.
--
-- Meta charges a group post once per member it is delivered to, at the 1:1 per-message rates
-- (group_marketing, group_utility, group_service; see packages/core/src/wa-groups.ts). So:
--
-- * wa_group_messages gets the post's Meta pricing category, the members it went to at send time,
--   our estimate, what Meta's status webhooks said (billable, pricing type) and the charge we
--   worked out from members reached (or members at send time when Meta reports none).
-- * The charge is written to message_charges (004), the same per-message cost record 1:1 messages
--   use: source 'estimate' when the post is made, 'provider_reported' once it is sent and updated
--   as delivery statuses arrive. message_id is the wa_group_messages id (message_charges keeps no
--   FK on purpose, so a deleted group keeps its cost history); pricing_category starts 'group_'.
-- * Group numbers are on Meta's Cloud API, where Meta bills the brand directly
--   (merchant_direct_meta; 004 only allows platform_wallet on BSP numbers). The wallet is therefore
--   NOT debited for group posts, exactly like 1:1 messages; the cost shows in this month's spend.
-- * Marketing posts count toward each member's frequency caps (campaigns, journeys) through the
--   partial index below.
-- * Voice agent (105): the daily cap now counts outbound sessions only; an index keeps that count
--   cheap.

begin;

alter table wa_group_messages add column if not exists pricing_category text
  check (pricing_category is null or pricing_category in ('group_marketing', 'group_utility', 'group_service'));
alter table wa_group_messages add column if not exists members_at_send int check (members_at_send is null or members_at_send >= 0);
alter table wa_group_messages add column if not exists expected_billable int check (expected_billable is null or expected_billable >= 0);
alter table wa_group_messages add column if not exists estimate_minor bigint check (estimate_minor is null or estimate_minor >= 0);
alter table wa_group_messages add column if not exists markup_percent numeric(6,2) not null default 0 check (markup_percent >= 0);
alter table wa_group_messages add column if not exists billable boolean;
alter table wa_group_messages add column if not exists pricing_type text check (pricing_type is null or length(pricing_type) <= 60);
alter table wa_group_messages add column if not exists charge_minor bigint check (charge_minor is null or charge_minor >= 0);
alter table wa_group_messages add column if not exists charged_at timestamptz;

-- Marketing posts per group (group cap) and per member (1:1 caps), last 7 days.
create index if not exists wa_group_messages_marketing_idx on wa_group_messages (workspace_id, group_id, created_at)
  where direction = 'out' and pricing_category = 'group_marketing';
-- This month's group spend.
create index if not exists message_charges_group_idx on message_charges (workspace_id, occurred_at)
  where pricing_category like 'group\_%';

-- Voice agent: calls placed today.
create index if not exists voice_sessions_outbound_day_idx on voice_sessions (workspace_id, created_at)
  where mode = 'live' and direction = 'outbound';

commit;
