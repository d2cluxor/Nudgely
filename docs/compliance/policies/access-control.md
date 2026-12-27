# Access control policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.15–5.18, 8.2–8.5, 8.18. SOC 2 CC6.1–CC6.3.

## 1. Principles

- **Least privilege.** Give the smallest access that lets a person do their job.
- **Need to know.** Brand personal data is opened by staff only to help that brand, with a
  written reason.
- **One person, one account.** No shared logins. Service accounts have one named owner.
- **Strong sign-in for power.** Anyone who can change many things must use two-step sign-in.
- **Remove fast.** Access ends the same day a person leaves or changes role.

## 2. Kinds of access

| Kind                                                                                                     | Who                              | How it is controlled                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brand dashboard (a brand's workspace)                                                                    | Brand's own team                 | Roles owner, admin, marketer, support, analyst, developer; every action checked with `can()` / `assertCan()` (`packages/core`); data walled by RLS (`db/migrations/009_rls_policies.sql`)                   |
| Platform console `/admin`                                                                                | Nudgely staff                    | Staff levels owner, developer, sales, support (`packages/db/src/staff.ts`, migration 041); all reads and writes through `SECURITY DEFINER` functions; two-step sign-in required (`apps/web/src/lib/mfa.ts`) |
| Opening a brand's dashboard as staff                                                                     | Developer, owner, assigned sales | Written reason required; staff joins as "Nudgely team"; the brand's audit log records it; `platform_audit_logs` records it                                                                                  |
| Agency / partner access                                                                                  | Partner users                    | Only brands linked to the partner (migration 069, `app_partner` role)                                                                                                                                       |
| Public REST API                                                                                          | Brand systems                    | API keys with scopes, never beyond the creator's role; only an HMAC of the key is stored (`packages/db/src/api-keys.ts`)                                                                                    |
| Phone app                                                                                                | Brand team members               | Paired from a signed-in web session by one-time code; token hash only; 30-day idle, 90-day max, 10 phones per person (migration 077)                                                                        |
| Production server (SSH)                                                                                  | Engineering lead + named deputy  | SSH keys only, password login off (`docs/DEPLOY.md` checklist); apps run as `deploy`, never root                                                                                                            |
| Database                                                                                                 | Apps and on-call engineer        | Separate login roles per app (`app_user`, `app_ingress`, `app_auth`…); none has `BYPASSRLS` for tenant data; superuser password only in the password manager                                                |
| GitHub repository                                                                                        | Engineers                        | Organisation accounts with two-factor required; branch protection on the main branch (owner to confirm settings)                                                                                            |
| Provider consoles (Meta, Shopify Partner, Razorpay, Resend, hosting, DNS, Google Cloud, Expo, Anthropic) | Named staff                      | Personal accounts with two-factor where offered; listed in `../asset-inventory.md`                                                                                                                          |

## 3. Joining, changing, leaving

**Joining.** The person's manager asks for access in writing (issue or chat message) naming the
system and level. The security lead or system owner grants it. For the console, an owner adds
the person on **Nudgely team** after they sign up. Record the request and the grant.

**Changing role.** Remove access that the new role does not need on the day of the change.

**Leaving.** Within 24 hours of the last working day (sooner if the exit is not friendly):

1. Remove from the console team and from every brand they joined as "Nudgely team".
2. Remove from GitHub, the hosting provider, DNS, Meta Business, Shopify Partner, Razorpay,
   Resend, Google Cloud, Expo, Anthropic and the password manager.
3. Remove their SSH key from the server.
4. Rotate any shared secret they could read (server `.env.local` values such as
   `BETTER_AUTH_SECRET`, `API_KEY_PEPPER_BASE64`, provider app secrets) if they had server access.
   See `cryptography-and-keys.md` §5.
5. Sign out their sessions and phones ("sign out everywhere").
6. Record each step in the offboarding checklist (`hr-security.md` §5).

## 4. Sign-in rules

- **Passwords:** 12 to 128 characters, checked against breached-password lists
  (`apps/web/src/lib/auth.ts`, Have I Been Pwned plugin), stored with scrypt by Better Auth.
- **Two-step sign-in (authenticator app, RFC 6238):** required for all Nudgely staff before the
  console opens; asked again at least every 12 hours; five wrong codes end the session; staff
  cannot turn it off (`apps/web/src/lib/mfa.ts`, `mfa-policy.ts`). Offered to every brand user.
- **Target:** two-step sign-in required for brand owners and admins (security plan §5.3). Today
  it is offered, not forced — see gap G-17 in `../gap-assessment.md`.
- **Sessions:** 12-hour sliding idle timeout (`auth.ts`). Changing the password or "sign out
  everywhere" also signs out linked phones.
- **Auth rate limits:** Better Auth limits plus Nginx limit on `/api/auth/` (`deploy/nginx/nudgely.conf`).
- **Provider and admin tools:** two-factor on every account that offers it. Hardware keys or
  passkeys are preferred for the owner, GitHub and hosting accounts.

## 5. Privileged access

- Privileged = SSH to production, the database superuser, console owner level, GitHub admin,
  hosting and DNS admin, Meta Business admin.
- At most two people hold each privileged access at a time (a holder and a deputy), named in
  `../asset-inventory.md`.
- Privileged tools (for example `psql` as `postgres`) are used only for maintenance and
  incidents. Note each use in the change log or incident record.
- The database superuser is never used by the apps.

## 6. Access reviews

| Review                                                                                            | How often                                                             | Who does it           | Where it is recorded                        |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------- | ------------------------------------------- |
| Nudgely staff (console levels)                                                                    | Quarterly                                                             | Security lead + owner | Console → Compliance → Access reviews (C11) |
| Outside systems (GitHub, hosting, Meta, Shopify Partner, Razorpay, Resend, DNS, password manager) | Quarterly                                                             | Security lead         | Same review, with screenshots attached      |
| Each brand's own team                                                                             | Brand owners are asked quarterly                                      | Brand owner           | Settings → Team → Access review (C11)       |
| API keys and webhook endpoints                                                                    | At the staff review: keys unused for 90 days are flagged to the brand | Security lead         | Review notes                                |

For each person the reviewer marks keep, change or remove, and acts on removals within 5 working
days. The review is evidence only when it shows who reviewed, when, and what changed.

## 7. Source code access

Repository access is read-write for engineers only. Secrets are never committed. Production
secrets live only in the server's `.env.local` files (mode 600) and the password manager.
