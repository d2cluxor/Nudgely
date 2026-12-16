# PLATFORM — Build Plan (planning pack, 15 Dec 2026)

Multi-channel engagement + marketing automation SaaS for Indian D2C brands (KwikEngage / Retner / Interakt category). **Nothing is built yet** — this is the full plan, written by 6 expert teams (18 roles) and cross-checked by an integrator. "PLATFORM" is a placeholder name.

Labels used everywhere: `[DIGEST §x][TAG]` competitor fact · `HYPOTHESIS` price · `ESTIMATE` effort/cost · `[EXT-VERIFY]` external rule (Meta, Shopify, TRAI, DPDP, CERT-In) still to confirm.

## Read in this order
| # | Doc | Team | Words | What's inside |
|---|---|---|---|---|
| 00 | [Assumptions & decisions](docs/00-assumptions-and-decisions.md) | Integrator | 1.1k | Stack, channel routes, phase scope, binding conflict resolutions, canonical table names |
| 01 | [Product strategy & positioning](docs/01-product-strategy-and-positioning.md) | Product | 10.6k | ICP, personas, positioning vs 13 competitors, wedge, pricing hypothesis, GTM, name candidates |
| 02 | [PRD v2](docs/02-product-requirements-v2.md) | Product | 12.7k | Roles matrix, FR-IDs by module, NFRs, user journeys, compliance |
| 03 | [P1 feature specs](docs/03-feature-specs-p1.md) | Product | 12.8k | 20 specs with Given/When/Then, 6 prebuilt playbooks, 10 spikes |
| 04 | [Architecture v2](docs/04-architecture-v2.md) | Architecture | 6.3k | C4 diagrams, event pipeline, Trigger.dev topology, adapters, ADR-001…017 |
| 05 | [Database design](docs/05-database-design.md) | Architecture | 6.3k | ER diagrams, table catalogue, RLS model, partitioning |
| 06 | [API & webhooks](docs/06-api-and-webhooks.md) | Architecture | 3.8k | REST v1, scoped API keys, signed webhooks, ~24h retries, DLQ, replay |
| 07 | [Channels & compliance](docs/07-channels-and-compliance.md) | Messaging | 10.8k | WhatsApp Cloud API (Tech Provider), email, DLT SMS, 3 consent purposes, DPDP |
| 08 | [Journey engine](docs/08-journey-engine.md) | Messaging | 9.3k | Journey JSON schema, versioning, execution, P1 playbook JSON |
| 09 | [UI/UX design system](docs/09-ui-ux-design-system.md) | UX | 16.2k | 61 app + 15 admin screens, onboarding (M1/M2), tokens with WCAG ratios |
| 10 | [Security & privacy](docs/10-security-and-privacy.md) | Security | 12.1k | 32-row STRIDE, RLS, KMS envelope encryption, erasure, DPA, SOC2/ISO roadmap |
| 11 | [QA & test strategy](docs/11-qa-and-test-strategy.md) | QA | 12.2k | 468 test cases (60 RLS), perf + chaos tests, P1 Definition of Done |
| 12 | [DevOps & observability](docs/12-devops-deployment-observability.md) | SRE | 8.4k | Envs, CI/CD, 17 migration rules, backups, 37 alerts, 33 runbooks, cost model |
| 13 | [Billing & wallet](docs/13-billing-and-wallet.md) | Billing | 10.4k | Plans, Razorpay + Shopify billing, wallet ledger, GST, margins, **the SLA table** |
| 14 | [Analytics & attribution](docs/14-analytics-and-attribution.md) | Messaging/Data | 6.1k | Last-click 1-day default, metrics definitions, honest-reporting rules |
| 15 | [AI features & MCP](docs/15-ai-features-plan.md) | AI | 8.8k | P2 AI copy/bot/copilot, 46-tool MCP server, AI unit economics |
| 16 | [Roadmap & sprints](docs/16-roadmap-and-sprints.md) | Delivery | 7.6k | 81 eng-week P1, 7 sprints, team-size scenarios, solo cut-down |
| 17 | [Risks & open decisions](docs/17-risks-and-open-decisions.md) | Delivery | 7.9k | 50 risks, **37 owner decisions**, 34-row decision log |

## Database (`db/`)
- `migrations/001–012` + `seed/001_seed.sql` — 80 tables (68 tenant), 168 RLS policies, composite tenant FKs, append-only audit/ledger/consent history.
- `tests/run_validation.sh` + `rls_isolation_test.sql` — 39 checks. Last run: **all pass, 0 tenant-hygiene problems** on Postgres 16.15 (see `db/VALIDATION.md` (repo root)).

## Research (`research/`)
- `research-digest.md` — competitor facts from 13 brands (the only source docs may cite).
- `prior-chat-transcript.txt` — the earlier research conversation.

## Integrator cross-check (what was fixed)
- Ran all migrations independently; added `012_integrator_additions.sql` for tables the docs needed but SQL lacked (wallet holds, billing profiles, invoice lines, rate cards, onboarding/notification/user preferences) and doc 07's column requests.
- `meta_rate_cards` (doc 13) + `channel_rate_cards` (doc 09) merged into one table.
- "MTU" defined as monthly messages handled (MMH).
- Cross-team issues added to doc 17 as OD-26…OD-37 and DL-31…DL-34.

## Most urgent owner actions
1. Confirm with Meta the (unverified) **31 Dec 2026 INR-billing deadline** — doc 17 OD-10.
2. Choose the **legal entity** for Meta / Shopify / Razorpay contracts (sole proprietorship flagged) — OD-03.
3. Team size & budget → picks the timeline (6 builders ≈ 14 wks; solo ≈ 48 eng-weeks cut-down) — doc 16.
4. Final product name, direct Tech Provider vs BSP, DPDP counsel — OD-01, OD-04, doc 10.
