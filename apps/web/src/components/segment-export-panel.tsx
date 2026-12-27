'use client';

import { useState, useTransition } from 'react';
import { Download } from 'lucide-react';
import {
  DEFAULT_EXPORT_COLUMNS,
  DIRECT_EXPORT_MAX_ROWS,
  EXPORT_COLUMNS,
  EXPORT_COLUMN_LABEL,
  EXPORT_DELETE_DAYS,
  EXPORT_LINK_HOURS,
  type ExportColumn,
} from '@nudgely/core/segment-export';
import type { exportSegmentAction } from '@/app/export-import-actions';

const fmt = (n: number) => n.toLocaleString('en-IN');

/** Column picker + export button on a segment page. */
export function SegmentExportPanel({
  memberCount,
  masked,
  run,
}: {
  memberCount: number;
  /** The role only gets masked phones and emails. */
  masked: boolean;
  run: (columns: string[]) => ReturnType<typeof exportSegmentAction>;
}) {
  const [cols, setCols] = useState<Set<ExportColumn>>(new Set(DEFAULT_EXPORT_COLUMNS));
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();

  const toggle = (c: ExportColumn) =>
    setCols((s) => {
      const n = new Set(s);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });

  function go() {
    setMsg(null);
    start(async () => {
      const r = await run(EXPORT_COLUMNS.filter((c) => cols.has(c)));
      if (r.error) return setMsg({ tone: 'error', text: r.error });
      if (r.file) {
        const url = URL.createObjectURL(new Blob([r.file.csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = r.file.name;
        a.click();
        URL.revokeObjectURL(url);
        setMsg({ tone: 'ok', text: `Downloaded ${fmt(r.file.rows)} contacts.` });
      } else if (r.queued) {
        setMsg({
          tone: 'ok',
          text: `Preparing a file of ${fmt(r.queued.rows)} contacts. It appears under “Exports” below in a few minutes; the download works for ${EXPORT_LINK_HOURS} hours and the file is deleted after ${EXPORT_DELETE_DAYS} days.`,
        });
      }
    });
  }

  return (
    <section
      aria-labelledby="export-title"
      className="rounded-lg border border-border bg-surface p-4"
    >
      <h2 id="export-title" className="text-sm font-medium text-fg-muted">
        Export
      </h2>
      <p className="mt-1 text-sm">
        Download the {fmt(memberCount)} members as a CSV file.
        {memberCount > DIRECT_EXPORT_MAX_ROWS ? ' Large lists are prepared in the background.' : ''}
      </p>
      {masked ? (
        <p className="mt-1 text-xs text-fg-muted">
          Your role gets mobile numbers and emails masked. Owners and admins can export them in
          full.
        </p>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="mt-2 text-sm text-primary hover:underline"
      >
        {open ? 'Hide columns' : `Choose columns (${cols.size})`}
      </button>
      {open ? (
        <fieldset className="mt-2 grid gap-1">
          <legend className="sr-only">Columns</legend>
          {EXPORT_COLUMNS.map((c) => (
            <label key={c} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={cols.has(c)} onChange={() => toggle(c)} />
              {EXPORT_COLUMN_LABEL[c]}
            </label>
          ))}
        </fieldset>
      ) : null}
      <button
        type="button"
        onClick={go}
        disabled={pending || cols.size === 0 || memberCount === 0}
        className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-50"
      >
        <Download aria-hidden className="size-4" />
        {pending ? 'Exporting…' : 'Export CSV'}
      </button>
      {msg ? (
        <p
          role={msg.tone === 'error' ? 'alert' : 'status'}
          className={`mt-2 text-sm ${msg.tone === 'error' ? 'text-danger' : 'text-fg-muted'}`}
        >
          {msg.text}
        </p>
      ) : null}
      <p className="mt-2 text-xs text-fg-subtle">
        Every export is recorded in the audit log. The file holds personal data: share it only with
        people who need it.
      </p>
    </section>
  );
}
