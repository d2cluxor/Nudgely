-- 102: follow-ups to phase G.
--
-- 1. G1 holdout on resends and backups: code only (smart retries, campaign backups, promotional
--    SMS/RCS, marketing email, inbox retries and review asks now skip held-out contacts with
--    skip reason 'held_out'). No schema change.
--
-- 2. One reorder playbook. 'replenishment' (30 days after shipping, any product) and
--    'product_reorder' (G3: per-product intervals, one-tap reorder cart) are merged into
--    'product_reorder', renamed "Time to reorder". 'replenishment' leaves the gallery
--    (is_active = false; the app no longer lists it). Installed 'replenishment' journeys keep
--    running exactly as they are; in a brand without a 'product_reorder' journey they are moved
--    under the 'product_reorder' playbook at version 1, so the journey page offers the update
--    (people already in the journey finish on the old version). Those brands get a 30-day store
--    default interval, so products with no learned or own interval are still reminded like before.
--    product_reorder becomes version 2 with the same definition: its own installs see no change.
--
-- 3. Campaigns drafted through MCP with OAuth sign-in record the grant that asked for approval
--    (approval_requested_grant → oauth_grants), so approvals show "<App> via MCP, connected by
--    <person>". API keys keep using approval_requested_key.
begin;

-- ---------------------------------------------------------------------------
-- 2. Reorder playbooks
-- ---------------------------------------------------------------------------
update playbooks
   set name = 'Time to reorder',
       description = 'A few days before a product they bought runs out, sends a one-tap reorder link with the product in the cart. '
         || 'Each product''s interval is learned from repeat purchases, or the one you set (per product, per product type, or a store default '
         || 'in Settings → Codes, reorders and recommendations). Once per order line; skipped if they already reordered; stops when they order.',
       version = greatest(version, 2),
       updated_at = now()
 where key = 'product_reorder'
   and (name <> 'Time to reorder' or version < 2 or description not like 'A few days before a product they bought runs out, sends a one-tap%learned%');

update playbooks set is_active = false, updated_at = now() where key = 'replenishment' and is_active;

with moved as (
  update journeys j
     set playbook_key = 'product_reorder', playbook_version = 1, updated_at = now()
   where j.playbook_key = 'replenishment' and j.status <> 'archived'
     and not exists (select 1 from journeys k where k.workspace_id = j.workspace_id and k.playbook_key = 'product_reorder' and k.status <> 'archived')
  returning j.workspace_id, j.id, j.name),
audited as (
  insert into audit_logs (workspace_id, actor_type, actor_label, action, target_type, target_id, before, after)
  select workspace_id, 'system', 'Nudgely update', 'journey.playbook_merged', 'journeys', id,
         jsonb_build_object('playbook', 'replenishment'), jsonb_build_object('playbook', 'product_reorder', 'name', name)
    from moved)
insert into replenishment_settings (workspace_id, default_interval_days)
select distinct workspace_id, 30 from moved
on conflict (workspace_id) do update
  set default_interval_days = coalesce(replenishment_settings.default_interval_days, excluded.default_interval_days), updated_at = now()
  where replenishment_settings.default_interval_days is null;

-- ---------------------------------------------------------------------------
-- 3. Who asked for approval: an OAuth grant (MCP sign-in)
-- ---------------------------------------------------------------------------
alter table campaigns add column if not exists approval_requested_grant uuid;
alter table campaigns drop constraint if exists campaigns_approval_grant_fk;
alter table campaigns add constraint campaigns_approval_grant_fk
  foreign key (workspace_id, approval_requested_grant) references oauth_grants (workspace_id, id) on delete set null (approval_requested_grant);
alter table campaigns drop constraint if exists campaigns_approval_requester_chk;
alter table campaigns add constraint campaigns_approval_requester_chk
  check (approval_requested_grant is null or approval_requested_key is null);

commit;
