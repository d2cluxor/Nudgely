#!/usr/bin/env bash
# Re-creates platform_test on a running PG16 at $PGHOST:$PGPORT, applies all migrations + seed twice
# (idempotency), prints stats and runs the RLS isolation test. Exit code != 0 on any failure.
set -euo pipefail
cd "$(dirname "$0")/.."
BIN=${PGBIN:-/usr/lib/postgresql/16/bin}
export PGHOST=${PGHOST:-/tmp/pgarch} PGPORT=${PGPORT:-55433} PGUSER=${PGUSER:-postgres}
P="$BIN/psql -X -q -v ON_ERROR_STOP=1"
export PGOPTIONS='-c client_min_messages=warning'
$P -c "drop database if exists platform_test" -c "create database platform_test"
echo "--- pass 1: apply migrations + seed (fresh database)"
for f in migrations/[0-9]*.sql seed/001_seed.sql; do $P -d platform_test -f "$f" >/dev/null && echo "OK $f"; done
echo "--- pass 2: re-apply all files (idempotency)"
V1=$($P -d platform_test -At -c "select string_agg(key || '=' || version, ',' order by key) from playbooks")
for f in migrations/[0-9]*.sql seed/001_seed.sql; do $P -d platform_test -f "$f" >/dev/null && echo "OK (re-run) $f"; done
V2=$($P -d platform_test -At -c "select string_agg(key || '=' || version, ',' order by key) from playbooks")
if [ "$V1" != "$V2" ]; then echo "FAIL: re-running the seed changed playbook versions ($V1 -> $V2)"; exit 1; fi
echo "OK playbook versions unchanged by re-run"
echo "--- stats"
$P -d platform_test -At <<'SQL'
select 'base tables (excl. partitions): ' || count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition;
select 'partitioned parents: ' || string_agg(relname, ', ' order by relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='p';
select 'table partitions: ' || count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relispartition;
select 'tenant tables (workspace_id NOT NULL, parents): ' || count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition and exists (select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='workspace_id' and a.attnotnull);
select 'tables with RLS enabled+forced (incl. partitions): ' || count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and c.relrowsecurity and c.relforcerowsecurity;
select 'tables with RLS enabled (any): ' || count(*) || ' of ' || (select count(*) from pg_class c2 join pg_namespace n2 on n2.oid=c2.relnamespace where n2.nspname='public' and c2.relkind in ('r','p')) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and c.relrowsecurity;
select 'policies: ' || count(*) from pg_policies where schemaname='public';
select 'security definer functions (owner): ' || string_agg(p.proname || '(' || pg_get_userbyid(p.proowner) || ')', ', ' order by p.proname) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='app' and p.prosecdef;
select 'roles: ' || string_agg(rolname || '(bypassrls=' || rolbypassrls || ')', ', ' order by rolname) from pg_roles where rolname like 'app\_%';
select 'seed: plans=' || (select count(*) from plans) || ', playbooks=' || (select count(*) from playbooks) || ', roles=' || (select count(*) from roles) || ', feature_flags=' || (select count(*) from feature_flags);
select 'hygiene problems: ' || count(*) from app.tenant_hygiene_report();
SQL
echo "--- all tables"
$P -d platform_test -At -c "select string_agg(relname, ', ' order by relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition"
echo "--- rls_isolation_test.sql"
PGOPTIONS='' $BIN/psql -X -v ON_ERROR_STOP=1 -d platform_test -f tests/rls_isolation_test.sql 2>&1 \
  | sed -E 's/^psql:tests\/rls_isolation_test.sql:[0-9]+: NOTICE:  //'
echo "exit=${PIPESTATUS[0]}"
