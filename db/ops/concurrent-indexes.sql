-- db/ops/concurrent-indexes.sql
--
-- Builds the large-table indexes of migrations 104–108 WITHOUT blocking writes, so the migrations
-- that follow find them already there and skip them (`create index if not exists`). Run it BEFORE
-- applying migrations on a database with a lot of data. Read db/ops/README-indexes.md first.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/ops/concurrent-indexes.sql
--
-- * Run it with psql (it uses \gexec), as the database owner (the role that runs migrations),
--   OUTSIDE a transaction: CREATE INDEX CONCURRENTLY cannot run inside one. Do not wrap it in
--   begin/commit and do not use `psql -1`.
-- * Safe to run again at any time. A build that was interrupted leaves an INVALID index; the next
--   run drops it and builds it again.
-- * Plain tables: CREATE INDEX CONCURRENTLY.
-- * Partitioned tables (messages, message_events): the parent index is created ON ONLY the parent
--   (instant, it starts invalid), each partition gets its own index CONCURRENTLY, and each is then
--   attached to the parent index. Once every partition is attached the parent index turns valid,
--   and partitions created later get the index automatically.
-- * Which indexes: migrations 104, 105, 106 and 108 only index tables they create themselves
--   (empty on the day they arrive), so they need nothing here. Migration 107 indexes existing big
--   tables for the warehouse export: these are the ones below. (Its campaigns_ws_updated_idx
--   line is always a no-op: migration 019 already made an index with that name.)
-- * It changes nothing for a fresh install: there the migrations create the same indexes as usual.

\set ON_ERROR_STOP on
-- Wait at most 5 seconds for a lock; never cancel a long build.
set lock_timeout = '5s';
set statement_timeout = 0;
set client_min_messages = warning;

-- 0. Change columns migration 107 adds (metadata-only with a constant default; the indexes below
--    need them). The migration's own `add column if not exists` then does nothing.
alter table campaign_runs add column if not exists updated_at timestamptz not null default now();
alter table journey_enrollments add column if not exists updated_at timestamptz not null default now();
alter table conversation_labels add column if not exists updated_at timestamptz not null default now();

-- The indexes (name, table, columns, where). Kept in a temporary table for the steps below.
create temporary table if not exists ops_wanted_indexes (name text primary key, tbl text not null, cols text not null, pred text);
truncate ops_wanted_indexes;
insert into ops_wanted_indexes (name, tbl, cols, pred) values
  ('contacts_ws_updated_idx',            'contacts',            'workspace_id, updated_at, id',       null),
  ('contacts_ws_erased_idx',             'contacts',            'workspace_id, pseudonymised_at, id', 'pseudonymised_at is not null'),
  ('consents_ws_updated_idx',            'consents',            'workspace_id, updated_at, id',       null),
  ('consent_events_ws_created_idx',      'consent_events',      'workspace_id, created_at, id',       null),
  ('messages_ws_updated_idx',            'messages',            'workspace_id, updated_at, id',       null),
  ('message_events_ws_created_idx',      'message_events',      'workspace_id, created_at, id',       null),
  ('campaign_runs_ws_updated_idx',       'campaign_runs',       'workspace_id, updated_at, id',       null),
  ('journeys_ws_updated_idx',            'journeys',            'workspace_id, updated_at, id',       null),
  ('journey_enrollments_ws_updated_idx', 'journey_enrollments', 'workspace_id, updated_at, id',       null),
  ('orders_ws_updated_idx',              'orders',              'workspace_id, updated_at, id',       null),
  ('conversions_ws_computed_idx',        'conversions',         'workspace_id, computed_at, id',      null),
  ('link_clicks_ws_occurred_idx',        'link_clicks',         'workspace_id, occurred_at, id',      null),
  ('conversation_labels_ws_updated_idx', 'conversation_labels', 'workspace_id, updated_at, id',       null);

-- Partition index names: <partition>_<suffix of the parent index name>, at most 63 characters.
create or replace function pg_temp.ops_child_index_name(p_partition text, p_parent_index text, p_table text)
returns text language sql immutable
as $$ select left(p_partition || substr(p_parent_index, length(p_table) + 1), 63) $$;

-- 1. Drop INVALID leftovers of an interrupted build (plain tables, and partition indexes).
--    An invalid PARENT index of a partitioned table is kept: step 3 finishes it.
select format('drop index concurrently if exists public.%I', ic.relname)
  from pg_index i
  join pg_class ic on ic.oid = i.indexrelid
  join pg_class t on t.oid = i.indrelid
  join pg_namespace n on n.oid = t.relnamespace and n.nspname = 'public'
  left join pg_inherits pi on pi.inhrelid = t.oid
  left join pg_class parent on parent.oid = pi.inhparent
 where not i.indisvalid and ic.relkind = 'i'
   and (ic.relname in (select name from ops_wanted_indexes)
        or exists (select 1 from ops_wanted_indexes w
                    where w.tbl = parent.relname and ic.relname = pg_temp.ops_child_index_name(t.relname, w.name, w.tbl)))
\gexec

-- 2. Plain tables.
select format('create index concurrently if not exists %I on public.%I (%s)%s',
              w.name, w.tbl, w.cols, coalesce(' where ' || w.pred, ''))
  from ops_wanted_indexes w join pg_class t on t.relname = w.tbl and t.relnamespace = 'public'::regnamespace
 where t.relkind = 'r'
 order by w.name
\gexec

-- 3. Partitioned tables: parent index ON ONLY, then each partition CONCURRENTLY, then attach.
select format('create index if not exists %I on only public.%I (%s)%s',
              w.name, w.tbl, w.cols, coalesce(' where ' || w.pred, ''))
  from ops_wanted_indexes w join pg_class t on t.relname = w.tbl and t.relnamespace = 'public'::regnamespace
 where t.relkind = 'p'
 order by w.name
\gexec

-- Partitions that have no index attached to the parent index yet.
create temporary table if not exists ops_pending_partitions (parent_index text, tbl text, part regclass, child_index text);
truncate ops_pending_partitions;
insert into ops_pending_partitions
select w.name, w.tbl, c.oid::regclass, pg_temp.ops_child_index_name(c.relname, w.name, w.tbl)
  from ops_wanted_indexes w
  join pg_class t on t.relname = w.tbl and t.relnamespace = 'public'::regnamespace and t.relkind = 'p'
  join pg_inherits h on h.inhparent = t.oid
  join pg_class c on c.oid = h.inhrelid
 where not exists (
         select 1 from pg_inherits ih join pg_index ci on ci.indexrelid = ih.inhrelid
          where ih.inhparent = to_regclass('public.' || quote_ident(w.name)) and ci.indrelid = c.oid);

select format('create index concurrently if not exists %I on %s (%s)%s',
              p.child_index, p.part, w.cols, coalesce(' where ' || w.pred, ''))
  from ops_pending_partitions p join ops_wanted_indexes w on w.name = p.parent_index
 order by p.parent_index, p.part::text
\gexec

select format('alter index public.%I attach partition public.%I', p.parent_index, p.child_index)
  from ops_pending_partitions p
 where to_regclass('public.' || quote_ident(p.child_index)) is not null
 order by p.parent_index, p.part::text
\gexec

-- 4. Check: every index exists and is valid. Otherwise stop with the names (run the script again).
do $$
declare missing text;
begin
  select string_agg(w.name, ', ' order by w.name) into missing
    from ops_wanted_indexes w
    left join pg_class ic on ic.relname = w.name and ic.relnamespace = 'public'::regnamespace
    left join pg_index i on i.indexrelid = ic.oid
   where i.indexrelid is null or not i.indisvalid;
  if missing is not null then
    raise exception 'These indexes are missing or not finished: %. Run db/ops/concurrent-indexes.sql again.', missing;
  end if;
  raise warning 'All % large-table indexes of migrations 104-108 are built and valid. You can apply the migrations now.',
    (select count(*) from ops_wanted_indexes);
end $$;
