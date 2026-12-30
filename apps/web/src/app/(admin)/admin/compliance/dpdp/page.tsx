import type { Metadata } from 'next';
import Link from 'next/link';
import { BREACH_NOTICE_TO_BRAND_HOURS, SUBPROCESSOR_NOTICE_DAYS } from '@nudgely/core';
import { breachConsole, dpaConsole, listIncidents, publicSubprocessors } from '@nudgely/db';
import {
  announceSubprocessorAction,
  draftBreachNoticesAction,
  editBreachDraftAction,
  publishDpaAction,
  sendBreachNoticesAction,
} from '@/app/dpdp-staff-actions';
import { Card, fmtDate, fmtTime } from '@/components/admin-ui';
import { DpdpForm } from '@/components/dpdp-forms';
import { nowMs } from '@/components/security-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'DPDP' };
export const dynamic = 'force-dynamic';

const input = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2';

// Console: DPA acceptances per brand, publishing a new DPA version, sub-processor change notices
// and breach notices to brands for personal-data incidents (F5).
export default async function DpdpConsolePage({
  searchParams,
}: {
  searchParams: Promise<{ incident?: string }>;
}) {
  const { user, staff } = await requireStaff(['owner', 'developer']);
  const { incident } = await searchParams;
  const pool = appPool();
  const [dpa, subs, incidents] = await Promise.all([
    dpaConsole(pool, user.id),
    publicSubprocessors(pool),
    listIncidents(pool, user.id),
  ]);
  const personal = incidents.filter((i) => i.personalData);
  const chosen = personal.find((i) => i.id === incident) ?? null;
  const notices = chosen ? await breachConsole(pool, user.id, chosen.id) : [];
  const drafts = notices.filter((n) => n.status === 'draft');
  const upToDate = dpa.brands.filter((b) => b.upToDate).length;
  const minEffective = new Date(nowMs() + (30 * 86_400_000 + 330 * 60_000))
    .toISOString()
    .slice(0, 10);

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <p className="text-sm text-fg-muted">
        Nudgely is a data processor under the DPDP Act. Brands are data fiduciaries. Legal text is a
        starting draft, to be reviewed by a lawyer.
      </p>

      <Card title="Breach notices to brands">
        <p className="text-sm text-fg-muted">
          For incidents marked as affecting personal data. Our DPA promises brands a notice within{' '}
          {BREACH_NOTICE_TO_BRAND_HOURS} hours, so they can tell customers and report to the Board
          within 72 hours.
        </p>
        {personal.length === 0 ? (
          <p className="mt-2 text-sm">No personal-data incidents.</p>
        ) : (
          <ul className="mt-3 space-y-1 text-sm">
            {personal.map((i) => (
              <li key={i.id}>
                <Link
                  href={`/admin/compliance/dpdp?incident=${i.id}`}
                  className={i.id === chosen?.id ? 'font-semibold' : 'text-primary hover:underline'}
                >
                  {i.ref} {i.title}
                </Link>{' '}
                <span className="text-fg-muted">
                  · detected {fmtTime(i.detectedAt)}
                  {i.dpdpNotifiedAt ? ` · brands told ${fmtTime(i.dpdpNotifiedAt)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
        {chosen ? (
          <div className="mt-5 space-y-4 border-t border-border pt-4">
            <h3 className="font-semibold">
              {chosen.ref}: {notices.length} notices ({drafts.length} drafts,{' '}
              {notices.length - drafts.length} sent)
            </h3>
            <DpdpForm
              action={draftBreachNoticesAction.bind(null, chosen.id)}
              label="Draft notices"
              submit="Draft notices"
              className="space-y-3"
            >
              <label className="block text-sm">
                Personal data affected (shown to brands)
                <input
                  name="dataAffected"
                  maxLength={1000}
                  className={input}
                  placeholder="For example: customer names and phone numbers"
                />
              </label>
              <label className="block text-sm">
                Only these brand ids (optional; empty means every live brand)
                <input name="brands" maxLength={4000} className={`${input} font-mono text-xs`} />
              </label>
            </DpdpForm>
            {notices.map((n) => (
              <details key={n.id} className="rounded-md border border-border p-3 text-sm">
                <summary className="cursor-pointer">
                  {n.brand} · {n.status === 'sent' ? `sent ${fmtTime(n.sentAt)}` : 'draft'}
                  {n.acknowledgedAt ? ` · read ${fmtTime(n.acknowledgedAt)}` : ''}
                </summary>
                {n.status === 'draft' ? (
                  <DpdpForm
                    action={editBreachDraftAction.bind(null, chosen.id, n.workspaceId)}
                    label={`Edit draft for ${n.brand}`}
                    submit="Save draft"
                    className="mt-3 space-y-2"
                  >
                    {(
                      [
                        ['whatHappened', 'What happened', n.whatHappened],
                        ['dataAffected', 'Data affected', n.dataAffected],
                        ['stepsTaken', 'What we did', n.stepsTaken],
                        ['contact', 'Contact', n.contact],
                      ] as const
                    ).map(([name, label, value]) => (
                      <label key={name} className="block">
                        {label}
                        <textarea
                          name={name}
                          rows={2}
                          maxLength={4000}
                          defaultValue={value}
                          className={input}
                        />
                      </label>
                    ))}
                  </DpdpForm>
                ) : (
                  <div className="mt-2 space-y-1">
                    <p>{n.whatHappened}</p>
                    <p>{n.dataAffected}</p>
                    <p>{n.stepsTaken}</p>
                  </div>
                )}
              </details>
            ))}
            {drafts.length ? (
              <DpdpForm
                action={sendBreachNoticesAction.bind(null, chosen.id)}
                label="Send notices"
                submit={`Send ${drafts.length} notices`}
                danger
                className="space-y-2"
              >
                <p className="text-sm">
                  Sends each draft to that brand: an in-app notice to owners and admins, and an
                  email. Type SEND to confirm.
                </p>
                <input
                  name="confirm"
                  required
                  aria-label="Type SEND to confirm"
                  autoComplete="off"
                  className={input}
                />
              </DpdpForm>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Card title="Data Processing Agreement">
        <p className="text-sm">
          Latest version {dpa.latest ?? 'none'} ·{' '}
          <Link href="/legal/dpa" className="text-primary hover:underline">
            Read
          </Link>{' '}
          · {upToDate} of {dpa.brands.length} brands accepted the latest version.
        </p>
        <div className="mt-3 max-h-80 overflow-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-fg-muted">
                <th className="py-1 pr-3">Brand</th>
                <th className="py-1 pr-3">Accepted</th>
                <th className="py-1">By</th>
              </tr>
            </thead>
            <tbody>
              {dpa.brands.map((b) => (
                <tr key={b.id} className="border-b border-border">
                  <td className="py-1 pr-3">
                    <Link href={`/admin/brands/${b.id}`} className="text-primary hover:underline">
                      {b.name}
                    </Link>
                  </td>
                  <td className={`py-1 pr-3 ${b.upToDate ? 'text-success' : 'text-warning'}`}>
                    {b.acceptedVersion
                      ? `${b.acceptedVersion}, ${fmtDate(b.acceptedAt)}`
                      : 'Not accepted'}
                  </td>
                  <td className="py-1">{b.acceptedBy ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {staff.level === 'owner' ? (
          <details className="mt-4">
            <summary className="cursor-pointer text-sm text-primary">Publish a new version</summary>
            <DpdpForm
              action={publishDpaAction}
              label="Publish DPA version"
              submit="Publish and tell owners"
              className="mt-3 space-y-3"
            >
              <p className="text-sm text-fg-muted">
                Update the text on /legal/dpa first. Owners are told in the app and by email, and
                must accept again. It takes effect at least 30 days later.
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="text-sm">
                  Version (date)
                  <input
                    name="version"
                    required
                    pattern="\d{4}-\d{2}-\d{2}"
                    placeholder="2027-03-01"
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  Takes effect
                  <input
                    name="effective"
                    type="date"
                    required
                    min={minEffective}
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  Title
                  <input
                    name="title"
                    required
                    maxLength={140}
                    defaultValue="Data Processing Agreement"
                    className={input}
                  />
                </label>
              </div>
              <label className="block text-sm">
                What changed (shown to owners)
                <textarea name="summary" required rows={3} maxLength={2000} className={input} />
              </label>
            </DpdpForm>
          </details>
        ) : null}
      </Card>

      <Card title="Sub-processors">
        <p className="text-sm text-fg-muted">
          Public list:{' '}
          <Link href="/legal/sub-processors" className="text-primary hover:underline">
            /legal/sub-processors
          </Link>
          . New or changed ones need {SUBPROCESSOR_NOTICE_DAYS} days’ notice; owners are told in the
          app and by email.
        </p>
        <ul className="mt-3 space-y-1 text-sm">
          {subs.current.map((s) => (
            <li key={s.id}>
              <span className="font-medium">{s.name}</span> · {s.purpose} · {s.location}
            </li>
          ))}
        </ul>
        {subs.changes.length ? (
          <ul className="mt-3 space-y-1 text-sm text-fg-muted">
            {subs.changes.map((c) => (
              <li key={c.id}>
                {c.change} {c.name}, effective {fmtDate(c.effectiveAt)}
                {c.upcoming ? ' (coming)' : ''}
              </li>
            ))}
          </ul>
        ) : null}
        <details className="mt-4">
          <summary className="cursor-pointer text-sm text-primary">Announce a change</summary>
          <DpdpForm
            action={announceSubprocessorAction}
            label="Announce sub-processor change"
            submit="Announce"
            className="mt-3 space-y-3"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">
                Change
                <select name="change" className={input}>
                  <option value="added">New sub-processor</option>
                  <option value="changed">Change to an existing one</option>
                  <option value="removed">Removing one</option>
                </select>
              </label>
              <label className="text-sm">
                Existing sub-processor (for a change or removal)
                <select name="id" className={input} defaultValue="">
                  <option value="">—</option>
                  {subs.current.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm">
                Name
                <input name="name" maxLength={120} className={input} />
              </label>
              <label className="text-sm">
                Location
                <input name="location" maxLength={120} className={input} />
              </label>
              <label className="text-sm">
                Purpose
                <input name="purpose" maxLength={400} className={input} />
              </label>
              <label className="text-sm">
                Personal data
                <input name="dataCategories" maxLength={400} className={input} />
              </label>
              <label className="text-sm">
                Takes effect (at least {SUBPROCESSOR_NOTICE_DAYS} days ahead for new or changed)
                <input name="effective" type="date" className={input} />
              </label>
            </div>
            <label className="block text-sm">
              Summary (shown to owners)
              <textarea name="summary" required rows={2} maxLength={1000} className={input} />
            </label>
          </DpdpForm>
        </details>
      </Card>
    </div>
  );
}
