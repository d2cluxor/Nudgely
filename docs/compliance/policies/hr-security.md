# HR security policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <HR owner — name>                                          |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months                                            |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 6.1–6.6, 5.11. SOC 2 CC1.1, CC1.3, CC1.4, CC1.5, CC2.2.

Applies to employees, contractors and interns. Agencies with access follow the same rules through
their contract.

## 1. Before joining (screening)

| Check                         | Everyone                | People with production, console owner/developer, or bulk data access        |
| ----------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| Identity (government ID)      | Yes                     | Yes                                                                         |
| References or past employment | One reference           | Two references or employment verification                                   |
| Education                     | If claimed and relevant | Yes                                                                         |
| Criminal record / court check | No                      | Yes, through a lawful background-check service [EXT-VERIFY consent and law] |

Do checks with the person's written consent. Keep results in the HR file, readable only by the
HR owner and the owner. If a check cannot be done, the owner decides in writing and records why.

## 2. Terms of work

Every contract or offer letter includes:

- confidentiality (an NDA, or a confidentiality clause that survives the end of work);
- duty to follow the security policies;
- intellectual property assignment to the company;
- consequences of breaking policy.

## 3. Onboarding checklist (first week)

Record each item with a date in the person's onboarding record (`<HR folder or tool>`).

1. Signed contract with confidentiality clause or NDA.
2. Read and signed the acceptable use policy (`acceptable-use.md`) and acknowledged the
   information security policy.
3. Security awareness training done (within 30 days).
4. Laptop checked: disk encryption on, screen lock, updates, password manager installed,
   device enrolled in laptop management once chosen (gap G-06), added to `../asset-inventory.md`.
5. Accounts created by request only, least privilege (`access-control.md` §3); two-step sign-in
   set up on each.
6. Told how to report incidents.

## 4. Training

- **Everyone, yearly:** phishing, passwords and two-step sign-in, handling shopper data, the
  acceptable use rules, how to report incidents, DPDP basics. Recorded in the console task
  "Security awareness training" (C11) with the list of people and dates.
- **Engineers, yearly:** secure coding (OWASP Top 10, our RLS and vault rules).
- **Role holders:** the CERT-In POC and grievance officer read the current rules yearly.
- New joiners complete training within 30 days.

## 5. Change of role and offboarding

**Change of role:** access the new role does not need is removed on the day of change.

**Leaving — complete within 24 hours of the last working day** (immediately for a dismissal):

| Step                                                                                                                              | Who              | Done (date) |
| --------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------- |
| Disable console staff record and remove "Nudgely team" from brands                                                                | Security lead    |             |
| Remove from GitHub, hosting, DNS, Meta, Shopify Partner, Razorpay, Resend, Google, Expo, Anthropic, password manager, chat, email | Security lead    |             |
| Remove SSH key from the server                                                                                                    | Engineering lead |             |
| Rotate shared secrets the person could read                                                                                       | Engineering lead |             |
| Sign out all sessions and phones                                                                                                  | Security lead    |             |
| Collect company devices; wipe them                                                                                                | HR owner         |             |
| Person confirms in writing they deleted company data from own devices                                                             | HR owner         |             |
| Reminder of continuing confidentiality duty                                                                                       | HR owner         |             |

The next access review checks that nothing was missed.

## 6. Disciplinary process

Breaking security policies is handled fairly and in proportion: a first minor mistake leads to
coaching; serious or repeated breaches may lead to written warning, loss of access, or ending
the contract, following the company's disciplinary procedure and Indian employment law
[EXT-VERIFY]. Reporting your own mistake quickly is always treated better than hiding it.

## 7. Reporting

Everyone must report security events at once (`incident-response.md` §1). Nobody is punished for
reporting in good faith.
