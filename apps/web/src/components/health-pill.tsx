'use client';

import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import Link from 'next/link';
import { useId } from 'react';
import type { HealthIssue } from '@nudgely/db';
import { useTopBarPanel } from '@/lib/use-top-bar-panel';

/**
 * Top-bar health pill (doc 09 §4.1): green when nothing is stopping messages, amber or red with
 * a count otherwise. Clicking opens each issue with a "Fix" link, or who can fix it.
 */
export function HealthPill() {
  const panelId = useId();
  const { slug, open, setOpen, data, failed, load, wrap, button } = useTopBarPanel<{
    issues: HealthIssue[];
  }>('health');
  if (!slug) return null;

  const issues = data?.issues ?? [];
  const danger = issues.some((i) => i.severity === 'danger');
  const label = !data
    ? failed
      ? 'Status unavailable'
      : 'Checking…'
    : issues.length === 0
      ? 'All systems normal'
      : `${issues.length} ${issues.length === 1 ? 'issue' : 'issues'}`;
  const style = !data
    ? 'bg-surface-2 text-fg-muted'
    : issues.length === 0
      ? 'bg-success-bg text-success'
      : danger
        ? 'bg-danger-bg text-danger'
        : 'bg-warning-bg text-warning';
  const Icon = !data || issues.length === 0 ? CheckCircle2 : danger ? XCircle : AlertTriangle;

  return (
    <div ref={wrap} className="sm:relative">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Status: ${label}`}
        onClick={() => {
          setOpen((o) => !o);
          if (!open) void load();
        }}
        className={`inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium ${style}`}
      >
        <Icon aria-hidden className="size-4" />
        <span className={issues.length ? '' : 'hidden sm:inline'}>{label}</span>
      </button>
      {open ? (
        <div
          id={panelId}
          role="region"
          aria-label="Status"
          className="absolute inset-x-4 top-full z-20 mt-1 sm:inset-x-auto sm:top-auto sm:right-0 sm:mt-2 sm:w-96 rounded-lg border border-border bg-bg shadow-lg"
        >
          <h2 className="border-b border-border px-4 py-2 font-semibold">
            {issues.length ? 'What needs attention' : 'Status'}
          </h2>
          {issues.length === 0 ? (
            <p className="p-4 text-sm text-fg-muted">
              {failed && !data
                ? 'Couldn’t check right now. Try again in a moment.'
                : 'Nothing is stopping messages from going out.'}
            </p>
          ) : (
            <ul className="max-h-[60vh] divide-y divide-border overflow-y-auto">
              {issues.map((i) => (
                <li key={i.key} className="flex gap-3 px-4 py-3">
                  {i.severity === 'danger' ? (
                    <XCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-danger" />
                  ) : (
                    <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold">
                      <span className="sr-only">
                        {i.severity === 'danger' ? 'Problem: ' : 'Warning: '}
                      </span>
                      {i.title}
                    </p>
                    <p className="mt-0.5 text-sm text-fg-muted">{i.detail}</p>
                    {i.href && i.canFix ? (
                      <Link
                        href={i.href}
                        onClick={() => setOpen(false)}
                        className="mt-1 inline-block text-sm font-medium text-primary hover:underline"
                      >
                        Fix
                      </Link>
                    ) : i.href ? (
                      <p className="mt-1 text-xs text-fg-subtle">An owner or admin can fix this.</p>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
