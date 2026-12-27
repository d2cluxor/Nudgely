import type { Metadata } from 'next';
import { EVIDENCE_INFO, EVIDENCE_KINDS } from '@nudgely/db';
import { Card } from '@/components/admin-ui';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Evidence export' };
export const dynamic = 'force-dynamic';

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm shadow-xs';

/** Today and a year ago, in India time. */
function defaultRange() {
  const today = new Date(Date.now() + 330 * 60_000);
  const from = new Date(today);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  return { from: from.toISOString().slice(0, 10), to: today.toISOString().slice(0, 10) };
}

export default async function EvidencePage() {
  await requireStaff(['owner']);
  const { from, to } = defaultRange();
  return (
    <div className="space-y-6 p-4 lg:p-8">
      <p className="max-w-3xl text-fg-muted">
        Download records for an auditor as CSV files. Every download is written to the console audit
        log. The written policies, risk register and other documents are in the repo under{' '}
        <code>docs/compliance</code>; they are not served by the app.
      </p>
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {EVIDENCE_KINDS.map((k) => (
          <li key={k} data-testid={`evidence-${k}`}>
            <Card title={EVIDENCE_INFO[k].label} className="h-full">
              <p className="mb-3 text-sm text-fg-muted">{EVIDENCE_INFO[k].description}</p>
              <form method="get" action="/admin/compliance/evidence/download" className="space-y-3">
                <input type="hidden" name="kind" value={k} />
                <div className="grid grid-cols-2 gap-2">
                  <label className="block text-sm font-medium">
                    From
                    <input
                      type="date"
                      name="from"
                      required
                      defaultValue={from}
                      max={to}
                      className={inputCls}
                    />
                  </label>
                  <label className="block text-sm font-medium">
                    To
                    <input
                      type="date"
                      name="to"
                      required
                      defaultValue={to}
                      max={to}
                      className={inputCls}
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  className="inline-flex min-h-11 items-center rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
                >
                  Download CSV
                </button>
              </form>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
