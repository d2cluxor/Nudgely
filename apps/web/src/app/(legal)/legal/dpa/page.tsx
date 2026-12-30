import type { Metadata } from 'next';
import Link from 'next/link';
import { BREACH_NOTICE_TO_BRAND_HOURS, SUBPROCESSOR_NOTICE_DAYS } from '@nudgely/core';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = { title: 'Data Processing Agreement' };

/** The DPA text below is version DPA_TEXT_VERSION; publishing a new version in the console needs new text here. */
const DPA_TEXT_VERSION = '2026-12-27';

export default function DpaPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Data Processing Agreement</h1>
      <p className="text-sm text-fg-muted">
        Version {DPA_TEXT_VERSION}. Starting draft, to be reviewed by a lawyer before it is relied
        on.
      </p>
      <p>
        This agreement is between {l.business} (“Nudgely”, “we”) and the business that uses Nudgely
        (“the Brand”, “you”). It applies to personal data of your customers and contacts that
        Nudgely processes for you. It is part of our <Link href="/terms">Terms</Link>. Your account
        owner accepts it in Settings → Privacy.
      </p>

      <h2>1. Roles</h2>
      <ul>
        <li>
          Under India’s Digital Personal Data Protection Act, 2023 (DPDP Act) and the DPDP Rules,
          2025, you are the <strong>data fiduciary</strong>: you decide why and how your customers’
          personal data is used. Nudgely is your <strong>data processor</strong>: we process it only
          to provide the service, on your documented instructions.
        </li>
        <li>
          Your instructions are the settings, messages, journeys and campaigns you set up in
          Nudgely, our Terms, and this agreement. We tell you if we think an instruction breaks the
          law.
        </li>
      </ul>

      <h2>2. What we process and why</h2>
      <ul>
        <li>
          <strong>People:</strong> your customers, shoppers, leads and contacts.
        </li>
        <li>
          <strong>Data:</strong> names, phone numbers, email addresses, addresses and orders from
          your store, messages sent and received, consent and opt-out records, delivery and click
          events, and anything you import or send to our API.
        </li>
        <li>
          <strong>Purposes:</strong> sending the WhatsApp, SMS, email, RCS and other messages you
          set up (order updates, cash-on-delivery confirmation, payment links, cart reminders,
          offers), keeping consent records, showing you results, the optional AI assistant, and
          keeping the service secure. We do not sell your data, use it for our own marketing, or use
          it to train AI models.
        </li>
        <li>
          <strong>Duration:</strong> while you use Nudgely, and then as set out in section 8.
        </li>
      </ul>

      <h2>3. Your duties as data fiduciary</h2>
      <ul>
        <li>
          Give customers a clear notice and get valid consent for each purpose and channel (for
          example offers on WhatsApp), or rely on another lawful ground. Nudgely keeps a consent
          register with purpose, channel, source, notice version and expiry, and stops marketing
          messages when consent is withdrawn or has expired.
        </li>
        <li>
          Follow the rules of each channel: Meta’s WhatsApp policies, and TRAI’s Telecom Commercial
          Communications Customer Preference Regulations (DLT registration, headers, templates and
          consent) for SMS and voice.
        </li>
        <li>
          Answer your customers’ requests to see, correct or erase their data, and their complaints.
          Nudgely gives you tools for this in Settings → Privacy.
        </li>
      </ul>

      <h2>4. Security</h2>
      <ul>
        <li>
          We keep reasonable security safeguards, as required by the DPDP Rules: encryption in
          transit and at rest, keys held separately for each brand, database-level separation
          between brands, role-based access with two-step sign-in for our staff, logging of access,
          backups, and regular security reviews. Details are on our{' '}
          <Link href="/security">security page</Link>.
        </li>
        <li>
          Only staff who need it can reach your data, under confidentiality duties. Every staff
          access to a brand is logged.
        </li>
        <li>We keep security logs for at least one year.</li>
      </ul>

      <h2>5. Sub-processors</h2>
      <ul>
        <li>
          You allow us to use the sub-processors on our{' '}
          <Link href="/legal/sub-processors">sub-processor list</Link>. Each is bound by written
          terms with data protection duties at least as strict as these.
        </li>
        <li>
          We give at least {SUBPROCESSOR_NOTICE_DAYS} days’ notice (in the app and by email to your
          owner) before we add or change a sub-processor. You may object in writing before then; if
          we cannot address the objection, you may end the service and we refund any prepaid fees
          for the unused period.
        </li>
        <li>
          Services you connect with your own account (your Shopify store, your WhatsApp Business
          account, your payment gateway, your SMS provider) are your own providers, not our
          sub-processors.
        </li>
      </ul>

      <h2>6. Personal data breaches</h2>
      <ul>
        <li>
          If we become aware of a personal data breach affecting your data, we tell your account
          owner without undue delay and in any case within {BREACH_NOTICE_TO_BRAND_HOURS} hours, in
          the app and by email: what happened, the data affected, what we have done, and who to
          contact. We send updates as we learn more.
        </li>
        <li>
          This lets you tell affected people and the Data Protection Board of India, as the DPDP
          Rules 2025 require (a detailed report to the Board within 72 hours of becoming aware). We
          give you templates and help with the information you need.
        </li>
      </ul>

      <h2>7. Helping you</h2>
      <ul>
        <li>
          We help you answer customers’ requests (access, correction, erasure, grievances,
          withdrawal of consent) through the tools in the app, and by hand where needed.
        </li>
        <li>
          Erasure in Nudgely produces a certificate of erasure you can download (no personal data on
          it).
        </li>
        <li>
          We accept consent and withdrawals from Consent Managers registered with the Data
          Protection Board, if you set one up.
        </li>
      </ul>

      <h2>8. When the service ends</h2>
      <ul>
        <li>
          You can export your data at any time. When your account closes, we delete or anonymise
          your customers’ personal data within 30 days, except what the law requires us to keep (for
          example billing records and security logs), which we keep only as long as needed. Backups
          roll off within 30 more days.
        </li>
        <li>On request, we confirm the deletion in writing.</li>
      </ul>

      <h2>9. Audits</h2>
      <ul>
        <li>
          We give you the information reasonably needed to show we meet this agreement: our security
          documentation, policies and, when available, independent audit reports.
        </li>
        <li>
          Where that is not enough, or a regulator asks, you or an independent auditor bound by
          confidentiality may audit us once a year, with 30 days’ notice, during business hours, at
          your cost.
        </li>
      </ul>

      <h2>10. Transfers outside India</h2>
      <p>
        Some sub-processors process data outside India (shown on the list). We do not transfer data
        to any country the Government of India restricts under section 16 of the DPDP Act.
      </p>

      <h2>11. Changes</h2>
      <p>
        We may update this agreement, for example when the law changes. We give at least 30 days’
        notice in the app and by email, and your owner accepts the new version in Settings →
        Privacy. Each acceptance is recorded with who accepted, when and which version.
      </p>

      <h2>12. Contact</h2>
      <p>
        Privacy and data protection: {l.email}. Security and breaches: {l.securityEmail}. Grievance
        Officer: {l.grievanceOfficer}, {l.address}.
      </p>
    </>
  );
}
