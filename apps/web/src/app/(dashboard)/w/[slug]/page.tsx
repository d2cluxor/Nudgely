import { AlertTriangle, CheckCircle2, Circle, Info, XCircle } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@nudgely/core';
import {
  getHomeSummary,
  getSetupProgress,
  listAuditLogs,
  isRawTableChange,
  type AttentionItem,
  type AuditEntry,
} from '@nudgely/db';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Home' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const SEVERITY_ICON = {
  danger: { icon: XCircle, className: 'text-danger', sr: 'Problem: ' },
  warning: { icon: AlertTriangle, className: 'text-warning', sr: 'Warning: ' },
  info: { icon: Info, className: 'text-primary', sr: '' },
} as const;

// Doc 09 H1: the setup checklist until the first message is delivered, then the daily summary.
export default async function HomePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const W = `/w/${slug}`;
  const setup = await getSetupProgress(appPool(), actor);
  const showSummary = setup.armed || setup.delivered;
  const seeActivity =
    can(membership.role, 'audit.read') || can(membership.role, 'audit.read_developer');
  const [summary, activity] = showSummary
    ? await Promise.all([
        getHomeSummary(appPool(), actor),
        seeActivity
          ? listAuditLogs(appPool(), actor, { limit: 40 }).then((r) =>
              r.entries.filter((e) => !isRawTableChange(e)).slice(0, 6),
            )
          : Promise.resolve([] as AuditEntry[]),
      ])
    : [null, [] as AuditEntry[]];
  const required = setup.steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  const setupDone = setup.armed && setup.delivered;
  const nextStep = setup.steps.find((s) => !s.done && !s.optional);

  return (
    <>
      <TopBar title="Home" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        {setupDone ? null : (
          <section
            className="max-w-2xl rounded-lg border border-border bg-surface p-6 shadow-sm"
            aria-labelledby="setup-title"
          >
            <h2 id="setup-title" className="text-h3 font-semibold">
              {setup.armed ? 'You’re armed' : 'Set up Nudgely'}
            </h2>
            <p className="mt-1 text-fg-muted">
              {setup.armed
                ? 'Your journey sends as soon as Meta approves its templates and a shopper triggers it. We’ll tell you when the first message is delivered.'
                : 'Guided setup you can finish in one sitting.'}
            </p>
            <Link
              href={`${W}/setup`}
              data-testid="guided-setup"
              className="mt-3 inline-flex min-h-10 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover"
            >
              {doneCount ? 'Continue guided setup' : 'Start guided setup'}
            </Link>
            <p className="mt-3 text-sm font-medium">
              {doneCount} of {required.length} done
            </p>
            <div
              role="progressbar"
              aria-label="Setup progress"
              aria-valuemin={0}
              aria-valuemax={required.length}
              aria-valuenow={doneCount}
              className="mt-1 h-2 overflow-hidden rounded-full bg-surface-2"
            >
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: `${(doneCount / required.length) * 100}%` }}
              />
            </div>
            <ol className="mt-4 space-y-2">
              {setup.steps.map((step) => (
                <li
                  key={step.key}
                  className="flex min-h-11 items-center gap-3 rounded-md bg-bg px-3 py-2"
                >
                  {step.done ? (
                    <CheckCircle2 aria-hidden className="size-5 shrink-0 text-success" />
                  ) : (
                    <Circle aria-hidden className="size-5 shrink-0 text-fg-subtle" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className={`block ${step.done ? 'text-fg-muted' : ''}`}>
                      {step.label}
                      {step.optional ? (
                        <span className="text-sm text-fg-subtle"> (optional)</span>
                      ) : null}
                    </span>
                    {step.done ? null : (
                      <span className="block text-sm text-fg-muted">{step.detail}</span>
                    )}
                  </span>
                  {step.done ? (
                    <span className="text-xs text-success">Done</span>
                  ) : step.key === 'delivered' ? (
                    <span className="text-xs text-fg-subtle">Waiting</span>
                  ) : (
                    <Link
                      href={`${W}${step.href}`}
                      className={`inline-flex min-h-9 items-center rounded-md px-3 text-sm font-medium ${step === nextStep ? 'bg-primary text-primary-fg hover:bg-primary-hover' : 'text-primary hover:bg-surface-2'}`}
                    >
                      {step === nextStep ? 'Start' : 'Open'}
                      <span className="sr-only">: {step.label}</span>
                    </Link>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}

        {summary ? (
          <>
            <section aria-labelledby="today-title">
              <h2 id="today-title" className="sr-only">
                Today
              </h2>
              <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {summary.tiles.map((t) => (
                  <li key={t.key}>
                    <Link
                      href={`${W}${t.href}`}
                      className="block h-full rounded-lg border border-border bg-surface p-4 hover:border-border-input"
                    >
                      <span className="block text-sm text-fg-muted">{t.label}</span>
                      <span className="mt-1 block text-2xl font-semibold tabular-nums">
                        {t.value}
                      </span>
                      <span className="mt-1 block text-xs text-fg-muted">{t.detail}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>

            <div className="grid gap-6 lg:grid-cols-2">
              <section
                aria-labelledby="attention-title"
                className="rounded-lg border border-border bg-surface p-5"
              >
                <h2 id="attention-title" className="font-semibold">
                  Needs attention
                </h2>
                {summary.attention.length === 0 ? (
                  <p className="mt-2 flex items-center gap-2 text-sm text-fg-muted">
                    <CheckCircle2 aria-hidden className="size-4 text-success" />
                    Nothing right now.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-border">
                    {summary.attention.map((a) => (
                      <AttentionRow key={a.key} item={a} base={W} />
                    ))}
                  </ul>
                )}
              </section>

              {seeActivity ? (
                <section
                  aria-labelledby="activity-title"
                  className="rounded-lg border border-border bg-surface p-5"
                >
                  <div className="flex items-center gap-2">
                    <h2 id="activity-title" className="flex-1 font-semibold">
                      Recent changes
                    </h2>
                    <Link
                      href={`${W}/settings/audit`}
                      className="text-sm font-medium text-primary hover:underline"
                    >
                      See all
                    </Link>
                  </div>
                  {activity.length === 0 ? (
                    <p className="mt-2 text-sm text-fg-muted">No changes yet.</p>
                  ) : (
                    <ul className="mt-2 divide-y divide-border">
                      {activity.map((e) => (
                        <li key={e.id} className="py-2 text-sm">
                          <span className="block">{e.summary}</span>
                          <span className="block text-xs text-fg-muted">
                            {e.actorEmail ?? (e.actorType === 'system' ? 'Nudgely' : e.actorType)} ·{' '}
                            {timeFmt.format(e.occurredAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ) : null}
            </div>
          </>
        ) : null}
      </main>
    </>
  );
}

function AttentionRow({ item, base }: { item: AttentionItem; base: string }) {
  const s = SEVERITY_ICON[item.severity];
  const Icon = s.icon;
  return (
    <li className="flex gap-3 py-3">
      <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${s.className}`} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {s.sr ? <span className="sr-only">{s.sr}</span> : null}
          {item.title}
        </p>
        {item.detail ? <p className="text-sm text-fg-muted">{item.detail}</p> : null}
      </div>
      {item.href ? (
        <Link
          href={`${base}${item.href}`}
          className="shrink-0 self-center text-sm font-medium text-primary hover:underline"
        >
          Open<span className="sr-only">: {item.title}</span>
        </Link>
      ) : null}
    </li>
  );
}
