# DB validation — migrations 001–011 + seed + RLS isolation test

Date: 15 Dec 2026. Throwaway local cluster; nothing deployed. This proves the SQL compiles and the
tenant-isolation rules (doc 00 §6.6, D8) hold on **PostgreSQL 16.15**. It does not prove Supabase-specific
behaviour (Supavisor pooling, the Supabase `postgres` role's attributes, Storage) — see "Not covered".

Run history: first run (001–010) passed T01–T20. Migration `011_cross_team_additions.sql` was then added for the
Messaging (docs 07/08/14), Product (docs 02/03) and Security (doc 10) requests, seed playbooks were regenerated from
doc 08 §8 JSON, the `message_charges → messages` FK was removed for retention reasons (doc 05 §7), and the **whole suite was re-run from a fresh database** — output below is from that re-run.

## Commands

Script: `db/tests/run_validation.sh` (same steps; used for the final run). Manual equivalent:

```bash
useradd -m pgtest                                  # initdb refuses to run as root
mkdir -p /tmp/pgarch && chown pgtest /tmp/pgarch
su pgtest -c "/usr/lib/postgresql/16/bin/initdb -D /tmp/pgarch/data -U postgres --auth=trust -E UTF8"
su pgtest -c "/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pgarch/data -o '-p 55433 -k /tmp/pgarch' -l /tmp/pgarch/pg.log start"

P="/usr/lib/postgresql/16/bin/psql -h /tmp/pgarch -p 55433 -U postgres -X -q -v ON_ERROR_STOP=1"
export PGOPTIONS='-c client_min_messages=warning'
$P -c "drop database if exists platform_test" -c "create database platform_test"
for f in db/migrations/[0-9]*.sql db/seed/001_seed.sql; do $P -d platform_test -f $f; done   # pass 1
for f in db/migrations/[0-9]*.sql db/seed/001_seed.sql; do $P -d platform_test -f $f; done   # pass 2 (idempotency)
$P -d platform_test -f db/tests/rls_isolation_test.sql
su pgtest -c "/usr/lib/postgresql/16/bin/pg_ctl -D /tmp/pgarch/data stop -m fast"        # cluster stopped after run
```

## Result summary

| Check | Result |
|---|---|
| 11 migrations + seed, fresh DB, `ON_ERROR_STOP=1` | **PASS** (0 errors) |
| Re-apply all files a second time (idempotency) | **PASS** |
| Tables created (excl. partitions) | **73** = 51 canonical (doc 00 §9; `ai_*` reserved, not created) + 22 new (doc 05 §3) |
| Partitioned parents | 4: `messages`, `message_events`, `inbound_events`, `domain_events` (Dec 2026–Mar 2027 + default = 20 partitions) |
| Tenant tables (`workspace_id NOT NULL`) | 63, all RLS ENABLE + FORCE with `tenant_isolation` policy |
| RLS enabled | 93 of 93 tables incl. partitions and global tables |
| App roles | `app_ingress`, `app_user`, `app_admin`, `app_definer` — all `NOBYPASSRLS` |
| SECURITY DEFINER functions | 10 (9 owned by no-login `app_definer`, consent projection trigger owned by migration owner) |
| Seed | 5 plans (HYPOTHESIS prices), 6 P1 playbooks (doc 08 JSON, node types checked), 6 roles, 5 flags |
| `app.tenant_hygiene_report()` | **0 problems** (negative control T20 shows it does flag a bad table) |
| `rls_isolation_test.sql` | **39 PASS lines, 0 FAIL (T01–T26), exit 0** |

## Raw output (re-run after 011)

```text
--- pass 1: apply migrations + seed (fresh database)
OK migrations/001_extensions_and_tenancy.sql
OK migrations/002_commerce.sql
OK migrations/003_audience_and_consent.sql
OK migrations/004_messaging.sql
OK migrations/005_automation.sql
OK migrations/006_analytics.sql
OK migrations/007_developer.sql
OK migrations/008_billing.sql
OK migrations/009_rls_policies.sql
OK migrations/010_audit_and_guards.sql
OK migrations/011_cross_team_additions.sql
OK seed/001_seed.sql
--- pass 2: re-apply all files (idempotency)
OK (re-run) migrations/001_extensions_and_tenancy.sql
OK (re-run) migrations/002_commerce.sql
OK (re-run) migrations/003_audience_and_consent.sql
OK (re-run) migrations/004_messaging.sql
OK (re-run) migrations/005_automation.sql
OK (re-run) migrations/006_analytics.sql
OK (re-run) migrations/007_developer.sql
OK (re-run) migrations/008_billing.sql
OK (re-run) migrations/009_rls_policies.sql
OK (re-run) migrations/010_audit_and_guards.sql
OK (re-run) migrations/011_cross_team_additions.sql
OK (re-run) seed/001_seed.sql
--- stats
base tables (excl. partitions): 73
partitioned parents: domain_events, inbound_events, message_events, messages
table partitions: 20
tenant tables (workspace_id NOT NULL, parents): 63
tables with RLS enabled+forced (incl. partitions): 89
tables with RLS enabled (any): 93 of 93
policies: 155
security definer functions (owner): apply_consent_event(postgres), authenticate_api_key(app_definer), due_webhook_deliveries(app_definer), get_workspace_data_key(app_definer), ingest_inbound_event(app_definer), pending_inbound_events(app_definer), put_workspace_data_key(app_definer), resolve_short_link(app_definer), resolve_workspace_for_ingress(app_definer), undispatched_domain_events(app_definer)
roles: app_admin(bypassrls=false), app_definer(bypassrls=false), app_ingress(bypassrls=false), app_user(bypassrls=false)
seed: plans=5, playbooks=6, roles=6, feature_flags=5
hygiene problems: 0
--- all tables
admin_users, api_keys, attribution_settings, attribution_touches, audit_logs, campaign_runs, campaigns, channel_account_status_events, channel_accounts, checkouts, cod_confirmations, consent_events, consent_notices, consents, contact_cod_stats, contact_identities, contacts, conversions, daily_metrics, domain_events, erasure_requests, export_jobs, feature_flags, fulfillments, idempotency_keys, inbound_event_keys, inbound_events, inbound_events_unrouted, inbound_keyword_rules, inbound_messages, invitations, invoices, journey_enrollments, journey_step_runs, journey_versions, journey_wait_tokens, journeys, message_charges, message_events, messages, messaging_policies, notifications, order_items, orders, partners, payment_links, payment_transactions, plans, platform_audit_logs, playbooks, product_variants, products, provider_credentials, roles, segment_members, segments, short_links, stores, subscriptions, suppression_list, template_versions, templates, usage_counters, users, wallet_ledger, wallets, webhook_dead_letters, webhook_deliveries, webhook_endpoints, workspace_keys, workspace_members, workspace_settings, workspaces
--- rls_isolation_test.sql
Pager usage is off.
== Fixtures loaded
PASS T01a: composite FK rejects A segment -> B contact
PASS T01b: composite FK rejects messages.contact_id across tenants (old-schema gap fixed)
PASS T02: workspace A reads only its own rows (contacts, messages, api_keys, audit_logs, workspaces, stores)
PASS T03: A cannot INSERT a row into workspace B (RLS WITH CHECK)
PASS T04: UPDATE/DELETE on B rows touch 0 rows
PASS T05: workspace_id cannot be changed to another tenant
PASS T06: A can insert into its own workspace
PASS T07: direct partition access denied (messages_p202612)
PASS T08a: app_user UPDATE audit_logs denied
PASS T08b: app_user DELETE audit_logs denied
PASS T08c: app_user UPDATE wallet_ledger denied
PASS T08d: app_user DELETE consent_events denied
PASS T08e: consents is read-only for app_user (projection only)
PASS T09: consent_events -> consents projection (grant, STOP withdraw) and cross-tenant write blocked
PASS T10: wallet_balances derived from wallet_ledger = 999.1369
PASS T11: authenticate_api_key verifies hash; A cannot read B keys
PASS T12: without app.workspace_id the app role sees 0 contacts
PASS T13: workspace B cannot read A contacts, consents, ledger
PASS T14: ingress routes by shop/phone id, dedupes, parks unknown accounts, and cannot SELECT
PASS T15: direct ingress INSERT allowed only for the workspace in context
PASS T16: app_admin reads across tenants only with a reason GUC, read-only, no credentials
PASS T17a: UPDATE audit_logs blocked by trigger even for superuser
PASS T17b: DELETE audit_logs blocked by trigger even for superuser
PASS T17c: TRUNCATE audit_logs blocked by trigger
PASS T17d: DELETE wallet_ledger blocked by trigger even for superuser
PASS T18: audit trigger logged api_keys inserts with key_hash redacted
PASS T19: tenant_hygiene_report() = 0 problems (RLS forced, NOT NULL workspace_id, (workspace_id,id) unique, composite FKs)
== ALL RLS / GUARD TESTS PASSED (T01-T19)
PASS T20: negative control — hygiene report flags a non-compliant table (2 problems)
== NEGATIVE CONTROL PASSED
PASS T21a: app_user cannot SELECT workspace_keys; A stores+reads its key only via definer functions (v1)
PASS T21b: B cannot obtain A's key via the function; rotation keeps exactly one active key
PASS T21c: no workspace GUC -> key functions refuse
PASS T21d: one active key per workspace (A v1, B v2), old B key retired
PASS T22a: app_ingress resolves shop/phone -> workspace, writes unrouted rows, cannot read either table
PASS T22b: EXECUTE on resolve_workspace_for_ingress is app_ingress-only; app_user cannot write unrouted
PASS T23: notifications visible only to their user within the workspace
PASS T24a: cod_confirmations / payment_links reject cross-tenant order/contact refs
PASS T24b: A cannot see B COD rows; settings tables tenant-bound; attribution default = last click 1 day
PASS T25: skipped events need a known skip_reason; commerce_action allowed and used by cod_confirmation playbook
PASS T26: tenant_hygiene_report() = 0 problems including 011 tables
== 011 ADDITIONS TESTS PASSED (T21-T26)
exit=0
```

## What the tests prove

- **Cross-tenant read** (T02, T12, T13): workspace A sees only A rows (contacts, messages [partitioned], api_keys, audit_logs, workspaces, stores, consents, wallet_ledger); no GUC ⇒ 0 rows.
- **Cross-tenant write** (T03–T05, T09, T15, T24): INSERT into B rejected by RLS WITH CHECK; UPDATE/DELETE of B rows hit 0 rows; workspace_id cannot be moved.
- **Composite FKs** (T01, T24): rows in A cannot reference B contacts/orders even as superuser — fixes the old `messages.contact_id` gap [DIGEST §17].
- **Partitions** (T07): direct partition access denied.
- **Append-only** (T08, T17): UPDATE/DELETE on `audit_logs`, `wallet_ledger`, `consent_events` denied by grants; trigger blocks UPDATE/DELETE/TRUNCATE even for the superuser.
- **Consent ledger** (T09), **wallet** (T10), **API keys** (T11), **admin reason GUC** (T16), **audit redaction** (T18).
- **Ingress** (T14, T15, T22): routing via `app.ingest_inbound_event` / `app.resolve_workspace_for_ingress` (EXECUTE for `app_ingress` only); ingress is insert-only on `inbound_events` and `inbound_events_unrouted`, cannot SELECT anything, cannot read `workspace_keys`.
- **workspace_keys** (T21): no direct SELECT for any app role; `get/put_workspace_data_key` only work for the workspace in the GUC; B cannot get A's wrapped key; rotation leaves one active key.
- **notifications** (T23): restrictive policy — a member sees only their own notifications.
- **Skip reasons + commerce_action** (T25): `skipped` events require a known `skip_reason`; seeded COD playbook uses `commerce_action`.

## Not covered (open)

1. Supabase specifics: whether the Supabase `postgres` role can create `app_definer` and transfer function ownership exactly as on vanilla PG16 [EXT-VERIFY]; Supavisor transaction-mode + `set_config(..., true)` under load.
2. Performance: no load test; RLS predicate cost on 10M+ row partitions not measured.
3. Better Auth tables (schema `auth_ba`) are generated by its CLI and are not part of these migrations.
4. Doc 07 §17 column requests not in the integrator notes (`contact_identities.wa_last_inbound_at`, `template_versions.requested_category` etc.) are not yet applied — listed in doc 05 §10.

## Integrator re-run (15 Dec 2026, after migration 012)

Independent re-run by the integrator on a fresh Postgres 16.15 cluster (port 55440), using `db/tests/run_validation.sh` unchanged:
- Migrations 001–012 + seed applied twice (fresh + idempotent re-apply): no errors.
- 80 base tables (68 tenant tables with `workspace_id NOT NULL`), 168 RLS policies.
- `app.tenant_hygiene_report()` = 0 problems (first attempt flagged `channel_rate_cards` without RLS; fixed with RLS enabled + forced and a global read policy).
- RLS isolation test: 39/39 PASS (T01–T26 incl. negative control T20). Exit code 0.
