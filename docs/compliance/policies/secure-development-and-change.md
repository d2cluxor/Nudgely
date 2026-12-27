# Secure development and change management policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Engineering lead — name>                                  |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.8, 8.4, 8.8, 8.9, 8.19, 8.25–8.34. SOC 2 CC7.1, CC8.1, CC5.2.

## 1. Security by design

- New features start from the security rules already built into the code (README "Rules that the
  code enforces"):
  - Only `packages/db` may import a Postgres client (ESLint `no-restricted-imports` in
    `eslint.config.mjs`).
  - Every query runs inside `withWorkspace()` / `withUser()` / `withRole()`, which set the
    workspace with `set_config(..., true)` for row-level security
    (`packages/db/src/with-workspace.ts`).
  - Every new tenant table has `workspace_id NOT NULL`, forced RLS and a composite foreign key;
    `app.tenant_hygiene_report()` (migrations 010, 069, 077) must stay empty.
  - Every permission check uses `can()` / `assertCan()` from `@nudgely/core`.
  - Provider secrets go in the credential vault, never in plain columns.
  - Ingress checks the provider signature on the raw body before storing anything.
- A feature that handles new personal data, a new provider, or a new public endpoint gets a short
  security note in its pull request: what data, who can reach it, how it is checked. The
  security lead reads it.
- Security requirements for the app: OWASP ASVS Level 2 target (security plan §2.3).

## 2. Environments

| Environment | Where                                 | Data                                                  |
| ----------- | ------------------------------------- | ----------------------------------------------------- |
| Local       | Developer laptop, local Postgres      | Made-up data and seeds only; sandbox WhatsApp channel |
| CI          | GitHub Actions, throwaway Postgres 16 | Test fixtures only                                    |
| Production  | The VPS                               | Real data                                             |

- Production data is never copied to local or CI. Test data is made up (`db/seed/`, test fixtures).
- `ENABLE_SANDBOX_CHANNEL` must not be set in production (`docs/DEPLOY.md` checklist).
- A staging server is planned before the SOC 2 Type II window (gap G-20).

## 3. Making a change

1. Work on a branch. Every change reaches the main branch through a pull request.
2. CI must pass (`.github/workflows/ci.yml`):
   - format check (Prettier), lint (ESLint), typecheck, unit tests, build;
   - database job: applies every migration and the seed twice (idempotency), runs the RLS
     isolation test (`db/tests/rls_isolation_test.sql`), checks the tenant hygiene report is
     empty, and runs the database package tests (`db/tests/run_validation.sh`).
3. **Review:** another engineer approves the pull request before merge. The author may not
   approve their own change. When only one engineer exists, the owner or an outside reviewer
   reviews changes to auth, RLS, crypto, billing and the console; other changes may be
   self-merged with a written note, and this exception is recorded in the SoA (5.3).
4. **Branch protection** on the main branch: require a pull request, one approval and passing CI;
   block force-push (owner to switch on and screenshot — gap G-08).
5. Database changes are new numbered migration files. Never edit an applied migration.

## 4. Releasing

- Production updates run `deploy/update.sh`: it backs up the database, pulls the branch,
  installs with the frozen lockfile, applies migrations, builds and reloads with PM2. A failed
  build leaves the old version running.
- Record each production release (date, commit, who) — the Git log and the backup log on the
  server are the minimum record; a release note in the team channel is preferred.
- Emergency changes may skip review only to stop an active incident. Review them within 2
  working days and link them in the incident record.

## 5. Dependencies and vulnerabilities

- Dependencies are pinned in `pnpm-lock.yaml` and installed with `--frozen-lockfile`.
- **Planned (gap G-07):** secret scanning (gitleaks), static analysis (Semgrep), dependency
  vulnerability scanning (OSV or `pnpm audit`) in CI, pinning third-party Actions by commit SHA
  (TODO already noted in `ci.yml`), and GitHub Dependabot alerts.
- Patch times after a fix is available: critical 7 days, high 30 days, medium 90 days.
- Server: Ubuntu security updates applied at least monthly (unattended-upgrades recommended);
  Node 22 LTS (`.nvmrc`).
- External penetration test once a year and before the SOC 2 Type I audit (gap G-04).

## 6. Configuration

- Server set-up is written down step by step in `docs/DEPLOY.md`; Nginx and PM2 configs are in
  `deploy/`. Changes to them go through pull requests.
- Settings files are generated by `pnpm setup:local -- … --production` with fresh secrets (mode 600).
- Security headers: `apps/web/next.config.ts` (nosniff, frame deny, referrer policy, permissions
  policy) and Nginx (HSTS).

## 7. Outsourced development

Contractors follow this policy, work in our repository through pull requests, sign an NDA, and
get no production access unless approved by the owner.

## 8. Audit testing

Auditors and pentesters get read-only or test accounts. Tests that could affect production are
agreed in writing, scheduled, and watched by the engineering lead.
