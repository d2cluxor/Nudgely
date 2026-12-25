import clsx from 'clsx';
import { SETUP_STEP_SHORT, SETUP_STEPS } from '@nudgely/core';
import type { BrandSetup } from '@nudgely/db';

export function PageHead({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-4 py-5 lg:px-8">
      <div>
        <h1 className="text-h2 font-semibold">{title}</h1>
        {subtitle ? <p className="mt-1 text-fg-muted">{subtitle}</p> : null}
      </div>
      {children}
    </header>
  );
}

export function Stat({
  label,
  value,
  note,
  tone,
}: {
  label: string;
  value: string | number;
  note?: string;
  tone?: 'good' | 'warn' | 'bad';
}) {
  return (
    <div className="rounded-xl border border-border bg-surface p-4 shadow-xs">
      <p className="text-sm text-fg-muted">{label}</p>
      <p
        className={clsx(
          'mt-1 text-h2 font-semibold tabular-nums',
          tone === 'good' && 'text-success',
          tone === 'warn' && 'text-warning',
          tone === 'bad' && 'text-danger',
        )}
      >
        {typeof value === 'number' ? value.toLocaleString('en-IN') : value}
      </p>
      {note ? <p className="mt-0.5 text-xs text-fg-subtle">{note}</p> : null}
    </div>
  );
}

const STATUS: Record<string, string> = {
  trialing: 'bg-info-bg text-info',
  active: 'bg-success-bg text-success',
  past_due: 'bg-warning-bg text-warning',
  suspended: 'bg-danger-bg text-danger',
  closed: 'bg-surface-2 text-fg-muted',
};
const STATUS_LABEL: Record<string, string> = {
  trialing: 'Trial',
  active: 'Paying',
  past_due: 'Payment overdue',
  suspended: 'Suspended',
  closed: 'Closed',
};

export function BrandStatus({ status }: { status: string }) {
  return (
    <span
      className={clsx(
        'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
        STATUS[status] ?? 'bg-surface-2',
      )}
    >
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function Card({
  title,
  children,
  className,
}: {
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={clsx('rounded-xl border border-border bg-surface p-5 shadow-xs', className)}
    >
      {title ? <h2 className="mb-3 text-h4 font-semibold">{title}</h2> : null}
      {children}
    </section>
  );
}

export const fmtDate = (d: string | null) =>
  d
    ? new Date(d).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Kolkata',
      })
    : '—';
export const fmtTime = (d: string | null) =>
  d
    ? new Date(d).toLocaleString('en-IN', {
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      })
    : '—';
export const inr = (n: number | null | undefined) =>
  n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

/** Six dots, one per guided-setup step, plus "3/6 · Next: First journey". */
export function SetupMeter({ setup, compact = false }: { setup: BrandSetup; compact?: boolean }) {
  const label = setup.complete
    ? 'Setup done'
    : `${setup.done}/6 · Next: ${SETUP_STEP_SHORT[setup.next]}`;
  return (
    <div className="min-w-0" data-testid="setup-meter">
      <div className="flex items-center gap-1" aria-hidden="true">
        {SETUP_STEPS.map((k) => (
          <span
            key={k}
            title={SETUP_STEP_SHORT[k]}
            className={clsx(
              'h-2 w-4 rounded-full',
              setup.states[k] === 'done' ? 'bg-success' : 'bg-border',
            )}
          />
        ))}
      </div>
      <span
        className={clsx('mt-1 block text-xs', setup.complete ? 'text-success' : 'text-fg-muted')}
      >
        <span className="sr-only">Setup: </span>
        {label}
      </span>
      {!compact && setup.waiting_meta ? (
        <span className="block text-xs text-info">Waiting for Meta</span>
      ) : null}
    </div>
  );
}
