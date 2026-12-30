import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  BOARD_REPORT_HOURS,
  CM_ALGORITHMS,
  CONSENT_CHANNEL_LABELS,
  CONSENT_REGISTER_CHANNELS,
  RIGHTS_KINDS,
  RIGHTS_KIND_LABELS,
  RIGHTS_STATUS_LABELS,
  breachBoardTemplate,
  breachCustomerTemplate,
  can,
} from '@nudgely/core';
import {
  dpaStatus,
  getPrivacySettings,
  listBreachNotices,
  listConsentManagers,
  listRightsRequests,
} from '@nudgely/db';
import {
  acceptDpaAction,
  acknowledgeBreachAction,
  addConsentManagerAction,
  createRightsRequestAction,
  rotateRequestLinkAction,
  savePrivacySettingsAction,
  setConsentManagerStatusAction,
} from '@/app/privacy-actions';
import { DpdpForm } from '@/components/dpdp-forms';
import { nowMs } from '@/components/security-ui';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Privacy' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dayFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const card = 'rounded-lg border border-border bg-surface p-5';
const input = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2';
const ALG_LABEL: Record<string, string> = {
  'hmac-sha256': 'Shared secret (HMAC-SHA256)',
  'jws-es256': 'Signed JWS, ES256 public key',
  'jws-rs256': 'Signed JWS, RS256 public key',
  'jws-eddsa': 'Signed JWS, Ed25519 public key',
};

// F5: DPDP Act 2023 + DPDP Rules 2025 + TRAI consent register, in one place for the brand.
export default async function PrivacyPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const pool = appPool();
  const seeRequests =
    can(membership.role, 'erasure.create') || can(membership.role, 'erasure.execute');
  const [dpa, settings, managers, breaches, requests] = await Promise.all([
    dpaStatus(pool, actor),
    getPrivacySettings(pool, actor),
    listConsentManagers(pool, actor),
    listBreachNotices(pool, actor),
    seeRequests ? listRightsRequests(pool, actor) : Promise.resolve([]),
  ]);
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const base = (process.env.APP_BASE_URL || process.env.BETTER_AUTH_URL || '').replace(/\/+$/, '');
  const formLink =
    settings.publicToken && settings.publicRequests
      ? `${base}/privacy-request/${settings.publicToken}`
      : null;
  const W = `/w/${slug}`;
  const grievance =
    [settings.grievanceName, settings.grievanceEmail, settings.grievancePhone]
      .filter(Boolean)
      .join(', ') || null;

  return (
    <>
      <TopBar title="Privacy" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <p className="text-sm text-fg-muted">
          Under India’s DPDP Act you are the data fiduciary for your customers’ data and Nudgely is
          your data processor. Legal text here is a starting draft, to be reviewed by a lawyer.
        </p>

        {breaches.length ? (
          <section aria-labelledby="breach-title" className={`${card} border-danger`}>
            <h2 id="breach-title" className="font-semibold text-danger">
              Security incident notices from Nudgely
            </h2>
            {breaches.map((b) => {
              const n = { ...b, incidentRef: b.incidentRef };
              const brand = { name: membership.name, contact: grievance };
              return (
                <article key={b.id} className="mt-4 space-y-2 text-sm">
                  <p className="font-medium">
                    {b.incidentRef} · sent {dateFmt.format(b.sentAt)}
                    {b.acknowledgedAt ? ` · read ${dateFmt.format(b.acknowledgedAt)}` : ''}
                  </p>
                  <p>
                    <strong>What happened:</strong> {b.whatHappened}
                  </p>
                  <p>
                    <strong>Data affected:</strong> {b.dataAffected}
                  </p>
                  <p>
                    <strong>What we did:</strong> {b.stepsTaken}
                  </p>
                  <p>
                    <strong>Contact:</strong> {b.contact}
                  </p>
                  <p className="rounded-md bg-warning-bg p-3">
                    As data fiduciary you may need to tell affected customers, and send a detailed
                    report to the Data Protection Board within {BOARD_REPORT_HOURS} hours of
                    becoming aware (DPDP Rules 2025, Rule 7). Templates below.
                  </p>
                  <details>
                    <summary className="cursor-pointer text-primary">
                      Template: notice to your customers
                    </summary>
                    <pre className="mt-2 whitespace-pre-wrap rounded-md bg-surface-2 p-3 text-xs">
                      {breachCustomerTemplate(n, brand)}
                    </pre>
                  </details>
                  <details>
                    <summary className="cursor-pointer text-primary">
                      Template: report to the Data Protection Board
                    </summary>
                    <pre className="mt-2 whitespace-pre-wrap rounded-md bg-surface-2 p-3 text-xs">
                      {breachBoardTemplate(n, brand)}
                    </pre>
                  </details>
                  {!b.acknowledgedAt && canEdit ? (
                    <DpdpForm
                      action={acknowledgeBreachAction.bind(null, slug, b.id)}
                      label="Mark notice read"
                      submit="Mark as read"
                    />
                  ) : null}
                </article>
              );
            })}
          </section>
        ) : null}

        <section aria-labelledby="dpa-title" className={card}>
          <h2 id="dpa-title" className="font-semibold">
            Data Processing Agreement
          </h2>
          {dpa.latest ? (
            <>
              <p className="mt-1 text-sm">
                Latest version {dpa.latest.version}
                {new Date(dpa.latest.effectiveAt).getTime() > nowMs()
                  ? `, takes effect ${dayFmt.format(new Date(dpa.latest.effectiveAt))}`
                  : ''}
                .{' '}
                <Link href="/legal/dpa" className="text-primary hover:underline" target="_blank">
                  Read the agreement
                </Link>{' '}
                ·{' '}
                <Link
                  href="/legal/sub-processors"
                  className="text-primary hover:underline"
                  target="_blank"
                >
                  Sub-processors
                </Link>
              </p>
              <p
                className={`mt-2 text-sm ${dpa.upToDate ? 'text-success' : dpa.overdue ? 'font-medium text-danger' : 'text-warning'}`}
              >
                {dpa.upToDate
                  ? `Accepted by ${dpa.acceptances.find((a) => a.version === dpa.latest!.version)?.acceptedBy} on ${dateFmt.format(new Date(dpa.acceptances.find((a) => a.version === dpa.latest!.version)!.acceptedAt))}.`
                  : dpa.overdue
                    ? 'Not accepted yet. The owner needs to accept it.'
                    : `Not accepted yet. What changed: ${dpa.latest.summary}`}
              </p>
              {!dpa.upToDate && dpa.isOwner ? (
                <div className="mt-3">
                  <DpdpForm
                    action={acceptDpaAction.bind(null, slug, dpa.latest.version)}
                    label="Accept the DPA"
                    submit="Accept"
                  >
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" name="agree" value="yes" required className="mt-1" />
                      <span>
                        I have read the Data Processing Agreement version {dpa.latest.version} and
                        accept it for {membership.name}.
                      </span>
                    </label>
                  </DpdpForm>
                </div>
              ) : !dpa.upToDate ? (
                <p className="mt-2 text-sm text-fg-muted">Only the account owner can accept it.</p>
              ) : null}
              {dpa.acceptances.length ? (
                <details className="mt-3 text-sm">
                  <summary className="cursor-pointer text-primary">Acceptance history</summary>
                  <ul className="mt-2 space-y-1">
                    {dpa.acceptances.map((a) => (
                      <li key={a.version}>
                        Version {a.version}: {a.acceptedBy} ({a.role}),{' '}
                        {dateFmt.format(new Date(a.acceptedAt))}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          ) : (
            <p className="mt-1 text-sm text-fg-muted">No agreement published yet.</p>
          )}
        </section>

        <section aria-labelledby="settings-title" className={card}>
          <h2 id="settings-title" className="font-semibold">
            Consent expiry, request deadline and grievance officer
          </h2>
          {canEdit ? (
            <DpdpForm
              action={savePrivacySettingsAction.bind(null, slug)}
              label="Privacy settings"
              submit="Save"
              className="mt-3 space-y-4"
            >
              <fieldset>
                <legend className="text-sm font-medium">Marketing consent lasts (days)</legend>
                <p className="text-xs text-fg-muted">
                  Leave empty for no expiry (the default). When set, new marketing consent on that
                  channel expires after this many days and offers stop until the customer agrees
                  again. TRAI’s 2026 amendment has not been confirmed to require re-consent; check
                  with your counsel.
                </p>
                <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-5">
                  {CONSENT_REGISTER_CHANNELS.map((c) => (
                    <label key={c} className="text-sm">
                      {CONSENT_CHANNEL_LABELS[c]}
                      <input
                        name={`expiry_${c}`}
                        type="number"
                        min={1}
                        max={3650}
                        defaultValue={settings.expiry[c] ?? ''}
                        className={input}
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
              <label className="block text-sm font-medium">
                Answer customer requests within (days, 1 to 90)
                <input
                  name="rightsDueDays"
                  type="number"
                  min={1}
                  max={90}
                  required
                  defaultValue={settings.rightsDueDays}
                  className={input}
                />
              </label>
              <fieldset className="grid gap-3 sm:grid-cols-3">
                <legend className="text-sm font-medium">
                  Grievance officer (shown on your request form)
                </legend>
                <label className="text-sm">
                  Name
                  <input
                    name="grievanceName"
                    maxLength={120}
                    defaultValue={settings.grievanceName ?? ''}
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  Email
                  <input
                    name="grievanceEmail"
                    type="email"
                    maxLength={200}
                    defaultValue={settings.grievanceEmail ?? ''}
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  Phone
                  <input
                    name="grievancePhone"
                    type="tel"
                    maxLength={20}
                    defaultValue={settings.grievancePhone ?? ''}
                    className={input}
                  />
                </label>
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="publicRequests"
                  defaultChecked={settings.publicRequests}
                />{' '}
                Turn on a request form customers can use without logging in
              </label>
            </DpdpForm>
          ) : (
            <p className="mt-2 text-sm text-fg-muted">
              Your role can read but not change these settings.
            </p>
          )}
          {formLink ? (
            <div className="mt-4 space-y-2 text-sm">
              <p>
                Share this link (for example in your privacy policy or footer):{' '}
                <code className="break-all font-mono">{formLink}</code>
              </p>
              {canEdit ? (
                <DpdpForm
                  action={rotateRequestLinkAction.bind(null, slug)}
                  label="Make a new link"
                  submit="Make a new link"
                />
              ) : null}
            </div>
          ) : null}
        </section>

        <section aria-labelledby="register-title" className={card}>
          <h2 id="register-title" className="font-semibold">
            Consent register
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Every consent and withdrawal with purpose, channel, source, the notice shown and its
            expiry. Each contact’s history is on their page and on a request page.
          </p>
          {can(membership.role, 'consents.read') ? (
            <form
              action={`${W}/settings/privacy/register`}
              method="get"
              className="mt-3 flex flex-wrap items-end gap-3 text-sm"
            >
              <label>
                From
                <input type="date" name="from" className={input} />
              </label>
              <label>
                To
                <input type="date" name="to" className={input} />
              </label>
              <button
                type="submit"
                className="rounded-md bg-primary px-4 py-2 font-medium text-white"
              >
                Download CSV
              </button>
            </form>
          ) : null}
        </section>

        {seeRequests ? (
          <section aria-labelledby="requests-title" className={card}>
            <h2 id="requests-title" className="font-semibold">
              Customer requests (access, correction, erasure, grievances)
            </h2>
            {requests.length === 0 ? (
              <p className="mt-2 text-sm text-fg-muted">No requests yet.</p>
            ) : (
              <ul className="mt-3 divide-y divide-border text-sm">
                {requests.map((r) => (
                  <li
                    key={r.id}
                    className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                  >
                    <Link
                      href={`${W}/settings/privacy/requests/${r.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {RIGHTS_KIND_LABELS[r.kind]} ·{' '}
                      {r.requesterName || r.requesterEmail || r.requesterPhone || 'Linked contact'}
                    </Link>
                    <span className={r.overdue ? 'font-medium text-danger' : 'text-fg-muted'}>
                      {RIGHTS_STATUS_LABELS[r.status]}
                      {r.completedAt
                        ? ` · ${dayFmt.format(r.completedAt)}`
                        : ` · due ${dayFmt.format(r.dueAt)}${r.overdue ? ' (overdue)' : ''}`}
                      {r.source === 'public_form' ? ' · from the form' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {can(membership.role, 'erasure.create') ? (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm text-primary">
                  Record a request you received
                </summary>
                <DpdpForm
                  action={createRightsRequestAction.bind(null, slug)}
                  label="New request"
                  submit="Record request"
                  className="mt-3 space-y-3"
                >
                  <label className="block text-sm font-medium">
                    What did they ask for?
                    <select name="kind" className={input}>
                      {RIGHTS_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {RIGHTS_KIND_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="text-sm">
                      Name
                      <input name="name" maxLength={120} className={input} />
                    </label>
                    <label className="text-sm">
                      Phone
                      <input name="phone" type="tel" maxLength={20} className={input} />
                    </label>
                    <label className="text-sm">
                      Email
                      <input name="email" type="email" maxLength={200} className={input} />
                    </label>
                  </div>
                  <label className="block text-sm">
                    Details
                    <textarea name="details" rows={2} maxLength={4000} className={input} />
                  </label>
                  <label className="block text-sm">
                    How did you confirm it is them?
                    <input
                      name="verification"
                      required
                      minLength={10}
                      maxLength={500}
                      className={input}
                    />
                  </label>
                </DpdpForm>
              </details>
            ) : null}
          </section>
        ) : null}

        <section aria-labelledby="cm-title" className={card}>
          <h2 id="cm-title" className="font-semibold">
            Consent Managers
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Consent Managers registered with the Data Protection Board can send your customers’
            consents and withdrawals here. Withdrawals stop messages at once. There is no standard
            Consent Manager API yet, so Nudgely accepts a simple signed format (see the developer
            docs).
          </p>
          {managers.length ? (
            <ul className="mt-3 divide-y divide-border text-sm">
              {managers.map((m) => (
                <li key={m.id} className="space-y-1 py-2">
                  <p className="font-medium">
                    {m.name}
                    {m.registrationNo ? ` (${m.registrationNo})` : ''} ·{' '}
                    {m.status === 'active' ? 'On' : 'Off'}
                  </p>
                  <p className="text-fg-muted">
                    {ALG_LABEL[m.algorithm]} · channels{' '}
                    {m.channels.map((c) => CONSENT_CHANNEL_LABELS[c]).join(', ')} · applied{' '}
                    {m.artefacts.applied}, not matched {m.artefacts.unmatched}
                    {m.lastReceivedAt ? ` · last ${dateFmt.format(m.lastReceivedAt)}` : ''}
                  </p>
                  <p className="text-fg-muted">
                    Endpoint:{' '}
                    <code className="break-all font-mono">{`${base}/api/consent-manager/${m.id}`}</code>
                  </p>
                  {canEdit ? (
                    <DpdpForm
                      action={setConsentManagerStatusAction.bind(
                        null,
                        slug,
                        m.id,
                        m.status === 'active' ? 'disabled' : 'active',
                      )}
                      label={`Turn ${m.name} ${m.status === 'active' ? 'off' : 'on'}`}
                      submit={m.status === 'active' ? 'Turn off' : 'Turn on'}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {canEdit && can(membership.role, 'credentials.manage') ? (
            <details className="mt-4">
              <summary className="cursor-pointer text-sm text-primary">
                Add a Consent Manager
              </summary>
              <DpdpForm
                action={addConsentManagerAction.bind(null, slug)}
                label="Add a Consent Manager"
                submit="Add"
                once
                className="mt-3 space-y-3"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-sm">
                    Name
                    <input name="name" required maxLength={120} className={input} />
                  </label>
                  <label className="text-sm">
                    Board registration number (optional)
                    <input name="registrationNo" maxLength={80} className={input} />
                  </label>
                </div>
                <label className="block text-sm">
                  How its messages are signed
                  <select name="algorithm" className={input}>
                    {CM_ALGORITHMS.map((a) => (
                      <option key={a} value={a}>
                        {ALG_LABEL[a]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm">
                  Public key (PEM, for JWS)
                  <textarea
                    name="publicKeyPem"
                    rows={4}
                    maxLength={8000}
                    className={`${input} font-mono text-xs`}
                  />
                </label>
                <label className="block text-sm">
                  Key id (optional, must match the JWS kid)
                  <input name="keyId" maxLength={120} className={input} />
                </label>
                <fieldset>
                  <legend className="text-sm">
                    Channels its consents cover when an artefact does not say
                  </legend>
                  <div className="mt-1 flex flex-wrap gap-4 text-sm">
                    {CONSENT_REGISTER_CHANNELS.map((c) => (
                      <label key={c} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          name="channels"
                          value={c}
                          defaultChecked={['whatsapp', 'sms', 'email'].includes(c)}
                        />
                        {CONSENT_CHANNEL_LABELS[c]}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </DpdpForm>
            </details>
          ) : null}
        </section>

        <section aria-labelledby="erasure-link-title" className={card}>
          <h2 id="erasure-link-title" className="font-semibold">
            Erasure certificates
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Every completed erasure has a certificate (PDF or JSON with a SHA-256 hash) with no
            personal data on it.{' '}
            <Link
              href={`${W}/settings/compliance#erasure-title`}
              className="text-primary hover:underline"
            >
              See erasure requests
            </Link>
          </p>
        </section>
      </main>
    </>
  );
}
