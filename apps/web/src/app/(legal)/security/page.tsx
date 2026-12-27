import type { Metadata } from 'next';
import Link from 'next/link';
import { RETENTION_RULES } from '@nudgely/db';
import { legalDetails } from '@/lib/legal';

export const metadata: Metadata = {
  title: 'Security',
  description: 'How Nudgely protects brand and shopper data, and how to report a security problem.',
};

export default function SecurityPage() {
  const l = legalDetails();
  return (
    <>
      <h1>Security at Nudgely</h1>
      <p>
        Brands trust us with their customers’ names, phone numbers and orders. This page says what
        we actually do to keep that data safe, in plain words. It is not a promise of things we have
        not built yet.
      </p>

      <h2>Each brand’s data is kept apart</h2>
      <p>
        Every table with brand data has row-level security turned on in the database. Each request
        runs as that brand, and the database itself refuses to return another brand’s rows, even if
        our application code had a bug.
      </p>

      <h2>Encryption</h2>
      <ul>
        <li>All traffic uses HTTPS.</li>
        <li>
          Access tokens and keys for WhatsApp, Shopify, payment gateways and other providers are
          encrypted before they are stored, with a key held separately for each brand.
        </li>
        <li>Passwords are stored only as a strong one-way hash.</li>
      </ul>

      <h2>Who can get in</h2>
      <ul>
        <li>Two-step sign-in with an authenticator app is available to everyone.</li>
        <li>
          Nudgely staff must use two-step sign-in, and enter a fresh code each session, before they
          can open the staff console.
        </li>
        <li>
          Brand teams use roles (owner, admin, marketer, analyst, support, developer). Each role can
          only do what it needs.
        </li>
        <li>
          Owners and admins can review who has access to their brand from Settings, Team, and are
          asked to do it every 3 months. We review our own staff access on the same schedule.
        </li>
      </ul>

      <h2>Audit logs</h2>
      <p>
        Changes to a brand’s settings and team are logged with who did it and when; brands can see
        this under Settings, Audit log. Every action our staff take in the console, including
        opening a brand to help, is logged with a reason and cannot be edited.
      </p>

      <h2>How long data is kept</h2>
      <p>Technical data is deleted automatically every night:</p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-fg-muted">
            <tr>
              <th scope="col" className="border-b border-border py-2 pr-4 font-medium">
                Data
              </th>
              <th scope="col" className="border-b border-border py-2 font-medium">
                Kept for
              </th>
            </tr>
          </thead>
          <tbody>
            {RETENTION_RULES.map((r) => (
              <tr key={r.data}>
                <td className="border-b border-border py-2 pr-4">{r.data}</td>
                <td className="border-b border-border py-2">{r.keptFor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>Messages, orders and contacts follow your brand’s settings.</p>

      <h2>Erasure requests</h2>
      <p>
        When a shopper asks a brand to erase their data, the brand can record the request in Nudgely
        and, once approved, their personal data is removed from the brand’s records. The request
        itself is kept as proof that it was handled.
      </p>

      <h2>Backups</h2>
      <p>
        The database is backed up every night. Restoring a backup into a separate database to prove
        it works is on our quarterly checklist; until the first drill is recorded, treat this as
        planned rather than proven.
      </p>

      <h2>When something goes wrong</h2>
      <p>
        We keep a security incident register and follow a written response plan: contain the
        problem, record it, report it to CERT-In where the law requires, send notices under India’s
        DPDP Act if personal data is affected, and tell the affected brands what happened and what
        to do.
      </p>

      <h2>Report a security problem</h2>
      <p>
        If you think you have found a weakness, email{' '}
        <a href={`mailto:${l.securityEmail}`} className="text-primary underline">
          {l.securityEmail}
        </a>{' '}
        with the steps to reproduce it. Please do not access other people’s data, run tests that
        slow the service down, or share the issue publicly before we fix it. We will reply within a
        few working days and keep you updated. Our contact details are also in{' '}
        <a href="/.well-known/security.txt" className="text-primary underline">
          /.well-known/security.txt
        </a>
        .
      </p>

      <h2>Certifications</h2>
      <p>
        We are working towards SOC 2 and ISO 27001. We do not have either yet and will not show
        badges until an auditor’s report exists.
      </p>
      <p>
        For privacy questions, see the{' '}
        <Link href="/privacy" className="text-primary underline">
          privacy policy
        </Link>{' '}
        or write to {l.email}.
      </p>
    </>
  );
}
