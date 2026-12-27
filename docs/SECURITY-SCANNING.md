# Security scanning and supply-chain rules

This page explains the automatic security checks that run on every change to Nudgely, what to do
when one fails, how to record an exception, and the GitHub settings the owner must switch on by
hand. It closes gap G-07 in `docs/compliance/gap-assessment.md` once those settings are on.

## The short version

- Two workflows run on every pull request and every push to `main`: **CI**
  (`.github/workflows/ci.yml`) and **Security** (`.github/workflows/security.yml`). Security also
  runs every Monday morning and can be started by hand (Actions → Security → Run workflow).
- A red Security check means one of three things: a secret was found, risky code was found, or a
  dependency has a known vulnerability. Each section below says how to fix it.
- Exceptions are allowed, but each one is a small, reviewed change to a file in the repository,
  with a one-line reason. The security lead (or the owner, until one is named) approves it in the
  pull request review.

## What runs and when

| Check (job name, as shown in GitHub)                      | Workflow     | When                               | Fails the build?                                   |
| --------------------------------------------------------- | ------------ | ---------------------------------- | -------------------------------------------------- |
| `Lint, typecheck, unit tests, build`                      | CI           | Pull request, push to main         | Yes                                                |
| `Migrations, RLS isolation, tenant hygiene`               | CI           | Pull request, push to main         | Yes                                                |
| `Secret scan (gitleaks)`                                  | Security     | Pull request, push to main, weekly | Yes                                                |
| `Static analysis (Semgrep)`                               | Security     | Pull request, push to main, weekly | Yes, for ERROR-severity findings only              |
| `Vulnerable dependencies (OSV-Scanner)`                   | Security     | Pull request, push to main, weekly | Yes, unless accepted in `osv-scanner.toml`         |
| `Vulnerable dependencies (pnpm audit, production, high+)` | Security     | Pull request, push to main, weekly | Yes, for high or critical in production packages   |
| `Dependency review`                                       | Security     | Pull request                       | Yes (high or worse, or a GPL-3.0/AGPL licence)     |
| `CodeQL (javascript-typescript)`                          | Security     | Pull request, push to main, weekly | Results go to the Security tab                     |
| Dependabot version updates                                | `dependabot` | Mondays, opens pull requests       | No (the pull requests go through the checks above) |

`Dependency review` and `CodeQL` need GitHub's dependency graph and code scanning. Public
repositories have them free. For a private repository they need **GitHub Code Security**; until it
is bought and switched on these two jobs are skipped (they show as "skipped", which does not block
a merge). When it is on, add a repository variable `CODE_SECURITY_ENABLED` with the value `true`
(Settings → Secrets and variables → Actions → Variables).

### Secret scan (gitleaks)

Looks through **every commit in the history** (not only the latest files) for things that look
like passwords, API keys, tokens and private keys. A secret deleted in a later commit is still
readable in the history, so it still counts.

- Tool: gitleaks 8.30.1, downloaded from its GitHub release and checked against a fixed SHA-256
  before it runs. Settings: `.gitleaks.toml` (gitleaks' built-in rules plus our exceptions).
- The job log shows the file, line and commit of each finding, with the secret itself replaced by
  `REDACTED`. A redacted report is kept as a build artifact for 14 days when the job fails.

**When it fails:**

1. Treat the secret as leaked, even if the commit was never merged: rotate it at the provider
   (Meta, Shopify, Razorpay, Resend, the database, ...) first, then remove it from the code.
   Removing it from the code alone is not enough.
2. If it was pushed to `main`, tell the security lead. It may be an incident
   (`policies/incident-response.md`).
3. If it is not a real secret (a made-up key in a test, a public test vector, ordinary code that
   looks random), add an allowlist entry (below).

### Static analysis (Semgrep)

Reads the source code (it does not run it) looking for patterns that often lead to security bugs.

- Tool: Semgrep 1.190.0 in its official container image, pinned by digest.
- Rule sets from the Semgrep registry: `p/typescript`, `p/javascript`, `p/nodejs`, `p/react`,
  `p/nextjs`, `p/secrets`, `p/sql-injection`. These are fetched from semgrep.dev on each run, so
  new rules can appear without a change on our side.
- Our own rules in `.semgrep/nudgely.yml`, written for this codebase:

| Rule                                                         | What it stops                                                                                                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nudgely.sql.user-value-in-query-text`                       | A request, form or input value (`input.x`, `slug`, `name`, `userId`, ...) pasted into SQL text given to `.query()` instead of being passed as `$1`, `$2`.     |
| `nudgely.sql.string-argument-in-query-text` (warning)        | A string function argument pasted into SQL text. Safe today (all callers pass fixed SQL), shown so reviewers check new callers.                               |
| `nudgely.server-action.exported-helper-takes-user-id`        | Exporting a helper that takes a `userId` from a `'use server'` file. Every export there is a public endpoint, so anyone could call it with someone else's id. |
| `nudgely.server-action.non-async-export`                     | Exporting anything other than async functions and types from a `'use server'` file.                                                                           |
| `nudgely.react.dangerously-set-inner-html-without-sanitiser` | `dangerouslySetInnerHTML` without a sanitiser call or a `sanitised:` comment on the line above saying where the HTML comes from.                              |
| `nudgely.ingress.console-logs-body-or-secret`                | `console.*` in `apps/ingress` logging a request body, headers, token, secret or signature (they hold personal data and credentials).                          |
| `nudgely.crypto.hmac-compared-without-timing-safe-equal`     | Comparing an HMAC, signature or verify token with `===` or `Buffer.equals` instead of `timingSafeEqual`.                                                      |

Only **ERROR** findings fail the job. **WARNING** findings are printed in the job log and kept in
the `semgrep-report` artifact (JSON and SARIF) for review.

**When it fails:** open the job log; each finding has a file, line, rule id and a message that
says what to do. Fix the code. If you believe the finding is wrong, see "Semgrep exceptions".

### Vulnerable dependencies (OSV-Scanner and pnpm audit)

Both compare the exact package versions in `pnpm-lock.yaml` with public lists of known
vulnerabilities. They read the lockfile only; nothing is installed or run.

- **OSV-Scanner** 2.8.1 (Google; osv.dev database, which includes the GitHub advisories). Pinned
  binary with a fixed SHA-256. Covers every package, including development tools and the phone
  app. **Blocking:** every finding must be fixed or accepted in `osv-scanner.toml` with a reason
  and an expiry date. This gives a written, dated decision for every known vulnerability, which
  is the evidence auditors ask for (ISO 27001 A.8.8, SOC 2 CC7.1).
- **pnpm audit** (`pnpm audit --prod --audit-level=high`, npm's advisory database) is a second
  opinion limited to packages that ship in production. **Blocking** for high and critical only,
  so a medium advisory in a production package is handled through OSV's exception file and the
  patch times in `policies/secure-development-and-change.md` §5 rather than blocking every
  pull request at once.

A new advisory can turn the check red on a pull request that did not touch dependencies. That is
intended: someone must look at it. Either update the package in a separate pull request, or add a
dated exception, then re-run the check.

**When it fails:**

1. Find the package and advisory in the log (`GHSA-...` or `CVE-...`; the OSV link explains it).
2. Run `pnpm why <package> -r` to see which of our packages pull it in, and whether it is a
   production or a development dependency.
3. Fix it: update the direct dependency (`pnpm update <pkg> --filter <app>`), or, for a deep
   dependency, add a `pnpm.overrides` entry in the root `package.json`. Then commit the lockfile.
4. If no fix exists yet, or the vulnerable code cannot be reached by us, add an exception
   (below). Patch deadlines from the policy still apply: critical 7 days, high 30 days, medium
   90 days.

### Dependency review (pull requests only)

GitHub's own check of the dependencies a pull request **adds or changes**. It fails when a new or
updated package has a high or critical vulnerability, or uses GPL-3.0 or AGPL-3.0 (strong
copyleft licences could oblige us to publish our source code). It runs only when the dependency
graph is available (see above).

### CodeQL

GitHub's deeper code analysis (data flow from inputs to dangerous calls) with the
`security-extended` queries. Results appear under Security → Code scanning, where they can be
dismissed with a reason. Needs code scanning (see above).

### Pinned actions and Dependabot

- Every action in `.github/workflows/` is pinned to a full 40-character commit SHA, with the
  version it matches as a comment: `uses: actions/checkout@11d5960a... # v4.4.0`. A tag can be
  moved by whoever controls the action's repository; a commit SHA cannot. Never change a pin back
  to a tag.
- Downloaded tools (gitleaks, osv-scanner) are pinned by version and checked against a SHA-256 in
  the workflow's `env:` block; the Semgrep image is pinned by digest.
- `.github/dependabot.yml` opens pull requests every Monday: one grouped pull request for all npm
  minor and patch updates, one per major update, and one for GitHub Actions (it updates the SHA
  and the comment together). Dependabot waits 7 days after a version is published before
  proposing it, because most malicious releases are found and removed within days. Security
  updates (switched on in settings, below) are not delayed.
- Updating gitleaks, osv-scanner or Semgrep is a manual change: take the new version's checksum
  from its GitHub release (`*_checksums.txt` or `*_SHA256SUMS`) or the image digest from Docker
  Hub, and change both the version and the hash in `security.yml`.

## Exceptions (allowlists)

Every exception is a change to a file in this repository, made in a pull request, with a one-line
reason next to it. **The security lead approves it** in the pull request review (the owner until a
security lead is named; see gap G-01). An author may not approve their own exception. Keep
exceptions as narrow as possible: one value, one rule, one advisory, never a whole folder if it
can be avoided.

### gitleaks: `.gitleaks.toml`

Add the exact fake value (preferred) or a precise line pattern to an `[[allowlists]]` block, with a
comment saying which file it is in and why it is not a real secret:

```toml
[[allowlists]]
description = "Fake credentials used as fixtures in unit tests (not real keys)"
regexTarget = "match"
regexes = [
  # packages/db/src/helpdesk.test.ts: made-up Freshdesk key for the connect test.
  '''fd_key_12345678''',
]
```

Do not allowlist a real secret that has been rotated: it is still in the history. If history must
be cleaned, that is a separate, owner-approved operation.

Check locally with: `gitleaks git --config .gitleaks.toml --redact .`

### Semgrep exceptions

1. **Our own rules:** make the rule more precise in `.semgrep/nudgely.yml` (for example an extra
   `pattern-not`). Every rule should stay at zero ERROR findings on the main branch.
2. **One reviewed line:** add `// nosemgrep: <rule-id> -- <reason>` on the line before the
   finding. Use this only for a finding that is wrong for that specific line.
3. **A whole registry rule:** add `--exclude-rule <rule-id>` to the Scan step in `security.yml`
   with the reason in the comment above it, and record it in the table below.
4. **Paths:** `.semgrepignore` (not present today; Semgrep already skips files ignored by Git,
   such as `node_modules/`, `.next/` and `dist/`). Creating it replaces Semgrep's default ignore
   list, so start it with `:include .gitignore`.

Current registry-rule exclusions:

| Rule                                                                                               | Reason                                                                                                                                                                                                     | Review by |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account` | Fires on the placeholder text `{"type": "service_account", ...}` in `apps/web/src/components/rcs-forms.tsx`. Real service-account files contain a private key, which gitleaks' `private-key` rule catches. | Keep      |

Check locally with:

```bash
pip install semgrep==1.190.0
semgrep scan --metrics=off --config .semgrep --severity ERROR --error
```

### Vulnerable dependencies: `osv-scanner.toml`

```toml
[[IgnoredVulns]]
id = "GHSA-xxxx-xxxx-xxxx"
ignoreUntil = 2027-03-27T00:00:00Z # at most 90 days ahead
reason = "<package> <version>, reached via <path>; why it cannot be exploited here; what will fix it."
```

The scan fails again on the expiry date, which forces a fresh decision. `pnpm audit` has no
exception file; a high or critical production advisory must be fixed (an override in
`package.json` is a fix).

Current accepted vulnerabilities:

| Advisory            | Package                                                       | Why accepted                                                                                | Expires     |
| ------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------- |
| GHSA-g3hv-75wg-m249 | minimatch 10.2.6 via `apps/mobile` → expo → @expo/fingerprint | Build-time tool, hashes our own project files, never sees user input. Fix: minimatch 11.0.1 | 27 Mar 2027 |
| GHSA-c859-jr93-m5j4 | same                                                          | Same path; `minimatch.escape()` not used by us. Fix: minimatch 11.0.8                       | 27 Mar 2027 |

## GitHub settings the owner must switch on

These cannot be set from the repository files. Switch each on, then take a dated screenshot of the
settings page and file it as evidence (gap G-08, `evidence-calendar.md`).

### Repository: Settings → Advanced Security (or "Code security")

- **Dependency graph:** on.
- **Dependabot alerts:** on.
- **Dependabot security updates:** on (opens pull requests for vulnerable dependencies).
- **Grouped security updates:** on.
- **Secret scanning:** on.
- **Push protection:** on (GitHub refuses a push that contains a recognised secret; the person
  pushing must remove it or record a reason, which the security lead reviews).
- **Code scanning / CodeQL and dependency review** (private repositories need GitHub Code
  Security): when on, set the Actions variable `CODE_SECURITY_ENABLED=true`. Use the workflow in
  `security.yml`, not "default setup", so there is one configuration.

### Repository: Settings → Rules → Rulesets (or Branches → Branch protection rule) for `main`

- Require a pull request before merging, with **1 approval**.
- Dismiss stale approvals when new commits are pushed.
- Require approval of the most recent push (so an author cannot add commits after approval).
- Require conversation resolution before merging.
- **Require status checks to pass**, with "require branches to be up to date", and these checks,
  named exactly:
  - `Lint, typecheck, unit tests, build`
  - `Migrations, RLS isolation, tenant hygiene`
  - `Secret scan (gitleaks)`
  - `Static analysis (Semgrep)`
  - `Vulnerable dependencies (OSV-Scanner)`
  - `Vulnerable dependencies (pnpm audit, production, high+)`
  - `Dependency review` and `CodeQL (javascript-typescript)`, once Code Security is on
- **Block force pushes** and **restrict deletions**.
- Require linear history: optional (keeps the log simple; use squash or rebase merges).
- Do not allow bypassing the rules, including for administrators, except a named break-glass
  account used only under the emergency-change rule in `policies/secure-development-and-change.md`
  §4.

A check only appears in the list after it has run once, so merge this change (or run Security by
hand) before choosing the checks.

### Organisation: Settings → Authentication security

- **Require two-factor authentication** for everyone in the organisation (members who have not
  set it up are removed, so warn them first).

### Organisation and repository: Settings → Actions → General

- **Actions permissions:** "Allow enterprise, and select non-enterprise, actions and reusable
  workflows", with "Allow actions created by GitHub" and "Allow actions by Marketplace verified
  creators" ticked, plus this list for the rest: `pnpm/action-setup@*`. (Every action we use is
  from GitHub itself or listed here; the stricter choice is to list each action instead of
  allowing verified creators.)
- **Require actions to be pinned to a full-length commit SHA:** on, if GitHub offers it for the
  organisation.
- **Workflow permissions:** "Read repository contents and packages permissions" (read-only
  default token). Leave "Allow GitHub Actions to create and approve pull requests" **off**.
- **Fork pull request workflows:** require approval for first-time contributors (or all outside
  collaborators).

## Running the scanners locally

```bash
# Secrets in the full history (gitleaks release binary)
gitleaks git --config .gitleaks.toml --redact .

# Our Semgrep rules (blocking set) and the registry packs
pip install semgrep==1.190.0
semgrep scan --metrics=off --config .semgrep --severity ERROR --error
semgrep scan --metrics=off --config p/typescript --config p/nodejs --config p/react \
  --config p/secrets --config p/sql-injection --config .semgrep

# Vulnerable dependencies (osv-scanner release binary)
osv-scanner scan source --config osv-scanner.toml --lockfile pnpm-lock.yaml
pnpm audit --prod --audit-level=high
```
