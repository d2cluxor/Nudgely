import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { WAREHOUSE_TABLES, can, isIndiaRegion, type WarehouseTableName } from '@nudgely/core';
import { listWarehouseExports, warehouseExportRuns, type WarehouseExportView } from '@nudgely/db';
import {
  connectWarehouseAction,
  disconnectWarehouseAction,
  pauseWarehouseAction,
  resetWarehouseAction,
  runWarehouseNowAction,
  updateWarehouseAction,
} from '@/app/warehouse-actions';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import {
  ConnectBigQueryForm,
  ConnectS3Form,
  ExportSettingsForm,
} from '@/components/warehouse-forms';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Data export' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const RUN_WORDS = {
  running: 'Running',
  succeeded: 'Done',
  partial: 'Partly done',
  failed: 'Failed',
} as const;

function where(e: WarehouseExportView): string {
  const c = e.config as Record<string, string | undefined>;
  return e.destination === 's3'
    ? `${c.endpoint ? 'S3-compatible' : 'Amazon S3'} · ${c.bucket}/${c.prefix} · ${c.region} · ${c.format === 'ndjson' ? 'JSON lines' : 'Parquet'}`
    : `BigQuery · ${c.projectId}.${c.dataset} · ${c.location}`;
}

// H4: copy the brand's own data to BigQuery or S3 every day or hour. Owner, admin and developer
// manage it; staff viewing the brand can look but never change it.
export default async function DataExportPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canManage = can(membership.role, 'data_export.manage') && !viewAs;
  const canPii = can(membership.role, 'contacts.export_pii');
  const exports = await listWarehouseExports(appPool(), actor);
  const runs = await Promise.all(
    exports.map((e) => warehouseExportRuns(appPool(), actor, e.id, 10)),
  );

  return (
    <>
      <TopBar title="Data export" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section className="rounded-lg border border-border bg-surface p-5">
          <h2 className="font-semibold">Your data in your own warehouse</h2>
          <p className="mt-1 text-sm text-fg-muted">
            Every day (or hour) we copy what changed to your BigQuery dataset or S3 bucket: contacts
            and their consent, consent history, messages and delivery events, campaigns and results,
            journeys and enrollments, orders and attribution, link clicks and conversations. The
            first copy includes everything so far. Copies are safe to repeat: nothing is duplicated
            in BigQuery, and in S3 a repeated file replaces itself.
          </p>
          <p className="mt-2 text-sm text-fg-muted">
            <span className="font-medium text-fg">Erased customers:</span> when a customer is
            erased, the next copy replaces their contact row with an empty one (erased = true) and
            lists them in the <span className="font-mono">erasures</span> table. BigQuery is updated
            in place. In S3, older files are not changed: delete the listed contacts from your
            copies within 7 days, as your privacy notice promises.
          </p>
          <p className="mt-2 text-sm text-fg-muted">
            <span className="font-medium text-fg">Where the data lives:</span> choose an India
            region (S3 Mumbai or Hyderabad, BigQuery Mumbai or Delhi) to keep customer data in
            India.
          </p>
        </section>

        {exports.map((e, i) => (
          <section
            key={e.id}
            className="space-y-4 rounded-lg border border-border bg-surface p-5"
            data-testid="warehouse-export"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="font-semibold">
                  {e.name}{' '}
                  <span
                    className={`ml-1 rounded px-2 py-0.5 text-xs ${e.status === 'active' ? (e.consecutiveFailures ? 'bg-warning-bg' : 'bg-success-bg') : 'bg-surface-2'}`}
                  >
                    {e.status === 'paused'
                      ? 'Paused'
                      : e.running
                        ? 'Running now'
                        : e.consecutiveFailures
                          ? `${e.consecutiveFailures} failed in a row`
                          : 'On'}
                  </span>
                </h2>
                <p className="mt-1 font-mono text-xs text-fg-muted">{where(e)}</p>
                {!isIndiaRegion(
                  e.destination,
                  String(e.config.region ?? e.config.location ?? ''),
                ) ? (
                  <p className="mt-1 text-xs text-fg-muted">Stored outside India.</p>
                ) : null}
                <p className="mt-1 text-sm text-fg-muted">
                  {e.schedule === 'hourly' ? 'Every hour' : 'Every day'} ·{' '}
                  {e.includePii ? 'with personal data' : 'phone and email hashed'}
                  {e.lastSuccessAt
                    ? ` · last copy ${timeFmt.format(e.lastSuccessAt)}`
                    : ' · first copy not done yet'}
                  {e.nextRunAt && e.status === 'active'
                    ? ` · next ${timeFmt.format(e.nextRunAt)}`
                    : ''}
                  {` · alert after ${e.alertAfterFailures} failed ${e.alertAfterFailures === 1 ? 'run' : 'runs'} in a row`}
                </p>
                {e.lastError ? (
                  <p
                    role="alert"
                    className="mt-2 rounded-md border border-warning bg-warning-bg p-2 text-sm"
                  >
                    {e.lastError}
                  </p>
                ) : null}
              </div>
              {canManage ? (
                <div className="flex flex-wrap gap-1">
                  {e.status === 'active' ? (
                    <ActionButton
                      action={runWarehouseNowAction.bind(null, slug, e.id)}
                      label="Run now"
                    />
                  ) : null}
                  <ActionButton
                    action={pauseWarehouseAction.bind(null, slug, e.id, e.status === 'active')}
                    label={e.status === 'active' ? 'Pause' : 'Resume'}
                  />
                  <ActionButton
                    action={resetWarehouseAction.bind(null, slug, e.id)}
                    label="Copy everything again"
                    confirmText="Copy all your data again from the start? Use this if the tables or files in your warehouse were deleted."
                  />
                  <ActionButton
                    action={disconnectWarehouseAction.bind(null, slug, e.id)}
                    label="Disconnect"
                    tone="danger"
                    confirmText="Disconnect this export? The stored key is destroyed. Data already copied stays in your warehouse."
                  />
                </div>
              ) : null}
            </div>

            <details>
              <summary className="cursor-pointer text-sm font-medium">
                Rows copied per table
              </summary>
              <table className="mt-2 w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Table</th>
                    <th className="py-1 pr-3 font-medium">Rows copied</th>
                    <th className="py-1 font-medium">Up to</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {e.progress.map((p) => (
                    <tr key={p.table}>
                      <td className="py-1 pr-3">
                        {WAREHOUSE_TABLES[p.table].label}{' '}
                        <span className="font-mono text-xs text-fg-subtle">{p.table}</span>
                      </td>
                      <td className="py-1 pr-3">{num(p.rows)}</td>
                      <td className="py-1">
                        {p.watermarkAt
                          ? timeFmt.format(p.watermarkAt)
                          : p.backfilledAt
                            ? 'Nothing yet'
                            : 'Waiting for first copy'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>

            <details>
              <summary className="cursor-pointer text-sm font-medium">Recent runs</summary>
              {runs[i]!.length ? (
                <table className="mt-2 w-full text-sm" data-testid="warehouse-runs">
                  <thead className="text-left text-fg-muted">
                    <tr>
                      <th className="py-1 pr-3 font-medium">Started</th>
                      <th className="py-1 pr-3 font-medium">Result</th>
                      <th className="py-1 pr-3 font-medium">Rows</th>
                      <th className="py-1 font-medium">Problem</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {runs[i]!.map((r) => (
                      <tr key={r.id} className="align-top">
                        <td className="py-1 pr-3">
                          {timeFmt.format(r.startedAt)}
                          {r.backfill ? (
                            <span className="block text-xs text-fg-muted">first full copy</span>
                          ) : null}
                          {r.trigger !== 'schedule' ? (
                            <span className="block text-xs text-fg-muted">
                              {r.trigger === 'manual' ? 'run now' : `retry ${r.attempt - 1}`}
                            </span>
                          ) : null}
                        </td>
                        <td className="py-1 pr-3">{RUN_WORDS[r.status]}</td>
                        <td className="py-1 pr-3">
                          {num(Object.values(r.rowCounts).reduce((a, b) => a + b, 0))}
                        </td>
                        <td className="py-1 text-fg-muted">
                          {r.error ?? ''}
                          {Object.keys(r.errors).length ? (
                            <span className="block text-xs">
                              {Object.keys(r.errors)
                                .map((t) => WAREHOUSE_TABLES[t as WarehouseTableName]?.label ?? t)
                                .join(', ')}
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="mt-2 text-sm text-fg-muted">No runs yet.</p>
              )}
            </details>

            {canManage ? (
              <details>
                <summary className="cursor-pointer text-sm font-medium">
                  Change schedule, tables, personal data or alerts
                </summary>
                <div className="mt-3">
                  <ExportSettingsForm
                    action={updateWarehouseAction.bind(null, slug, e.id)}
                    schedule={e.schedule}
                    includePii={e.includePii}
                    tables={e.tables}
                    canPii={canPii}
                    prefix={`ex-${e.id.slice(0, 8)}`}
                    alertAfterFailures={e.alertAfterFailures}
                  />
                </div>
              </details>
            ) : null}
          </section>
        ))}

        {canManage && exports.length < 3 ? (
          <>
            <section className="rounded-lg border border-border bg-surface p-5">
              <h2 className="mb-1 font-semibold">Connect Amazon S3 or Cloudflare R2</h2>
              <p className="mb-4 text-sm text-fg-muted">
                Files land in <span className="font-mono">folder/table/dt=YYYY-MM-DD/</span>, ready
                for Athena, Redshift Spectrum, Snowflake or DuckDB. A row that changes again appears
                in a later file: use the newest <span className="font-mono">updated_at</span> per
                id.
              </p>
              <ConnectS3Form
                action={connectWarehouseAction.bind(null, slug, 's3')}
                canPii={canPii}
              />
            </section>
            <section className="rounded-lg border border-border bg-surface p-5">
              <h2 className="mb-1 font-semibold">Connect BigQuery</h2>
              <p className="mb-4 text-sm text-fg-muted">
                One table per kind of data, kept up to date in place (new rows added, changed rows
                updated).
              </p>
              <ConnectBigQueryForm
                action={connectWarehouseAction.bind(null, slug, 'bigquery')}
                canPii={canPii}
              />
            </section>
          </>
        ) : !canManage ? (
          <p className="text-sm text-fg-muted">
            {viewAs
              ? 'Nudgely support cannot change data exports.'
              : 'Only the owner, an admin or a developer can connect or change exports.'}
          </p>
        ) : null}
      </main>
    </>
  );
}
