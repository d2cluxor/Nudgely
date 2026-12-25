'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { CircleCheck, FileUp, TriangleAlert } from 'lucide-react';
import {
  CONSENT_METHODS,
  CsvError,
  IMPORT_FIELDS,
  IMPORT_MAX_ROWS,
  PROBLEM_TEXT,
  guessMapping,
  parseCsv,
  type ConsentMethod,
  type ImportField,
  type ImportMapping,
} from '@nudgely/core/csv';
import type { ImportPayload, previewImportAction, runImportAction } from '@/app/import-actions';

type Preview = NonNullable<Awaited<ReturnType<typeof previewImportAction>>['preview']>;
type Result = NonNullable<Awaited<ReturnType<typeof runImportAction>>['result']>;

const FIELD_LABEL: Record<ImportField, string> = {
  phone: 'Mobile',
  email: 'Email',
  first_name: 'First name',
  last_name: 'Last name',
  full_name: 'Full name',
  tags: 'Tags',
  shopify_customer_id: 'Shopify customer ID',
  birthday: 'Birthday',
};
const METHOD_LABEL: Record<ConsentMethod, string> = {
  website_form: 'Sign-up form on our website',
  checkout_checkbox: 'Checkbox at checkout',
  in_store: 'In store (paper or tablet form)',
  event: 'At an event or exhibition',
  whatsapp_chat: 'They messaged us and asked to join',
  other: 'Other (describe it in the wording below)',
};
const CHANNELS = [
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'email', label: 'Email' },
] as const;
const MAX_BYTES = 10 * 1024 * 1024;
const fmt = (n: number) => n.toLocaleString('en-IN');
const input = 'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3';

interface Decl {
  on: boolean;
  method: ConsentMethod | '';
  noticeText: string;
  collectedOn: string;
  attested: boolean;
}
const emptyDecl: Decl = { on: false, method: '', noticeText: '', collectedOn: '', attested: false };

export function ImportWizard({
  slug,
  canDeclareConsent,
  notices = {},
  preview: previewAction,
  run: runAction,
  campaign = null,
}: {
  slug: string;
  /** Opened from a draft campaign ("Upload a list"): the file becomes its audience. */
  campaign?: { id: string; name: string } | null;
  canDeclareConsent: boolean;
  /** Published marketing notices by channel, to prefill "What were they told?". */
  notices?: Partial<Record<'whatsapp' | 'email', { version: number; text: string }>>;
  preview: (p: ImportPayload) => ReturnType<typeof previewImportAction>;
  run: (p: ImportPayload) => ReturnType<typeof runImportAction>;
}) {
  const [file, setFile] = useState<{
    name: string;
    text: string;
    headers: string[];
    sample: string[][];
    rows: number;
  } | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [tag, setTag] = useState('');
  const [listName, setListName] = useState('');
  const [linked, setLinked] = useState<{ id: string; name: string; error?: string } | null>(null);
  const [decls, setDecls] = useState<Record<'whatsapp' | 'email', Decl>>({
    whatsapp: { ...emptyDecl, noticeText: notices.whatsapp?.text ?? '' },
    email: { ...emptyDecl, noticeText: notices.email?.text ?? '' },
  });
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  const today = new Date().toISOString().slice(0, 10);

  // Any change after a preview makes it stale.
  const touch = () => {
    setPreview(null);
    setError(null);
  };

  async function onFile(f: File | undefined) {
    touch();
    setResult(null);
    setFile(null);
    if (!f) return;
    if (f.size > MAX_BYTES)
      return setError('The file is larger than 10 MB. Split it into smaller files.');
    const text = await f.text();
    try {
      const parsed = parseCsv(text, { maxRows: IMPORT_MAX_ROWS });
      setFile({
        name: f.name,
        text,
        headers: parsed.headers,
        sample: parsed.rows.slice(0, 3),
        rows: parsed.rows.length,
      });
      if (campaign) setListName(f.name.replace(/\.[^.]+$/, '').slice(0, 100));
      setMapping(guessMapping(parsed.headers));
    } catch (err) {
      setError(
        err instanceof CsvError
          ? err.message
          : 'Could not read that file. Save it as CSV (UTF-8) and try again.',
      );
    }
  }

  function payload(): ImportPayload {
    return {
      fileName: file!.name,
      csvText: file!.text,
      mapping,
      tag,
      listName: listName.trim() || undefined,
      campaignId: campaign?.id,
      declarations: CHANNELS.filter((c) => decls[c.id].on).map((c) => ({
        channel: c.id,
        method: decls[c.id].method as ConsentMethod,
        noticeText: decls[c.id].noticeText,
        collectedOn: decls[c.id].collectedOn,
        attested: decls[c.id].attested,
      })),
    };
  }

  const setDecl = (ch: 'whatsapp' | 'email', patch: Partial<Decl>) => {
    touch();
    setDecls((d) => ({ ...d, [ch]: { ...d[ch], ...patch } }));
  };

  if (result) {
    return (
      <section
        aria-labelledby="done-title"
        className="rounded-lg border border-border bg-surface p-6"
      >
        <h2 id="done-title" className="flex items-center gap-2 text-h3 font-semibold">
          <CircleCheck aria-hidden className="size-5 text-success" /> Import finished
        </h2>
        <ul className="mt-3 space-y-1 text-sm">
          <li>
            {fmt(result.created)} new contacts, {fmt(result.updated)} updated, {fmt(result.skipped)}{' '}
            rows skipped.
          </li>
          {result.consentGranted ? (
            <li>Marketing consent recorded for {fmt(result.consentGranted)} contacts.</li>
          ) : null}
          {result.consentKeptWithdrawn ? (
            <li>{fmt(result.consentKeptWithdrawn)} had opted out before and stay opted out.</li>
          ) : null}
          {result.segmentId ? (
            <li data-testid="import-list-saved">
              Saved as the list “{listName.trim()}”
              {linked && !linked.error ? <>, now the audience of “{linked.name}”</> : null}.
            </li>
          ) : null}
          {linked?.error ? <li className="text-danger">{linked.error}</li> : null}
        </ul>
        <div className="mt-4 flex flex-wrap gap-3">
          {campaign ? (
            <Link
              href={`/w/${slug}/campaigns/${campaign.id}`}
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
            >
              Back to the campaign
            </Link>
          ) : null}
          <Link
            href={`/w/${slug}/audience`}
            className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
          >
            View audience
          </Link>
          {Object.keys(result.issueCounts).length ? (
            <a
              href={`/w/${slug}/audience/import/${result.importId}/report`}
              className="inline-flex min-h-11 items-center rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
            >
              Download row report
            </a>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setResult(null);
              setFile(null);
              setDecls({ whatsapp: emptyDecl, email: emptyDecl });
              setTag('');
              setListName('');
              setLinked(null);
            }}
            className="min-h-11 rounded-md px-4 font-medium text-primary hover:bg-surface-2"
          >
            Import another file
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      <section
        aria-labelledby="file-title"
        className="rounded-lg border border-border bg-surface p-6"
      >
        <h2 id="file-title" className="text-h3 font-semibold">
          1. Choose a file
        </h2>
        <p className="mt-1 text-sm text-fg-muted">
          CSV with a header row, up to {fmt(IMPORT_MAX_ROWS)} rows. A Shopify customer export works
          as is.
        </p>
        <label className="mt-4 flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-dashed border-border-input p-4 hover:bg-surface-2">
          <FileUp aria-hidden className="size-5 text-primary" />
          <span className="text-sm font-medium">
            {file ? `${file.name} · ${fmt(file.rows)} rows` : 'Choose CSV file'}
          </span>
          <input
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            onChange={(e) => onFile(e.currentTarget.files?.[0])}
            aria-label="CSV file"
          />
        </label>
      </section>

      {file ? (
        <>
          <section
            aria-labelledby="map-title"
            className="rounded-lg border border-border bg-surface p-6"
          >
            <h2 id="map-title" className="text-h3 font-semibold">
              2. Match the columns
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              We guessed from the column names. Mobile or email is needed for each row.
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {IMPORT_FIELDS.map((f) => {
                const idx = mapping[f];
                const sample =
                  idx === undefined
                    ? ''
                    : file.sample
                        .map((r) => r[idx])
                        .filter(Boolean)
                        .slice(0, 2)
                        .join(', ');
                return (
                  <div key={f}>
                    <label htmlFor={`map-${f}`} className="block text-sm font-medium">
                      {FIELD_LABEL[f]}
                    </label>
                    <select
                      id={`map-${f}`}
                      value={idx ?? ''}
                      onChange={(e) => {
                        touch();
                        const v = e.currentTarget.value;
                        setMapping((m) => {
                          const next = { ...m };
                          if (v === '') delete next[f];
                          else next[f] = Number(v);
                          return next;
                        });
                      }}
                      className={input}
                    >
                      <option value="">Don’t import</option>
                      {file.headers.map((h, i) => (
                        <option key={i} value={i}>
                          {h || `Column ${i + 1}`}
                        </option>
                      ))}
                    </select>
                    {sample ? (
                      <p className="mt-1 truncate text-xs text-fg-subtle">e.g. {sample}</p>
                    ) : null}
                  </div>
                );
              })}
              <div>
                <label htmlFor="import-tag" className="block text-sm font-medium">
                  Tag everyone in this file (optional)
                </label>
                <input
                  id="import-tag"
                  value={tag}
                  maxLength={50}
                  onChange={(e) => {
                    touch();
                    setTag(e.currentTarget.value);
                  }}
                  placeholder="e.g. diwali-fair-2026"
                  className={input}
                />
              </div>
              <div>
                <label htmlFor="import-list" className="block text-sm font-medium">
                  {campaign
                    ? `List name (becomes the audience of “${campaign.name}”)`
                    : 'Save as a list (optional)'}
                </label>
                <input
                  id="import-list"
                  value={listName}
                  maxLength={100}
                  required={!!campaign}
                  onChange={(e) => {
                    touch();
                    setListName(e.currentTarget.value);
                  }}
                  placeholder="e.g. Diwali fair visitors"
                  className={input}
                />
                <p className="mt-1 text-xs text-fg-muted">
                  A list keeps exactly the people in this file, so you can send them a campaign.
                </p>
              </div>
            </div>
          </section>

          <section
            aria-labelledby="consent-title"
            className="rounded-lg border border-border bg-surface p-6"
          >
            <h2 id="consent-title" className="text-h3 font-semibold">
              3. Marketing consent
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              Only declare consent you can prove. Without it, contacts are imported but will not get
              marketing messages. Order updates are not affected. Anyone who opted out before stays
              opted out.
            </p>
            {!canDeclareConsent ? (
              <p className="mt-3 text-sm text-fg-muted">
                Your role cannot record consent, so these contacts will be imported without it.
              </p>
            ) : (
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {CHANNELS.map((c) => {
                  const d = decls[c.id];
                  return (
                    <fieldset key={c.id} className="rounded-md border border-border p-4">
                      <legend className="px-1 font-semibold">{c.label}</legend>
                      <label className="flex min-h-11 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={d.on}
                          onChange={(e) => setDecl(c.id, { on: e.currentTarget.checked })}
                          className="size-4"
                        />
                        These contacts agreed to marketing on {c.label}
                      </label>
                      {d.on ? (
                        <div className="mt-2 space-y-3">
                          <div>
                            <label htmlFor={`method-${c.id}`} className="block text-sm font-medium">
                              How did they agree?
                            </label>
                            <select
                              id={`method-${c.id}`}
                              value={d.method}
                              onChange={(e) =>
                                setDecl(c.id, { method: e.currentTarget.value as ConsentMethod })
                              }
                              className={input}
                            >
                              <option value="">Choose…</option>
                              {CONSENT_METHODS.map((m) => (
                                <option key={m} value={m}>
                                  {METHOD_LABEL[m]}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label htmlFor={`notice-${c.id}`} className="block text-sm font-medium">
                              What were they told?
                            </label>
                            <textarea
                              id={`notice-${c.id}`}
                              rows={3}
                              maxLength={1000}
                              value={d.noticeText}
                              onChange={(e) => setDecl(c.id, { noticeText: e.currentTarget.value })}
                              placeholder="e.g. Get offers and new launches on WhatsApp. Reply STOP any time."
                              className={input + ' py-2'}
                            />
                            {notices[c.id] ? (
                              <p className="mt-1 text-sm text-fg-muted">
                                {d.noticeText.trim() === notices[c.id]!.text.trim()
                                  ? `Your published notice, version ${notices[c.id]!.version}. The consent records will quote that version.`
                                  : `Changed from your published notice (version ${notices[c.id]!.version}), so the records keep this text instead of a version.`}
                              </p>
                            ) : null}
                          </div>
                          <div>
                            <label htmlFor={`date-${c.id}`} className="block text-sm font-medium">
                              When was this collected?
                            </label>
                            <input
                              id={`date-${c.id}`}
                              type="date"
                              max={today}
                              value={d.collectedOn}
                              onChange={(e) =>
                                setDecl(c.id, { collectedOn: e.currentTarget.value })
                              }
                              className={input}
                            />
                          </div>
                          <label className="flex gap-2 text-sm">
                            <input
                              type="checkbox"
                              checked={d.attested}
                              onChange={(e) => setDecl(c.id, { attested: e.currentTarget.checked })}
                              className="mt-0.5 size-4 shrink-0"
                            />
                            I confirm these people gave marketing consent for {c.label} and we can
                            show proof if asked.
                          </label>
                        </div>
                      ) : null}
                    </fieldset>
                  );
                })}
              </div>
            )}
          </section>

          {error ? (
            <p role="alert" className="flex gap-2 rounded-md bg-danger-bg p-3 text-sm text-danger">
              <TriangleAlert aria-hidden className="size-4 shrink-0" /> {error}
            </p>
          ) : null}

          {!preview ? (
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await previewAction(payload());
                  if (r.error) setError(r.error);
                  else setPreview(r.preview ?? null);
                })
              }
              className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Checking…' : 'Check file'}
            </button>
          ) : (
            <section
              aria-labelledby="preview-title"
              className="rounded-lg border border-border bg-surface p-6"
            >
              <h2 id="preview-title" className="text-h3 font-semibold">
                4. Check and import
              </h2>
              <p className="mt-1 text-sm">
                {fmt(preview.totalRows)} rows: <strong>{fmt(preview.willCreate)} new</strong>,{' '}
                {fmt(preview.willUpdate)} already in your audience (only empty details are filled
                in), {fmt(preview.willSkip)} will be skipped.
              </p>
              {Object.keys(preview.issueCounts).length ? (
                <ul className="mt-3 space-y-1 text-sm text-warning">
                  {Object.entries(preview.issueCounts).map(([k, n]) => (
                    <li key={k} className="flex gap-2">
                      <TriangleAlert aria-hidden className="size-4 shrink-0" /> {fmt(n)} ×{' '}
                      {PROBLEM_TEXT[k as keyof typeof PROBLEM_TEXT]}
                      <span className="text-fg-muted">
                        (row{' '}
                        {preview.issues
                          .filter((i) => i.problem === k)
                          .slice(0, 5)
                          .map((i) => i.row)
                          .join(', ')}
                        {n > 5 ? '…' : ''})
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <table className="mt-4 w-full text-left text-sm">
                <caption className="mb-1 text-left text-xs text-fg-muted">
                  First rows as they will be saved
                </caption>
                <thead className="text-fg-muted">
                  <tr>
                    <th scope="col" className="py-1 font-medium">
                      Row
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      Name
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      Mobile
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      Email
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {preview.sample.map((s) => (
                    <tr key={s.row}>
                      <td className="py-1">{s.row}</td>
                      <td className="py-1">{s.name ?? '—'}</td>
                      <td className="py-1 font-mono text-xs">{s.phone ?? '—'}</td>
                      <td className="py-1">{s.email ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-4 text-sm text-fg-muted">
                {payload().declarations.length
                  ? `Marketing consent will be recorded for ${payload()
                      .declarations.map((d) => (d.channel === 'whatsapp' ? 'WhatsApp' : 'Email'))
                      .join(' and ')}, with your declaration as evidence.`
                  : 'No marketing consent will be recorded.'}{' '}
                Welcome journeys are not started for imported contacts.
              </p>
              <div className="mt-4 flex gap-3">
                <button
                  type="button"
                  disabled={pending || preview.willCreate + preview.willUpdate === 0}
                  onClick={() =>
                    start(async () => {
                      const r = await runAction(payload());
                      if (r.error) setError(r.error);
                      else {
                        setLinked(r.campaign ?? null);
                        setResult(r.result ?? null);
                      }
                    })
                  }
                  className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
                >
                  {pending
                    ? 'Importing… this can take a minute'
                    : `Import ${fmt(preview.willCreate + preview.willUpdate)} contacts`}
                </button>
                <button
                  type="button"
                  onClick={touch}
                  disabled={pending}
                  className="min-h-11 rounded-md px-4 font-medium hover:bg-surface-2"
                >
                  Change something
                </button>
              </div>
            </section>
          )}
        </>
      ) : error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
