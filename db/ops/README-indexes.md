# Building big indexes without stopping writes

Every migration runs inside one transaction. `CREATE INDEX` inside a transaction locks the table
against writes until the index is built. On a small database that takes a moment. On a big one
(millions of messages, delivery events, link clicks, orders) it can block sending, webhooks and
the inbox for minutes.

`db/ops/concurrent-indexes.sql` builds those indexes ahead of time with
`CREATE INDEX CONCURRENTLY`, which lets writes carry on. The migrations then find the indexes
already there and skip them (`create index if not exists`).

## Which indexes

Only migration 107 (warehouse export) adds indexes to existing, big tables:

| Table               | Index                                 | Partitioned |
| ------------------- | ------------------------------------- | ----------- |
| contacts            | `contacts_ws_updated_idx`             | no          |
| contacts            | `contacts_ws_erased_idx` (partial)    | no          |
| consents            | `consents_ws_updated_idx`             | no          |
| consent_events      | `consent_events_ws_created_idx`       | no          |
| messages            | `messages_ws_updated_idx`             | yes         |
| message_events      | `message_events_ws_created_idx`       | yes         |
| campaign_runs       | `campaign_runs_ws_updated_idx`        | no          |
| journeys            | `journeys_ws_updated_idx`             | no          |
| journey_enrollments | `journey_enrollments_ws_updated_idx`  | no          |
| orders              | `orders_ws_updated_idx`               | no          |
| conversions         | `conversions_ws_computed_idx`         | no          |
| link_clicks         | `link_clicks_ws_occurred_idx`         | no          |
| conversation_labels | `conversation_labels_ws_updated_idx`  | no          |

Migrations 104, 105, 106 and 108 only index tables they create themselves, which are empty when
they arrive, so they need nothing. (107's `campaigns_ws_updated_idx` line is a no-op: migration 019
already made an index with that name.) Migration 112 only adds small tables and columns.

## When to run it

Before `./deploy/update.sh` (or `pnpm db:migrate`) on a database that has not had migration 107
yet and has a lot of data: roughly more than a million rows in `messages` or `message_events`.
A fresh install does not need it: the migrations create the same indexes as before.

## How

```bash
psql "postgres://postgres:PASSWORD@localhost:5432/nudgely" -v ON_ERROR_STOP=1 -f db/ops/concurrent-indexes.sql
```

- Use `psql` (the script uses `\gexec`) as the role that runs migrations.
- Do not run it inside a transaction (no `psql -1`, no `begin`): `CONCURRENTLY` refuses that.
- It can take a while on big tables. Run it in `tmux` or `screen` so a dropped SSH session does
  not stop it. The apps keep running meanwhile.
- It waits at most 5 seconds for a lock (`lock_timeout`). If it stops with a lock timeout, run it
  again at a quieter time.
- It ends with `All 13 large-table indexes … are built and valid`. Then apply the migrations.

What it does:

1. Adds the three `updated_at` columns migration 107 adds (`campaign_runs`, `journey_enrollments`,
   `conversation_labels`). With a constant default this only changes the table's description.
2. Drops any INVALID index left by an earlier, interrupted run.
3. Plain tables: `CREATE INDEX CONCURRENTLY IF NOT EXISTS`.
4. `messages` and `message_events` (partitioned by month): creates the parent index `ON ONLY` the
   parent (instant; it starts invalid), builds the index on each partition `CONCURRENTLY`, and
   attaches each one to the parent index. When every partition is attached the parent index turns
   valid by itself. Partitions created later get the index automatically.
5. Checks that every index exists and is valid, and stops with the names if not.

## If it was interrupted

Run it again. It is safe to repeat: finished indexes are skipped, broken ones are rebuilt.

Migration 107 refuses to run while one of these indexes is unfinished (invalid). It stops with
"Unfinished index build: … Run db/ops/concurrent-indexes.sql again" instead of carrying on with a
broken index. To see the state yourself:

```sql
select c.relname, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid
 where c.relname ~ '_ws_(updated|erased|created|computed|occurred)_idx$' order by 1;
```

## Checked

On the test database: a fresh install from the migrations gives the same index definitions as
the script; a database stopped at migration 106 with a half-built `messages` index makes migration
107 stop with the message above; running the script finishes it, a second run does nothing, and
migrations 107, 108 and 112 then apply cleanly. A new monthly partition gets the index
automatically.
