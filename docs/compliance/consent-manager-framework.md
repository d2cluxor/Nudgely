# Consent Manager framework (DPDP)

Status: framework. A starting draft, to be reviewed by a lawyer.

Under the DPDP Act 2023 (s.6(7)–(9)) and DPDP Rules 2025 (Rule 4, First Schedule), a person can
give, manage, review and withdraw consent through a **Consent Manager** registered with the Data
Protection Board. Consent Manager registration opens about 13 November 2026. No standard API has
been published yet, so Nudgely accepts a small, generic, signed format. When the Board or an
industry body publishes one, we map it onto the same register (purpose, channel, source, notice
version, time, expiry).

## Setup (brand)

Settings → Privacy → Consent Managers → Add. Choose how its messages are signed:

| Option        | What the Consent Manager sends                                                      |
| ------------- | ----------------------------------------------------------------------------------- |
| `hmac-sha256` | JSON body with headers `x-nudgely-cm-timestamp` and `x-nudgely-cm-signature`.       |
| `jws-es256`   | Compact JWS (RFC 7515) signed with its P-256 key. Paste its public key (PEM).       |
| `jws-rs256`   | Compact JWS signed with an RSA key (2048 bits or more). Paste its public key (PEM). |
| `jws-eddsa`   | Compact JWS signed with an Ed25519 key. Paste its public key (PEM).                 |

For HMAC, Nudgely makes the shared secret and shows it once. It is stored encrypted in the
brand's key vault. Each Consent Manager gets its own endpoint:

    POST https://<app>/api/consent-manager/<id>

Turning a Consent Manager off makes its endpoint answer 404.

## Signatures

- **HMAC:** `x-nudgely-cm-timestamp` is Unix seconds and must be within 5 minutes of our clock.
  `x-nudgely-cm-signature` is `v1=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>`.
- **JWS:** the body is the compact JWS. Its `alg` must match the configured key (ES256, RS256 or
  EdDSA). If a key id is set, `kid` must match. A `crit` header is refused. The payload is the
  JSON below.

A failed check answers `401` and records nothing.

## Payload

One artefact, or `{ "artefacts": [ ... ] }` with 1 to 100 artefacts:

```json
{
  "artefact_id": "cm-123-abc",
  "status": "granted",
  "principal": { "type": "phone", "value": "+919812345678" },
  "purposes": ["marketing"],
  "channels": ["whatsapp", "sms"],
  "notice_version": "brand-notice-2026-11",
  "issued_at": "2026-12-28T10:00:00Z",
  "expires_at": "2027-12-28T10:00:00Z"
}
```

- `status` is `granted` or `withdrawn`.
- `principal.type` is `phone` or `email`. Send `value` in plain form, or `sha256` (hex SHA-256 of
  the normalised value: E.164 phone, lower-case email) to avoid sending the identifier.
- `purposes` are `marketing` (aliases: `promotional`, `offers`), `transactional` (aliases:
  `order_updates`) and `service`.
- `channels` is optional. When left out, the channels set for the Consent Manager are used.
- `expires_at` is optional. A grant past its expiry stops marketing messages (see below).

## What happens

- Each artefact is matched to an existing contact by phone or email. Nudgely never creates a
  contact from an artefact.
- A match writes consent events with source `consent_manager`, the notice version and the expiry.
  The event shows in the contact's history and in the consent register export.
- **Withdrawals take effect at once.** The next send-gate check sees them.
- No match is recorded as `unmatched`. An artefact older than the latest event for the same
  contact and purpose is recorded as `stale` and does not override it. A repeat of the same
  artefact, status and time is a `duplicate`.
- The response lists one result per artefact: `applied`, `unmatched`, `stale`, `duplicate` or
  `invalid` (with the reason).

## Expiry and the send gate

Marketing consent can carry an expiry, either from the artefact or from the brand's default for
that channel (Settings → Privacy, off by default). Once it passes:

- the central send gate (`checkSendable`) refuses with `consent_expired`;
- the WhatsApp, email, SMS, journey and API gates treat the contact as not consenting;
- within a minute, the worker records a withdrawal with source `consent_expired`, so audiences
  and reports agree.

## Open points

- The Board may publish an interoperable format or certification. When it does, we will add it
  as another option.
- TRAI's 2026 amendment to the TCCCPR (Regulation 05 of 2026) requires consent obtained outside
  DLT to be recorded in a consent register. Any fixed validity period has not been checked
  against the Gazette text, so expiry stays configurable.
