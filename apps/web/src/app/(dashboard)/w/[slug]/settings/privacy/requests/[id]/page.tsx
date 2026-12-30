import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  CONSENT_SOURCE_LABELS,
  RIGHTS_KIND_LABELS,
  RIGHTS_STATUSES,
  RIGHTS_STATUS_LABELS,
  can,
  canMoveRights,
  consentSourceKind,
  rightsDaysLeft,
} from '@nudgely/core';
import { getRightsRequest } from '@nudgely/db';
import {
  correctRightsContactAction,
  eraseForRightsRequestAction,
  linkRightsContactAction,
  updateRightsStatusAction,
} from '@/app/privacy-actions';
import { DpdpForm } from '@/components/dpdp-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Privacy request' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const card = 'rounded-lg border border-border bg-surface p-5';
const input = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2';

export default async function PrivacyRequestPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'erasure.create') && !can(membership.role, 'erasure.execute'))
    notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const r = await getRightsRequest(appPool(), actor, id);
  if (!r) notFound();
  const W = `/w/${slug}`;
  const open = r.status !== 'completed' && r.status !== 'rejected';
  const pii = can(membership.role, 'contacts.export_pii');
  const days = rightsDaysLeft(r.dueAt);
  const moves = RIGHTS_STATUSES.filter((s) => canMoveRights(r.status, s));

  return (
    <>
      <TopBar title="Privacy request" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/settings/privacy`} className="text-sm text-primary hover:underline">
          ← Privacy
        </Link>
        <section className={card} aria-labelledby="req-title">
          <h2 id="req-title" className="text-lg font-semibold">
            {RIGHTS_KIND_LABELS[r.kind]}
          </h2>
          <p className={`mt-1 text-sm ${r.overdue ? 'font-medium text-danger' : 'text-fg-muted'}`}>
            {RIGHTS_STATUS_LABELS[r.status]} ·{' '}
            {open
              ? r.overdue
                ? `overdue since ${dateFmt.format(r.dueAt)}`
                : `due ${dateFmt.format(r.dueAt)} (${days} days left)`
              : `closed ${r.completedAt ? dateFmt.format(r.completedAt) : ''}`}{' '}
            ·{' '}
            {r.source === 'public_form'
              ? `from the request form, confirmed by email ${r.verifiedAt ? dateFmt.format(r.verifiedAt) : ''}`
              : 'recorded by your team'}
          </p>
          <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-fg-muted">Name</dt>
              <dd>{r.requesterName || '—'}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Email</dt>
              <dd>{r.requesterEmail || '—'}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Phone</dt>
              <dd>{r.requesterPhone || '—'}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">How it was confirmed</dt>
              <dd>{r.verification || '—'}</dd>
            </div>
            {r.details ? (
              <div className="sm:col-span-2">
                <dt className="text-fg-muted">Details</dt>
                <dd className="whitespace-pre-wrap">{r.details}</dd>
              </div>
            ) : null}
            {r.resolution ? (
              <div className="sm:col-span-2">
                <dt className="text-fg-muted">Answer</dt>
                <dd className="whitespace-pre-wrap">{r.resolution}</dd>
              </div>
            ) : null}
          </dl>
        </section>

        <section className={card} aria-labelledby="contact-title">
          <h2 id="contact-title" className="font-semibold">
            Customer record
          </h2>
          {r.contact ? (
            <>
              <p className="mt-1 text-sm">
                <Link
                  href={`${W}/audience/${r.contact.id}`}
                  className="text-primary hover:underline"
                >
                  {r.contact.name || 'Contact'}
                </Link>{' '}
                · {[r.contact.phone, r.contact.email].filter(Boolean).join(' · ')}
              </p>
              {pii ? (
                <p className="mt-3 flex flex-wrap gap-3 text-sm">
                  <a
                    href={`${W}/settings/privacy/requests/${r.id}/data?format=json`}
                    className="text-primary hover:underline"
                  >
                    Download all their data (JSON)
                  </a>
                  <a
                    href={`${W}/settings/privacy/requests/${r.id}/data?format=csv`}
                    className="text-primary hover:underline"
                  >
                    Download all their data (CSV)
                  </a>
                  <a
                    href={`${W}/settings/privacy/register?contact=${r.contact.id}`}
                    className="text-primary hover:underline"
                  >
                    Consent history (CSV)
                  </a>
                </p>
              ) : null}
              {open && pii ? (
                <details className="mt-4">
                  <summary className="cursor-pointer text-sm text-primary">
                    Correct their details
                  </summary>
                  <DpdpForm
                    action={correctRightsContactAction.bind(null, slug, r.id)}
                    label="Correct details"
                    submit="Save corrections"
                    className="mt-3 grid gap-3 sm:grid-cols-2"
                  >
                    <label className="text-sm">
                      First name
                      <input
                        name="firstName"
                        maxLength={120}
                        defaultValue={r.contact.firstName ?? ''}
                        className={input}
                      />
                    </label>
                    <label className="text-sm">
                      Last name
                      <input
                        name="lastName"
                        maxLength={120}
                        defaultValue={r.contact.lastName ?? ''}
                        className={input}
                      />
                    </label>
                    <label className="text-sm">
                      Email
                      <input
                        name="email"
                        type="email"
                        maxLength={200}
                        defaultValue={r.contact.email ?? ''}
                        className={input}
                      />
                    </label>
                    <label className="text-sm">
                      City
                      <input
                        name="city"
                        maxLength={120}
                        defaultValue={r.contact.city ?? ''}
                        className={input}
                      />
                    </label>
                  </DpdpForm>
                </details>
              ) : null}
              {r.erasureRequestId ? (
                <p className="mt-4 text-sm">
                  Erased.{' '}
                  <Link
                    href={`${W}/settings/compliance/erasure/${r.erasureRequestId}`}
                    className="text-primary hover:underline"
                  >
                    Certificate of erasure
                  </Link>{' '}
                  ·{' '}
                  <a
                    href={`${W}/settings/compliance/erasure/${r.erasureRequestId}/certificate?format=pdf`}
                    className="text-primary hover:underline"
                  >
                    PDF
                  </a>{' '}
                  ·{' '}
                  <a
                    href={`${W}/settings/compliance/erasure/${r.erasureRequestId}/certificate`}
                    className="text-primary hover:underline"
                  >
                    JSON
                  </a>
                </p>
              ) : open && can(membership.role, 'erasure.execute') ? (
                <details className="mt-4">
                  <summary className="cursor-pointer text-sm text-danger">
                    Erase this customer
                  </summary>
                  <DpdpForm
                    action={eraseForRightsRequestAction.bind(null, slug, r.id)}
                    label="Erase customer"
                    submit="Erase now"
                    danger
                    className="mt-3 space-y-3"
                  >
                    <p className="text-sm text-fg-muted">
                      Removes their personal data from Nudgely and stops all messages. Consent
                      history is kept as evidence. This cannot be undone. Type ERASE to confirm.
                    </p>
                    <input
                      name="confirm"
                      required
                      aria-label="Type ERASE to confirm"
                      className={input}
                      autoComplete="off"
                    />
                  </DpdpForm>
                </details>
              ) : null}
            </>
          ) : (
            <>
              <p className="mt-1 text-sm text-fg-muted">Not linked to a contact yet.</p>
              {r.candidates.length ? (
                <ul className="mt-3 space-y-2 text-sm">
                  {r.candidates.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center gap-3">
                      <span>
                        {c.name || 'Contact'} · {[c.phone, c.email].filter(Boolean).join(' · ')}
                        {c.erased ? ' · already erased' : ''}
                      </span>
                      {open ? (
                        <DpdpForm
                          action={linkRightsContactAction.bind(null, slug, r.id)}
                          label={`Link ${c.name || 'contact'}`}
                          submit="This is them"
                          className="inline"
                        >
                          <input type="hidden" name="contactId" value={c.id} />
                        </DpdpForm>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-fg-muted">
                  No contact has this phone or email. If you hold no data about them, say so in your
                  answer and close the request.
                </p>
              )}
            </>
          )}
        </section>

        {r.history.length ? (
          <section className={card} aria-labelledby="history-title">
            <h2 id="history-title" className="font-semibold">
              Consent history
            </h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-fg-muted">
                    <th className="py-1 pr-3">When</th>
                    <th className="py-1 pr-3">Channel</th>
                    <th className="py-1 pr-3">Purpose</th>
                    <th className="py-1 pr-3">Action</th>
                    <th className="py-1 pr-3">Source</th>
                    <th className="py-1 pr-3">Notice</th>
                    <th className="py-1">Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {r.history.map((h) => (
                    <tr key={h.id} className="border-b border-border align-top">
                      <td className="py-1 pr-3">{dateFmt.format(h.occurredAt)}</td>
                      <td className="py-1 pr-3">{h.channel}</td>
                      <td className="py-1 pr-3">{h.purpose}</td>
                      <td className="py-1 pr-3">{h.action}</td>
                      <td className="py-1 pr-3">
                        {CONSENT_SOURCE_LABELS[consentSourceKind(h.source)]}
                      </td>
                      <td className="py-1 pr-3" title={h.noticeText ?? undefined}>
                        v{h.noticeVersion}
                      </td>
                      <td className="py-1">{h.expiresAt ? dateFmt.format(h.expiresAt) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {open && moves.length ? (
          <section className={card} aria-labelledby="status-title">
            <h2 id="status-title" className="font-semibold">
              Update the request
            </h2>
            <DpdpForm
              action={updateRightsStatusAction.bind(null, slug, r.id)}
              label="Update request"
              submit="Update"
              className="mt-3 space-y-3"
            >
              <label className="block text-sm">
                Status
                <select name="status" className={input}>
                  {moves.map((s) => (
                    <option key={s} value={s}>
                      {RIGHTS_STATUS_LABELS[s]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                Note or answer (required to complete or reject)
                <textarea name="note" rows={3} maxLength={4000} className={input} />
              </label>
            </DpdpForm>
          </section>
        ) : null}

        {r.steps.length ? (
          <section className={card} aria-labelledby="steps-title">
            <h2 id="steps-title" className="font-semibold">
              History of this request
            </h2>
            <ol className="mt-2 space-y-1 text-sm">
              {r.steps.map((s, i) => (
                <li key={i}>
                  {dateFmt.format(new Date(s.at))}: {s.step}
                  {s.note ? ` (${s.note})` : ''}
                </li>
              ))}
            </ol>
          </section>
        ) : null}
      </main>
    </>
  );
}
