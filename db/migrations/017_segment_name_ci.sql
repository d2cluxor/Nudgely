-- 017: segment names are unique per workspace regardless of case (doc 06 FR-SEG-001).
-- "VIP buyers" and "vip buyers" side by side would be indistinguishable in the campaign picker.
-- Deleted segments are renamed with an "(archived …)" suffix, so they never block a name.
alter table segments drop constraint if exists segments_workspace_id_name_key;
create unique index if not exists segments_workspace_name_ci_uniq
  on segments (workspace_id, lower(name));
