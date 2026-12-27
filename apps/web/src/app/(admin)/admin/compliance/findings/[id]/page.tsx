import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { FINDING_SOURCE_LABELS, FINDING_STATUS_LABELS, getFinding } from '@nudgely/db';
import { addFindingNoteAction, saveFindingAction } from '@/app/security-program-actions';
import { Card, fmtTime } from '@/components/admin-ui';
import { FindingForm, FindingNoteForm } from '@/components/finding-forms';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';
import { DueDate, FindingSeverityBadge, FindingStatusBadge } from '../badges';
import {
  SEVERITY_OPTIONS,
  SOURCE_OPTIONS,
  STATUS_OPTIONS,
  findingDefaults,
  ownerOptions,
} from '../finding-options';
import { FindingGuide } from '../guide';

export const metadata: Metadata = { title: 'Audit finding' };
export const dynamic = 'force-dynamic';

export default async function FindingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await requireStaff(['owner', 'developer']);
  const [f, owners] = await Promise.all([
    getFinding(appPool(), user.id, id),
    ownerOptions(user.id),
  ]);
  if (!f) notFound();
  const updates = f.updates ?? [];

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <div>
        <Link href="/admin/compliance/findings" className="text-sm text-primary hover:underline">
          ← All findings
        </Link>
        <h2 className="mt-2 flex flex-wrap items-center gap-2 text-h3 font-semibold">
          <span className="font-mono text-base text-fg-muted">{f.ref}</span>
          {f.title}
        </h2>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          <FindingSeverityBadge severity={f.severity} />
          <FindingStatusBadge status={f.status} />
          <span>{FINDING_SOURCE_LABELS[f.source]}</span>
          <span>· Fix by</span>
          <DueDate dueOn={f.dueOn} overdue={f.overdue} />
          <span>· recorded by {f.reportedBy}</span>
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div className="space-y-6">
          <Card title="Details">
            <FindingForm
              action={saveFindingAction.bind(null, f.id)}
              defaults={findingDefaults(f)}
              sources={SOURCE_OPTIONS}
              severities={SEVERITY_OPTIONS}
              statuses={STATUS_OPTIONS}
              owners={owners}
              isNew={false}
            />
          </Card>
          <Card title="History">
            <ol
              className="mb-4 space-y-3 border-l border-border pl-4"
              data-testid="finding-timeline"
            >
              {updates.map((u, n) => (
                <li key={n} className="text-sm">
                  <p className="text-xs text-fg-subtle">
                    {fmtTime(u.at)} · {u.by}
                    {u.status ? ` · ${FINDING_STATUS_LABELS[u.status]}` : ''}
                  </p>
                  <p className="whitespace-pre-line">{u.note}</p>
                </li>
              ))}
            </ol>
            <FindingNoteForm action={addFindingNoteAction.bind(null, f.id)} />
          </Card>
        </div>
        <FindingGuide />
      </div>
    </div>
  );
}
