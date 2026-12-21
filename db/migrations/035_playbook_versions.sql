-- 035_playbook_versions.sql — playbook updates are offered, never auto-applied (FR-PBK-008).
-- journeys.playbook_version records which playbook version a journey was set up from (or last
-- updated to). A higher playbooks.version means the platform has a newer version to offer.
begin;

alter table journeys add column if not exists playbook_version int check (playbook_version > 0);

-- Journeys set up before this migration count as up to date with today's playbooks.
update journeys j set playbook_version = p.version
  from playbooks p
 where p.key = j.playbook_key and j.playbook_version is null;

commit;
