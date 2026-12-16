# @nudgely/ingress

Separate Vercel project that receives provider webhooks (Meta, Shopify, SES/Resend, Razorpay) and
serves `/l/:code` short-link redirects. Design: doc 04 §5.3 and doc 06 §7 in `docs/plan/`.

Rules:

- Verify the provider signature on the **raw** body before anything else (`@nudgely/crypto` → `verifyHmacSha256`).
- Write only through `app.ingest_inbound_event(...)` as `app_ingress`; never read tenant tables.
- Answer fast (2xx after the insert); processing happens in workers.

Routes: `/healthz`, `POST /webhooks/shopify` (S1-7). Meta comes in Sprint 2.

Env: `INGRESS_DATABASE_URL` (login role in `app_ingress`), `SHOPIFY_API_SECRET`, optional `SHOPIFY_API_SECRET_PREVIOUS` during rotation.
