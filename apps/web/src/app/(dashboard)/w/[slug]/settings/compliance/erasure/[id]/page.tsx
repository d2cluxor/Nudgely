import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { erasureOriginLabel, getErasureRequest } from '@nudgely/db';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Certificate of erasure' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'long',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const COUNT_LABELS: Record<string, string> = {
  identities: 'Phone numbers, emails and store IDs deleted',
  messages: 'Sent messages stripped of address and content',
  messagesCancelled: 'Queued messages cancelled',
  replies: 'Customer replies emptied',
  orders: 'Orders stripped of contact details and raw data',
  checkouts: 'Checkouts stripped of contact details',
  enrollmentsStopped: 'Journeys stopped',
  webhookPayloads: 'Stored webhook payloads stripped of personal fields',
  suppressed: 'Suppression entries added (by keyed hash)',
};

// FR-ERA-006: proof that a request was carried out, with no personal data on it.
export default async function ErasureCertificatePage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'erasure.create') && !can(membership.role, 'erasure.execute'))
    notFound();
  const r = await getErasureRequest(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    id,
  );
  if (!r || r.status !== 'completed') notFound();
  const approved = r.steps.find((s) => s.step === 'approved');
  const done = r.steps.find((s) => s.step === 'completed');
  const rows: [string, string][] = [
    ['Request', r.id],
    ['Workspace', membership.name],
    ['Origin', erasureOriginLabel(r.origin)],
    ['Requested', `${dateFmt.format(r.requestedAt)}${r.requestedBy ? ` by ${r.requestedBy}` : ''}`],
    [
      'Approved',
      approved
        ? `${dateFmt.format(new Date(approved.at))}${r.processedBy ? ` by ${r.processedBy}` : ''}`
        : 'On arrival (Shopify request)',
    ],
    ['Completed', r.completedAt ? dateFmt.format(r.completedAt) : '—'],
    ['Contact record', r.contactId ? `${r.contactId} (now empty)` : 'No matching contact'],
  ];
  return (
    <>
      <TopBar title="Certificate of erasure" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/compliance#erasure-title`}
          className="text-sm text-primary hover:underline print:hidden"
        >
          ← Compliance
        </Link>
        <article className="space-y-5 rounded-lg border border-border bg-surface p-6">
          <h2 className="text-h3 font-semibold">Certificate of erasure</h2>
          <p className="text-sm">
            The personal data of the customer named in this request was erased from Nudgely on the
            date below. This certificate contains no personal data.
          </p>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-fg-muted">{k}</dt>
                <dd className="break-all">{v}</dd>
              </div>
            ))}
          </dl>
          {done?.counts ? (
            <section aria-labelledby="done-title">
              <h3 id="done-title" className="font-medium">
                What was done
              </h3>
              <ul className="mt-2 space-y-1 text-sm">
                {Object.entries(COUNT_LABELS).map(([k, label]) => (
                  <li key={k} className="flex justify-between gap-4 border-b border-border py-1">
                    <span>{label}</span>
                    <span className="tabular-nums">{done.counts?.[k] ?? 0}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section aria-labelledby="kept-title">
            <h3 id="kept-title" className="font-medium">
              What is kept, without the person
            </h3>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-fg-muted">
              <li>Consent history, as evidence of what was agreed and withdrawn.</li>
              <li>Order totals and message counts, for reports.</li>
              <li>
                Keyed hashes of the phone number and email on the suppression list, so the person is
                not sent offers again. They cannot be turned back into the number or email.
              </li>
            </ul>
          </section>
          <p className="text-xs text-fg-muted print:hidden">
            Use your browser’s Print to save this page as a PDF.
          </p>
        </article>
      </main>
    </>
  );
}
