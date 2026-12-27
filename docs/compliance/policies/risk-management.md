# Risk management policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 clauses 6.1.2, 6.1.3, 8.2, 8.3; Annex A 5.7. SOC 2 CC3.1–CC3.4, CC5.1, CC9.1.

## 1. When we assess risk

- Every quarter: console task "Risk register review" (C11).
- Before a big change: new hosting, new sub-processor, new channel, new kind of personal data,
  new public endpoint.
- After any Sev 1 or Sev 2 incident.
- When threat news affects our stack (for example a critical Next.js, Node or PostgreSQL
  vulnerability, or a new Meta or Shopify rule).

## 2. How we score

Each risk = something bad that could happen to an asset, because of a threat and a weakness.

**Likelihood (L), next 12 months**

| Score | Word           | Meaning                    |
| ----- | -------------- | -------------------------- |
| 1     | Rare           | Less than once in 10 years |
| 2     | Unlikely       | Once in 3–10 years         |
| 3     | Possible       | Once in 1–3 years          |
| 4     | Likely         | About once a year          |
| 5     | Almost certain | Several times a year       |

**Impact (I)** — take the highest that applies

| Score | Word     | Data                                        | Money / legal                                          | Service               | Trust                    |
| ----- | -------- | ------------------------------------------- | ------------------------------------------------------ | --------------------- | ------------------------ |
| 1     | Minor    | No personal data                            | < ₹50,000                                              | < 1 hour degraded     | Nobody notices           |
| 2     | Moderate | Personal data of one person                 | ₹50,000–5 lakh                                         | < 4 hours down        | One brand complains      |
| 3     | Serious  | Data of one brand's shoppers (< 10,000)     | ₹5–50 lakh; regulator letter                           | < 1 day down          | Several brands upset     |
| 4     | Major    | Data of many shoppers or several brands     | ₹50 lakh–5 crore; reportable breach                    | 1–3 days down         | Brands leave; press      |
| 5     | Severe   | Data of most brands; secrets for all brands | > ₹5 crore; DPDP penalty up to ₹250 crore [EXT-VERIFY] | > 3 days or data lost | Business may not survive |

**Score = L × I** (1 to 25).

| Score | Level     | What we do                                                                                      |
| ----- | --------- | ----------------------------------------------------------------------------------------------- |
| 15–25 | Very high | Treat now. Owner told within a week. Cannot be accepted without owner sign-off and a dated plan |
| 10–14 | High      | Treatment plan within 30 days; owner approves                                                   |
| 5–9   | Medium    | Treat when practical; security lead may accept                                                  |
| 1–4   | Low       | Accept and monitor                                                                              |

We score twice: **inherent** (before our controls) is optional; **current** (with controls as
they are today) is required; **target** (after the planned action) is required for High and
above.

## 3. Treatment options

1. **Reduce** — add or improve a control (most common). Link the Annex A control in the SoA.
2. **Avoid** — stop doing the risky thing.
3. **Transfer** — share it (insurance, a vendor's contract). Transfer never removes our duty to
   brands or regulators.
4. **Accept** — live with it, with a reason.

## 4. Acceptance

- The **risk acceptance level** is a current score of 9 or less.
- Risks above 9 may be accepted only by the owner, in writing (the register's "Accepted by"
  column with date), for at most 12 months, with a review date.
- Accepted risks are listed at every management review.

## 5. The register

[../risk-register.md](../risk-register.md) holds each risk with: ID, description, asset, L, I,
score, treatment, controls (SoA numbers), planned action, owner, review date, status.

## 6. Threat intelligence

The security lead watches, at least weekly:

- GitHub security advisories for our dependencies (Dependabot once switched on);
- Next.js, Node.js, PostgreSQL, Ubuntu and Better Auth security announcements;
- CERT-In advisories (`https://www.cert-in.org.in`) [EXT-VERIFY address];
- Meta, Shopify and Razorpay developer changelogs (policy and security changes).

Relevant items become a risk update, a change, or an incident.

## 7. Fraud risk

We consider risks of misuse by insiders and customers: staff opening brand data without reason
(written reasons and audit log), brands using Nudgely for spam (consent checks, quality
monitoring, suspend), wallet and billing fraud (append-only ledger, Razorpay checks). These are in
the register.
