# Cryptography and key management policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Engineering lead — name>                                  |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 8.24, 5.17, 8.11. SOC 2 CC6.1, CC6.7, C1.1.

## 1. Rules

1. Use only well-known algorithms from Node's built-in `crypto` module or trusted libraries. Never
   write our own cipher.
2. All traffic over public networks uses TLS 1.2 or higher (Nginx with Let's Encrypt
   certificates, renewed automatically by certbot; HSTS header in `deploy/nginx/nudgely-proxy.conf`).
3. Secrets are never stored in plain text in the database, in Git, or in logs.
4. Keys have an owner, a place, and a rotation rule (table in §4).

## 2. What is encrypted and how (as built)

| What                                             | How                                                                                                                                                                                                                       | Where in code                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Provider tokens and keys in the credential vault | AES-256-GCM per field; 96-bit random nonce; AAD = `workspace_id \| credential_id \| key_version \| field`, so a ciphertext cannot be moved to another row                                                                 | `packages/crypto/src/envelope.ts`, `packages/db/src/credentials.ts`           |
| Per-workspace data keys (DEKs)                   | Generated per workspace and stored only wrapped, with an encryption context of workspace and purpose; unwrapped by AWS KMS (production target) or a local key (`LOCAL_KEK_BASE64`, allowed only with `ALLOW_LOCAL_KEK=1`) | `packages/crypto/src/key-provider.ts`, `from-env.ts`                          |
| DEK cache                                        | In memory only, at most 5 minutes                                                                                                                                                                                         | README "Rules that the code enforces"                                         |
| Shopper identifiers for erasure and suppression  | HMAC-SHA256 with a per-workspace key derived from `erasure-v1\|workspace_id`; never stored                                                                                                                                | `packages/crypto/src/pseudonymise.ts`                                         |
| API keys, phone-app tokens, invitation tokens    | Only a hash is stored (HMAC-SHA256 with a server pepper for API keys and phone tokens; SHA-256 for invitations); shown once                                                                                               | `packages/crypto/src/api-keys.ts`, `packages/db/src/api-keys.ts`, `mobile.ts` |
| Outbound webhooks                                | HMAC-SHA256 signature over timestamp and body; 24-hour overlap on rotation                                                                                                                                                | `packages/crypto/src/webhook-signing.ts`                                      |
| Inbound webhooks                                 | Provider signature checked on the raw body before anything is stored; bad signature gets 401                                                                                                                              | `apps/ingress/src/lib/*.ts`                                                   |
| WhatsApp Flows endpoint private keys             | RSA private key sealed with AES-256-GCM under `FLOW_KEYS_SECRET`                                                                                                                                                          | `packages/crypto/src/flow-endpoint.ts`                                        |
| Two-step sign-in secrets and backup codes        | Encrypted by Better Auth with its secret                                                                                                                                                                                  | `db/migrations/043_two_factor.sql`                                            |
| Passwords                                        | scrypt (Better Auth)                                                                                                                                                                                                      | `apps/web/src/lib/auth.ts`                                                    |
| Whole database at rest                           | Depends on the VPS disk. **Not confirmed.** Target: provider disk encryption or LUKS                                                                                                                                      | Gap G-10                                                                      |
| Backups                                          | Files are mode 600; the off-server copy is not yet encrypted by us. Target: `rclone crypt` or provider-side encryption                                                                                                    | Gap G-09                                                                      |

## 3. Key storage

- Production secrets live in three files on the server: `apps/web/.env.local`,
  `apps/ingress/.env.local`, `apps/worker/.env.local`, mode 600, owned by `deploy`
  (`docs/DEPLOY.md` §3). A copy is kept in the company password manager vault
  `<vault name>`, readable only by the owner and the engineering lead.
- `LOCAL_KEK_BASE64` decrypts every stored provider token. Losing it means every brand
  reconnects; leaking it, together with a database copy, exposes every token. **Target:** move to
  AWS KMS (`KMS_TENANT_KEK_ID`, `KMS_ERASURE_HMAC_KEY_ID`) in an India region so the key never
  sits on the server (gap G-11).
- Never put production secrets on laptops, in CI, or in chat.

## 4. Key inventory and rotation

| Key / secret                                                                 | Owner            | Rotation                                                                               | On staff exit (with server access) |
| ---------------------------------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------- | ---------------------------------- |
| `LOCAL_KEK_BASE64` / KMS key                                                 | Engineering lead | KMS: yearly automatic [EXT-VERIFY]. Local KEK: plan re-wrap of DEKs when moving to KMS | Re-wrap DEKs                       |
| Per-workspace DEKs                                                           | (automatic)      | Every 12 months or on suspected exposure (new `key_version`)                           | —                                  |
| `BETTER_AUTH_SECRET`                                                         | Engineering lead | Yearly                                                                                 | Rotate                             |
| `API_KEY_PEPPER_BASE64`                                                      | Engineering lead | Only with a re-hash plan (rotating breaks existing keys)                               | Assess                             |
| `FLOW_KEYS_SECRET`                                                           | Engineering lead | Yearly                                                                                 | Rotate                             |
| Meta app secret, Instagram app secret                                        | Owner            | On suspicion; `*_PREVIOUS` variable allows overlap                                     | Rotate                             |
| Shopify API secret                                                           | Owner            | On suspicion; `SHOPIFY_API_SECRET_PREVIOUS` allows overlap                             | Rotate                             |
| Resend webhook secret                                                        | Engineering lead | On suspicion; `RESEND_WEBHOOK_SECRET_PREVIOUS` allows overlap                          | Rotate                             |
| Nudgely Razorpay keys                                                        | Owner            | Yearly                                                                                 | Rotate                             |
| Database role passwords                                                      | Engineering lead | Every 12 months                                                                        | Rotate                             |
| `ANTHROPIC_API_KEY`, `EXPO_ACCESS_TOKEN`, VAPID keys, Google service account | Engineering lead | Yearly                                                                                 | Rotate                             |
| SSH keys                                                                     | Each holder      | Remove on exit; replace if a laptop is lost                                            | Remove                             |
| TLS certificates                                                             | (automatic)      | certbot renews about every 60–90 days                                                  | —                                  |

Record each rotation as a change (date, key, who). Rotating a key that is used by both web and
worker means updating both files and reloading with PM2.

## 5. Suspected key leak

Treat it as an incident (`incident-response.md`). Rotate the key first, then investigate.

## 6. Data masking

- Logs and alerts carry IDs, not personal data (`@nudgely/core/alerts` posts route, error type and
  a short message).
- The UI masks phone numbers where full numbers are not needed (`maskPhone` in `@nudgely/core`).
- The AI campaign planner receives totals only, never names, phones or emails (README "AI
  marketing agent").
