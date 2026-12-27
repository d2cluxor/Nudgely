'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CONSENT_METHODS, CsvError, parseCsv, type ConsentMethod } from '@nudgely/core/csv';
import {
  MAX_ATTRIBUTES,
  MOVE_IN_FIELDS,
  MOVE_IN_FIELD_LABEL,
  MOVE_IN_MAX_BYTES,
  MOVE_IN_MAX_ROWS,
  MOVE_IN_PROVIDERS,
  PROVIDER_LABEL,
  attributeKey,
  checkMoveInPlan,
  detectProvider,
  presetPlan,
  type MoveInField,
  type MoveInPlan,
  type MoveInProvider,
} from '@nudgely/core/move-in';
import type {
  confirmChatImportAction,
  discardChatUploadAction,
  importTemplatesAction,
  queueMoveInContactsAction,
  uploadChatExportAction,
} from '@/app/export-import-actions';

const fmt = (n: number) => n.toLocaleString('en-IN');
const input = 'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3';
const button =
  'inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-50';
const METHOD_LABEL: Record<ConsentMethod, string> = {
  website_form: 'Sign-up form on our website',
  checkout_checkbox: 'Checkbox at checkout',
  in_store: 'In store (paper or tablet form)',
  event: 'At an event or exhibition',
  whatsapp_chat: 'They messaged us and asked to join',
  other: 'Other (describe it below)',
};

// ---------------------------------------------------------------------------
// Contacts from another provider
// ---------------------------------------------------------------------------
export function MoveInContactsForm({
  canDeclareConsent,
  queue,
}: {
  canDeclareConsent: boolean;
  queue: (
    p: Parameters<typeof queueMoveInContactsAction>[1],
  ) => ReturnType<typeof queueMoveInContactsAction>;
}) {
  const router = useRouter();
  const [file, setFile] = useState<{
    name: string;
    text: string;
    headers: string[];
    sample: string[][];
    rows: number;
  } | null>(null);
  const [provider, setProvider] = useState<MoveInProvider>('other');
  const [plan, setPlan] = useState<MoveInPlan>({ mapping: {}, attributes: [] });
  const [confirmed, setConfirmed] = useState(false);
  const [consent, setConsent] = useState({
    method: '' as ConsentMethod | '',
    noticeText: '',
    collectedOn: '',
    proofNote: '',
    attested: false,
  });
  const [tag, setTag] = useState('');
  const [listName, setListName] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const today = new Date().toISOString().slice(0, 10);

  async function onFile(f: File | undefined) {
    setMsg(null);
    setFile(null);
    if (!f) return;
    if (f.size > MOVE_IN_MAX_BYTES)
      return setMsg({
        tone: 'error',
        text: 'The file is larger than 16 MB. Split it into smaller files.',
      });
    const text = await f.text();
    try {
      const parsed = parseCsv(text, { maxRows: MOVE_IN_MAX_ROWS });
      const p = detectProvider(parsed.headers);
      setFile({
        name: f.name,
        text,
        headers: parsed.headers,
        sample: parsed.rows.slice(0, 3),
        rows: parsed.rows.length,
      });
      setProvider(p);
      setPlan(presetPlan(p, parsed.headers));
      setListName(f.name.replace(/\.[^.]+$/, '').slice(0, 100));
    } catch (err) {
      setMsg({
        tone: 'error',
        text:
          err instanceof CsvError
            ? err.message
            : 'Could not read the file. Save it as CSV and try again.',
      });
    }
  }

  function setField(field: MoveInField, value: string) {
    setPlan((p) => {
      const mapping = { ...p.mapping };
      if (value === '') delete mapping[field];
      else mapping[field] = Number(value);
      const used = new Set(Object.values(mapping));
      return { mapping, attributes: p.attributes.filter((a) => !used.has(a.column)) };
    });
  }

  function toggleAttr(column: number) {
    if (!file) return;
    setPlan((p) => {
      if (p.attributes.some((a) => a.column === column))
        return { ...p, attributes: p.attributes.filter((a) => a.column !== column) };
      const key = attributeKey(file.headers[column] ?? '');
      if (!key || p.attributes.length >= MAX_ATTRIBUTES) return p;
      return { ...p, attributes: [...p.attributes, { column, key }] };
    });
  }

  const problem = file ? checkMoveInPlan(plan, file.headers.length) : null;
  const usedCols = new Set(Object.values(plan.mapping));

  function submit() {
    if (!file) return;
    setMsg(null);
    start(async () => {
      const r = await queue({
        fileName: file.name,
        csvText: file.text,
        provider,
        plan,
        consent: confirmed && consent.method ? { ...consent, method: consent.method } : null,
        tag: tag || undefined,
        listName: listName || undefined,
      });
      if (r.error) return setMsg({ tone: 'error', text: r.error });
      setMsg({
        tone: 'ok',
        text: `Importing ${fmt(r.rows ?? 0)} rows in the background. Progress shows below.`,
      });
      setFile(null);
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <label className="block text-sm font-medium">
        Contacts file from your old provider (CSV)
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => onFile(e.target.files?.[0])}
          className={input + ' py-2'}
        />
      </label>
      {file ? (
        <>
          <p className="text-sm text-fg-muted">
            {file.name}: {fmt(file.rows)} rows, {file.headers.length} columns.
          </p>
          <label className="block text-sm font-medium">
            Moving from
            <select
              value={provider}
              onChange={(e) => {
                const p = e.target.value as MoveInProvider;
                setProvider(p);
                setPlan(presetPlan(p, file.headers));
              }}
              className={input}
            >
              {MOVE_IN_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {PROVIDER_LABEL[p]}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-medium">Which column is which</legend>
            <p className="text-xs text-fg-muted">
              We guessed from the column names. Change anything that is wrong.
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {MOVE_IN_FIELDS.map((f) => (
                <label key={f} className="block text-sm">
                  {MOVE_IN_FIELD_LABEL[f]}
                  <select
                    value={plan.mapping[f] ?? ''}
                    onChange={(e) => setField(f, e.target.value)}
                    className={input}
                  >
                    <option value="">Not in this file</option>
                    {file.headers.map((h, i) => (
                      <option key={i} value={i}>
                        {h || `Column ${i + 1}`}
                        {file.sample[0]?.[i] ? ` (e.g. ${file.sample[0][i]!.slice(0, 24)})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            {file.headers.some((_, i) => !usedCols.has(i)) ? (
              <div className="mt-3">
                <p className="text-sm font-medium">Keep these columns as contact details</p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                  {file.headers.map((h, i) =>
                    usedCols.has(i) ? null : (
                      <label key={i} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={plan.attributes.some((a) => a.column === i)}
                          onChange={() => toggleAttr(i)}
                        />
                        {h || `Column ${i + 1}`}
                      </label>
                    ),
                  )}
                </div>
              </div>
            ) : null}
          </fieldset>

          <fieldset className="rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-medium">Marketing consent</legend>
            <p className="text-sm">
              Without this box ticked, contacts arrive <strong>without</strong> marketing consent:
              you can still send them order updates, but not offers. An opted-in column alone is not
              proof.
              {plan.mapping.opted_in !== undefined
                ? ' Rows whose opted-in column says no are saved as opted out either way.'
                : ''}
            </p>
            {canDeclareConsent ? (
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="mt-1"
                />
                <span>
                  We asked these customers and they agreed to get marketing messages from us on
                  WhatsApp. We can show how and when they agreed.
                  {plan.mapping.opted_in !== undefined
                    ? ' Only rows marked as opted in will get consent.'
                    : ''}
                </span>
              </label>
            ) : (
              <p className="mt-2 text-xs text-fg-muted">
                Only owners and admins can record consent.
              </p>
            )}
            {confirmed ? (
              <div className="mt-2 grid gap-2">
                <label className="block text-sm">
                  How they agreed
                  <select
                    value={consent.method}
                    onChange={(e) =>
                      setConsent({ ...consent, method: e.target.value as ConsentMethod })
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
                </label>
                <label className="block text-sm">
                  What they were told
                  <textarea
                    value={consent.noticeText}
                    onChange={(e) => setConsent({ ...consent, noticeText: e.target.value })}
                    rows={2}
                    className={input + ' py-2'}
                  />
                </label>
                <label className="block text-sm">
                  When (the latest date, if spread out)
                  <input
                    type="date"
                    max={today}
                    value={consent.collectedOn}
                    onChange={(e) => setConsent({ ...consent, collectedOn: e.target.value })}
                    className={input}
                  />
                </label>
                <label className="block text-sm">
                  Where the proof is kept
                  <input
                    value={consent.proofNote}
                    onChange={(e) => setConsent({ ...consent, proofNote: e.target.value })}
                    placeholder="e.g. opt-in widget logs exported from WATI, saved in our Google Drive"
                    className={input}
                  />
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={consent.attested}
                    onChange={(e) => setConsent({ ...consent, attested: e.target.checked })}
                    className="mt-1"
                  />
                  I confirm this is true. I understand messaging people who did not agree can get
                  our number blocked.
                </label>
              </div>
            ) : null}
          </fieldset>

          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-sm">
              Tag every contact (optional)
              <input
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                placeholder={`moved-from-${provider}`}
                className={input}
              />
            </label>
            <label className="block text-sm">
              Also save as a list (optional)
              <input
                value={listName}
                onChange={(e) => setListName(e.target.value)}
                className={input}
              />
            </label>
          </div>
          {problem ? <p className="text-sm text-danger">{problem}</p> : null}
          <button type="button" onClick={submit} disabled={pending || !!problem} className={button}>
            {pending ? 'Uploading…' : `Import ${fmt(file.rows)} contacts`}
          </button>
        </>
      ) : null}
      {msg ? (
        <p
          role={msg.tone === 'error' ? 'alert' : 'status'}
          className={`text-sm ${msg.tone === 'error' ? 'text-danger' : 'text-fg-muted'}`}
        >
          {msg.text}
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// WhatsApp chat exports
// ---------------------------------------------------------------------------
type Chat = NonNullable<Awaited<ReturnType<typeof uploadChatExportAction>>['chats']>[number];
const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

function ChatCard({
  chat,
  confirm,
  discard,
  onDone,
}: {
  chat: Chat;
  confirm: (
    jobId: string,
    input: { businessAuthor: string; customerPhone: string; customerName?: string },
  ) => ReturnType<typeof confirmChatImportAction>;
  discard: (jobId: string) => ReturnType<typeof discardChatUploadAction>;
  onDone: (jobId: string) => void;
}) {
  const [business, setBusiness] = useState(chat.business ?? '');
  const [phone, setPhone] = useState(chat.suggestedPhone ?? '');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const customer = chat.authors.find((a) => a !== business) ?? chat.title ?? '';
  return (
    <li className="rounded-md border border-border p-3">
      <p className="font-medium">{chat.title ?? chat.fileName}</p>
      <p className="text-xs text-fg-muted">
        {fmt(chat.messages)} messages
        {chat.firstAt && chat.lastAt
          ? `, ${dateFmt.format(new Date(chat.firstAt))} to ${dateFmt.format(new Date(chat.lastAt))}`
          : ''}
        {chat.mediaInFile ? ` · ${fmt(chat.mediaInFile)} files included` : ''}
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="block text-sm">
          Which name is your business?
          <select value={business} onChange={(e) => setBusiness(e.target.value)} className={input}>
            <option value="">
              {chat.authors.length === 1 ? 'Neither (only the customer wrote)' : 'Choose…'}
            </option>
            {chat.authors.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          Customer’s mobile (with country code)
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+91 98765 43210"
            className={input}
          />
        </label>
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex gap-3">
        <button
          type="button"
          disabled={pending || (!business && chat.authors.length !== 1) || !phone}
          className={button}
          onClick={() =>
            start(async () => {
              const r = await confirm(chat.jobId, {
                businessAuthor: business,
                customerPhone: phone,
                customerName: customer,
              });
              if (r.error) return setError(r.error);
              onDone(chat.jobId);
            })
          }
        >
          Import this chat
        </button>
        <button
          type="button"
          className="text-sm text-fg-muted hover:underline"
          onClick={() =>
            start(async () => {
              await discard(chat.jobId);
              onDone(chat.jobId);
            })
          }
        >
          Remove
        </button>
      </div>
    </li>
  );
}

export function ChatImportForm({
  upload,
  confirm,
  discard,
}: {
  upload: (form: FormData) => ReturnType<typeof uploadChatExportAction>;
  confirm: (
    jobId: string,
    input: { businessAuthor: string; customerPhone: string; customerName?: string },
  ) => ReturnType<typeof confirmChatImportAction>;
  discard: (jobId: string) => ReturnType<typeof discardChatUploadAction>;
}) {
  const router = useRouter();
  const [chats, setChats] = useState<Chat[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-3">
      <form
        action={(form) =>
          start(async () => {
            setErrors([]);
            const r = await upload(form);
            if (r.error) return setErrors([r.error]);
            setChats((c) => [...c, ...(r.chats ?? [])]);
            setErrors((r.failed ?? []).map((f) => `${f.file}: ${f.error}`));
          })
        }
        className="space-y-2"
      >
        <label className="block text-sm font-medium">
          Exported chats (.txt, or .zip with media), up to 20 at a time
          <input
            name="files"
            type="file"
            multiple
            accept=".txt,.zip,text/plain,application/zip"
            className={input + ' py-2'}
          />
        </label>
        <button type="submit" disabled={pending} className={button}>
          {pending ? 'Reading…' : 'Upload chats'}
        </button>
      </form>
      {errors.map((e) => (
        <p key={e} role="alert" className="text-sm text-danger">
          {e}
        </p>
      ))}
      {chats.length ? (
        <ul className="space-y-2">
          {chats.map((c) => (
            <ChatCard
              key={c.jobId}
              chat={c}
              confirm={confirm}
              discard={discard}
              onDone={(id) => {
                setChats((cs) => cs.filter((x) => x.jobId !== id));
                router.refresh();
              }}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Approved templates
// ---------------------------------------------------------------------------
export function ImportTemplatesButton({
  run,
}: {
  run: () => ReturnType<typeof importTemplatesAction>;
}) {
  const [res, setRes] = useState<Awaited<ReturnType<typeof importTemplatesAction>> | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={pending}
        className={button}
        onClick={() => start(async () => setRes(await run()))}
      >
        {pending ? 'Importing…' : 'Import approved templates'}
      </button>
      {res?.error ? (
        <p role="alert" className="text-sm text-danger">
          {res.error}
        </p>
      ) : null}
      {res?.note ? (
        <p role="status" className="text-sm text-fg-muted">
          {res.note}
        </p>
      ) : null}
      {res?.skipped?.length ? (
        <details className="text-sm">
          <summary>{res.skipped.length} not imported</summary>
          <ul className="mt-1 list-disc pl-5">
            {res.skipped.map((s) => (
              <li key={s.name}>
                {s.name}: {s.reason}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
