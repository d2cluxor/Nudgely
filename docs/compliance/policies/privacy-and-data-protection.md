# Privacy and data protection policy (DPDP Act 2023)

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Grievance officer — name>                                 |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval and privacy counsel review    |
| Review cycle | Every 12 months, and when DPDP Rules phases start          |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.31, 5.34. SOC 2 C1.1, CC2.3 (Privacy criteria are not in the first SOC 2
scope; see `../soc2-criteria-map.md`).

**Every legal statement here is our reading and is [EXT-VERIFY] until privacy counsel confirms
it.** The Digital Personal Data Protection Act 2023 was passed in August 2023; the DPDP Rules were
notified in November 2025 with phased start dates, most duties around May 2027 [EXT-VERIFY].

## 1. Our two roles

| Data                                                 | Who decides why it is used | Our role (DPDP words)             |
| ---------------------------------------------------- | -------------------------- | --------------------------------- |
| Brands' shoppers: contacts, orders, messages, events | The brand                  | **Data processor** for the brand  |
| Brand team members' accounts                         | Nudgely                    | **Data fiduciary**                |
| Billing contacts and invoices                        | Nudgely                    | Data fiduciary                    |
| Website visitors and leads                           | Nudgely                    | Data fiduciary                    |
| Security logs (IPs, user agents)                     | Nudgely                    | Data fiduciary (security purpose) |

## 2. As a processor (for brands)

1. **Act only on the brand's instructions.** The product settings and API calls are the
   instructions. We do not use shoppers' data for our own marketing, and we do not sell it
   (stated on `/privacy`).
2. **Contract.** A Data Processing Agreement with each brand (outline in the security plan §20;
   counsel to draft; gap G-23). Until then, `/terms` and `/privacy` carry the commitments.
3. **Help brands meet their duties.** Built today:
   - consent per contact, channel and purpose, with the notice version shown at consent
     (`packages/db/src/compliance.ts`, migration 031 fixes published notice versions);
   - STOP and opt-out keywords; one-click email unsubscribe;
   - a data export per contact (`packages/db/src/data-access.ts`, owners and admins only, audited);
   - erasure with approval and proof (`packages/db/src/erasure.ts`);
   - Shopify privacy webhooks `customers/data_request`, `customers/redact`, `shop/redact`
     (`packages/db/src/shopify-sync.ts`).
4. **Security safeguards** as described in all other policies.
5. **Breach notice to the brand** without undue delay and within 24 hours of confirmation
   (`incident-response.md`).
6. **Sub-processors** listed in `../subprocessors.md`; brands told 30 days before a new one.
7. **Deletion at the end** of the contract (`data-retention-and-deletion.md`).
8. **Requests from shoppers** that reach us are passed to the brand within 2 working days.

## 3. As a fiduciary (our own users)

1. **Notice:** `/privacy` explains what we collect, why, who we share with, how long we keep it,
   rights, and the grievance officer. Filled from `LEGAL_*` settings. Counsel review before launch.
2. **Consent or legitimate use:** account data is needed to provide the service. Marketing email
   to our own users needs consent and an unsubscribe link.
3. **Rights:** access, correction, erasure, grievance, nomination. Requests to
   `<privacy email>`. We answer within 30 days (stated on `/privacy`; the DPDP Rules may set a
   different maximum [EXT-VERIFY]).
4. **Grievance officer:** named on `/privacy` (`LEGAL_GRIEVANCE_OFFICER`). People can complain to
   the Data Protection Board of India if not satisfied.
5. **Children:** Nudgely is a business product; we do not knowingly hold data of children as
   users. Brands must not knowingly target minors (terms). Counsel to check categories such as
   toys [EXT-VERIFY].
6. **Breach notice** to the Board and affected people as in `incident-response.md` §4 step 8.

## 4. Data location and transfers

- Primary data sits on our production server at `<hosting provider and region>`. Target: India.
- Data goes abroad when a sub-processor processes it outside India (for example Meta, Anthropic,
  Expo, Resend — see `../subprocessors.md`). The DPDP Act allows transfers except to countries the
  government restricts [EXT-VERIFY s.16]. We check this list at each vendor review.

## 5. Data minimisation in the product

- Job payloads carry IDs, not personal data.
- The AI reply assistant sends the chat, the customer's first name, memories and recent orders to
  the AI provider only when the brand turns it on; memories that look like phone numbers, emails,
  addresses or card numbers are dropped (README "AI assistant notes").
- The AI campaign planner sends totals only, never names, phones or emails.
- Phone numbers are masked in the UI where not needed.

## 6. Privacy by design check

A feature that collects a new kind of personal data, sends data to a new vendor, or changes a
purpose needs a short privacy note in the pull request (what data, purpose, legal basis,
retention, who can see it). The grievance officer or security lead approves. Large changes get a
fuller impact assessment.

## 7. Open legal questions for counsel

1. Is "transactional" consent derived from an order valid, or should it rest on legitimate use
   (security plan §24 C6)?
2. Exact DPDP breach notice timing and form for processors and fiduciaries.
3. Whether provider NTP time sources satisfy CERT-In clock rules.
4. Whether CERT-In's extra duties for cloud or data-centre providers apply to us (we believe not).
5. Retention periods for invoices and HR records.
