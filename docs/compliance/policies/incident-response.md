# Incident response policy

| Field        | Value                                                      |
| ------------ | ---------------------------------------------------------- |
| Owner        | <Security lead — name>                                     |
| Version      | 0.1                                                        |
| Status       | Draft — needs owner approval                               |
| Review cycle | Every 12 months and after every Sev 1 or Sev 2 incident    |
| Approval     | Approved by \_\_\_\_\_\_\_\_\_\_\_\_ on \_\_\_\_\_\_\_\_\_ |

ISO 27001:2022 Annex A 5.5, 5.24–5.28, 6.8. SOC 2 CC7.3, CC7.4, CC7.5, CC2.3.

## 1. What counts

- **Security event:** something odd that might be a problem (a phishing email, a spike of failed
  sign-ins, an unexpected alert).
- **Security incident:** an event that harms or could harm confidentiality, integrity or
  availability. Examples: a brand sees another brand's data; a token or key leaks; a staff
  account is taken over; malware on a laptop; the server is broken into; data is deleted by
  mistake; the service is down; spam sent through Nudgely.
- **Personal data breach:** an incident that involves shopper or staff personal data (DPDP
  "personal data breach": any unauthorised processing, or accidental disclosure, use, change or
  loss of access) [EXT-VERIFY].

**Everyone must report a suspected event at once** to the security lead by phone or the security
channel (`<security contact — phone, email, channel>`). Outsiders report through
`/.well-known/security.txt` and the `/security` page (C11). Do not investigate on your own first.

## 2. Roles

| Role                     | Default person                           | Job                                                                |
| ------------------------ | ---------------------------------------- | ------------------------------------------------------------------ |
| Incident commander (IC)  | Security lead (deputy: engineering lead) | Runs the incident, decides severity, keeps the timeline            |
| Technical lead           | Engineering lead                         | Contains, investigates, fixes, restores                            |
| CERT-In point of contact | <CERT-In POC — name>                     | Decides with the IC if reportable; files the report within 6 hours |
| Communications lead      | Owner (deputy: support lead)             | Brands, Meta, Shopify, public statements                           |
| Privacy lead             | Grievance officer + counsel              | DPDP assessment; helps brands with their notices                   |
| Scribe                   | Anyone free                              | Writes the timeline in the incident record                         |

In a team of two or three, one person can hold several roles, but the IC never also does the
hands-on fixing for a Sev 1.

## 3. Severity

| Severity  | Meaning                                                                                                    | Examples                                                                                                   | Response start       | Updates       |
| --------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------- | ------------- |
| **Sev 1** | Confirmed breach of personal data or secrets, cross-brand data exposure, server compromise, or full outage | One brand sees another's contacts; `.env.local` leaked; database copied; all sends down                    | 15 minutes, any hour | Every hour    |
| **Sev 2** | Likely breach or serious partial impact                                                                    | Staff account taken over; one brand's token leaked; webhooks failing for hours; backups failing for 3 days | 1 hour, any hour     | Every 4 hours |
| **Sev 3** | Limited impact, contained                                                                                  | Phishing clicked but no login; one job type failing; a vulnerability report without exploitation           | Next working day     | Daily         |
| **Sev 4** | Event, no harm                                                                                             | Blocked phishing; scanner noise                                                                            | Within a week        | —             |

The IC may raise or lower severity as facts arrive. When in doubt, pick the higher one.

## 4. Steps

Record every step with the time in the incident register (Console → Compliance → Incidents, C11).
The register starts the **CERT-In 6-hour clock** when the incident is logged with the time it was
noticed, and has a flag for "personal data involved" (DPDP).

1. **Log it (0–15 min).** Create the incident record: what, when noticed, who noticed, severity,
   personal data yes/no/unknown. Open a private channel for the incident.
2. **Contain (0–2 h).** Stop the harm without destroying evidence. Options:
   - suspend a brand's sending (console suspend);
   - revoke API keys, phone-app sessions, or a staff account; sign out everywhere;
   - rotate the leaked secret (`cryptography-and-keys.md` §4);
   - block an IP in Nginx or the firewall;
   - take the app offline behind a maintenance page if data is leaking.
3. **Decide CERT-In reportability (by hour 2).** The IC and CERT-In POC check the incident against
   the CERT-In list of reportable incidents (for example unauthorised access to systems or data,
   data breach or leak, compromise of systems, malicious code, attacks on applications or
   servers, identity theft or phishing, targeted scanning of critical systems, DoS/DDoS)
   [EXT-VERIFY full list in the Directions of 28 April 2022]. If unsure, report.
4. **Preserve evidence.** Copy relevant logs (PM2, Nginx, auth.log, audit tables) to a protected
   folder, with hashes; snapshot the server if compromise is suspected. Note who did what.
5. **Report to CERT-In within 6 hours of noticing** if reportable, using the CERT-In incident
   reporting form or email `incident@cert-in.org.in` [EXT-VERIFY current channel and form]. Send
   what is known; update later. Record the reference number and time sent.
6. **Investigate.** Find the cause, the systems and brands affected, the data involved, and the
   time window. Use the audit logs to list affected workspaces and contacts.
7. **Tell affected brands (processor duty).** Without undue delay and within **24 hours of
   confirming** a breach of their data (our planned DPA commitment, security plan §20). Include
   what happened, data involved, contacts affected (a list per brand), what we did, and what they
   should do. Brands are the data fiduciaries for their shoppers: they notify the Data Protection
   Board and their customers; we give them the facts and draft text.
8. **DPDP duties where Nudgely is the fiduciary** (our own staff users, brand team members,
   billing contacts, leads): notify each affected person without delay, and the Data Protection
   Board — an initial intimation without delay and a detailed report within **72 hours** of
   becoming aware [EXT-VERIFY DPDP Rules 2025 timing and form]. Counsel reviews wording.
9. **Platform notices.**
   - **Meta:** if our Meta app secret, a system-user token, or WhatsApp Business data is involved,
     notify Meta through the developer support / security channel as their Platform Terms
     require [EXT-VERIFY timing]. Rotate the app secret.
   - **Shopify:** if Shopify merchant or customer data or our Shopify app credentials are involved,
     notify Shopify as the Partner Program Agreement and API terms require [EXT-VERIFY timing and
     channel]. Rotate the API secret.
   - **Razorpay, Google, Resend, MSG91, Expo, Anthropic:** notify if their keys or data are
     involved, per their terms.
10. **Recover.** Fix the cause, restore data from backup if needed
    (`business-continuity-and-backup.md`), re-enable sending brand by brand after checks.
11. **Close and learn (within 5 working days).** Write a short post-incident review: timeline,
    cause, what went well, what to change. Add actions as findings with owners and dates; update
    the risk register and policies. Sev 1 and Sev 2 reviews go to the owner.

## 5. Notification timetable (summary)

| Who                                        | When                                                         | Who sends              |
| ------------------------------------------ | ------------------------------------------------------------ | ---------------------- |
| Security lead / IC                         | At once                                                      | Whoever noticed        |
| CERT-In                                    | Within 6 hours of noticing, if reportable [EXT-VERIFY]       | CERT-In POC            |
| Affected brands                            | Within 24 hours of confirming a breach of their data         | Communications lead    |
| Data Protection Board (our fiduciary data) | Initial without delay; detailed within 72 hours [EXT-VERIFY] | Privacy lead + counsel |
| Affected people (our fiduciary data)       | Without delay [EXT-VERIFY]                                   | Privacy lead           |
| Meta / Shopify / other vendors             | As their terms require [EXT-VERIFY]                          | Owner                  |
| All brands (status update)                 | During any Sev 1 outage, every hour                          | Support lead           |

## 6. Templates

Keep ready-to-fill templates in the shared drive `<folder>`: CERT-In report fields (organisation,
POC, incident type, time noticed, systems affected, indicators, actions taken); brand breach
notice; status update; post-incident review.

## 7. Practice

A tabletop exercise once a year (console task "Incident response exercise"), using a realistic
scenario such as "a staff laptop with SSH access is stolen" or "a brand reports seeing another
brand's chats". Measure whether the CERT-In decision and draft report would be ready within 6
hours. Record attendees, timeline and actions.
