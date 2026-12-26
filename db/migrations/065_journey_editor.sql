-- B11 Visual journey editor.
--
-- * journeys.layout: where each step sits on the canvas ({"<node id>": {"x": 0, "y": 0}}).
--   Positions are not part of the published definition, so moving a box never makes a new
--   version. Steps without a saved position are placed automatically.
-- * journeys.draft_*: the unpublished edit. Saving keeps it here; publishing turns it into the
--   next journey_versions row (immutable) and clears it. People already in the journey finish on
--   the version they started on (journey_enrollments.journey_version_id).
--   draft_base_version is the version the draft was started from, so a publish made meanwhile by
--   a teammate (or a playbook update) is noticed instead of being silently overwritten.
-- * journey_versions.note: an optional "what changed" line written when publishing.

alter table journeys add column if not exists layout jsonb not null default '{}'
  check (jsonb_typeof(layout) = 'object' and pg_column_size(layout) < 65536);
alter table journeys add column if not exists draft_definition jsonb
  check (draft_definition is null or (jsonb_typeof(draft_definition) = 'object' and pg_column_size(draft_definition) < 262144));
alter table journeys add column if not exists draft_base_version int check (draft_base_version > 0);
alter table journeys add column if not exists draft_saved_at timestamptz;
alter table journeys add column if not exists draft_saved_by uuid references users(id) on delete set null;

alter table journey_versions add column if not exists note text check (char_length(note) <= 200);
