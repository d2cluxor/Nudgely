'use client';

import { useMemo, useState, useTransition } from 'react';
import { ArrowDown, ArrowUp, ClipboardList, Plus, Trash2 } from 'lucide-react';
import {
  FLOW_CATEGORIES,
  FLOW_CATEGORY_LABELS,
  FORM_FIELD_KINDS,
  FORM_FIELD_LABELS,
  FORM_LIMITS,
  FORM_SAVE_LABELS,
  fieldKey,
  isLiveForm,
  labelLimit,
  validateForm,
  type FlowCategory,
  type FormDefinition,
  type FormField,
  type FormFieldKind,
  type FormSaveTarget,
} from '@nudgely/core';
import type { FormPayload, SaveFormResult } from '@/app/form-actions';

const input =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 disabled:opacity-70';
const small = 'mt-1 block min-h-9 w-full rounded-md border border-border-input bg-bg px-2 text-sm';
const WITH_OPTIONS = new Set<FormFieldKind>(['dropdown', 'choice', 'checkboxes']);

export interface FormBuilderInitial {
  name: string;
  category: FlowCategory;
  definition: FormDefinition;
  messageBody: string;
  messageCta: string;
  addTag: string;
  thankYou: string;
}

type Status = { tone: 'ok' | 'error'; text: string; details?: string[] } | null;

/** Where an answer can be saved: the fixed contact fields that fit its type, or a custom field. */
function saveChoices(kind: FormFieldKind): Array<keyof typeof FORM_SAVE_LABELS> {
  if (kind === 'short_text') return ['first_name', 'last_name'];
  if (kind === 'email') return ['email'];
  if (kind === 'date') return ['birthday'];
  if (kind === 'opt_in') return ['marketing_opt_in'];
  return [];
}

export function FormBuilder({
  initial,
  editable,
  businessName,
  numbers,
  currentNumber,
  published,
  liveReady = false,
  save,
  publish,
}: {
  /** The server has the endpoint settings live forms need. */
  liveReady?: boolean;
  initial: FormBuilderInitial;
  editable: boolean;
  businessName: string;
  numbers: Array<{ id: string; label: string }>;
  currentNumber: string | null;
  /** Live on WhatsApp (publishing again makes a new version). */
  published: boolean;
  save: (p: FormPayload) => Promise<SaveFormResult>;
  publish: (
    p: FormPayload,
    numberId: string | null,
  ) => Promise<SaveFormResult & { changed?: boolean }>;
}) {
  const [f, setF] = useState<FormBuilderInitial>(initial);
  const [saved, setSaved] = useState(JSON.stringify(initial));
  const [page, setPage] = useState(0);
  const [number, setNumber] = useState<string>(currentNumber ?? numbers[0]?.id ?? '');
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const problems = useMemo(() => validateForm(f.definition), [f.definition]);
  const live = isLiveForm(f.definition);
  const dirty = JSON.stringify(f) !== saved;
  const def = f.definition;
  const pg = def.pages[Math.min(page, def.pages.length - 1)];
  const pi = Math.min(page, def.pages.length - 1);
  const allKeys = def.pages.flatMap((p) => p.fields.map((x) => x.id));

  const setDef = (d: FormDefinition) => {
    setStatus(null);
    setF((x) => ({ ...x, definition: d }));
  };
  const setPageAt = (i: number, patch: Partial<FormDefinition['pages'][number]>) =>
    setDef({ ...def, pages: def.pages.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const setField = (i: number, k: number, patch: Partial<FormField>) =>
    setPageAt(i, {
      fields: def.pages[i]!.fields.map((x, j) => (j === k ? { ...x, ...patch } : x)),
    });
  const moveField = (i: number, k: number, by: -1 | 1) => {
    const list = [...def.pages[i]!.fields];
    const [x] = list.splice(k, 1);
    list.splice(k + by, 0, x!);
    setPageAt(i, { fields: list });
  };
  const addField = (kind: FormFieldKind) => {
    const label = FORM_FIELD_LABELS[kind];
    const field: FormField = {
      id: fieldKey(label, allKeys),
      kind,
      label: kind === 'opt_in' ? 'Send me offers on WhatsApp. I can reply STOP anytime.' : label,
      required: kind !== 'opt_in',
      ...(WITH_OPTIONS.has(kind) ? { options: ['Option 1', 'Option 2'] } : {}),
    };
    setPageAt(pi, { fields: [...pg!.fields, field] });
  };
  const payload = (): FormPayload => ({ ...f });

  const run = (kind: 'save' | 'publish') =>
    start(async () => {
      setStatus(null);
      const r = kind === 'save' ? await save(payload()) : await publish(payload(), number || null);
      if (r.error) {
        setStatus({
          tone: 'error',
          text: r.error,
          ...(r.problems?.length ? { details: r.problems } : {}),
        });
        if (kind === 'publish' && !r.problems?.length) setSaved(JSON.stringify(f));
        return;
      }
      setSaved(JSON.stringify(f));
      if (kind === 'save')
        setStatus({
          tone: 'ok',
          text: r.problems?.length ? 'Saved. Fix the problems below before publishing.' : 'Saved.',
        });
      else
        setStatus({
          tone: 'ok',
          text:
            'changed' in r && r.changed === false
              ? 'Already live. Nothing changed.'
              : 'Published. It is live on WhatsApp now.',
        });
    });

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="space-y-6">
        <fieldset
          disabled={!editable}
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
        >
          <legend className="px-1 text-h4 font-semibold">About the form</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="form-name" className="text-sm font-medium">
                Name (only your team sees it)
              </label>
              <input
                id="form-name"
                value={f.name}
                maxLength={80}
                onChange={(e) => setF({ ...f, name: e.currentTarget.value })}
                className={input}
              />
            </div>
            <div>
              <label htmlFor="form-category" className="text-sm font-medium">
                Type
              </label>
              <select
                id="form-category"
                value={f.category}
                onChange={(e) => setF({ ...f, category: e.currentTarget.value as FlowCategory })}
                className={input}
              >
                {FLOW_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {FLOW_CATEGORY_LABELS[c]}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="form-body" className="text-sm font-medium">
              Message sent with the form
            </label>
            <textarea
              id="form-body"
              value={f.messageBody}
              rows={3}
              maxLength={FORM_LIMITS.messageBody}
              onChange={(e) => setF({ ...f, messageBody: e.currentTarget.value })}
              className={input + ' py-2'}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="form-cta" className="text-sm font-medium">
                Button text
              </label>
              <input
                id="form-cta"
                value={f.messageCta}
                maxLength={FORM_LIMITS.cta}
                onChange={(e) => setF({ ...f, messageCta: e.currentTarget.value })}
                className={input}
              />
            </div>
            <div>
              <label htmlFor="form-submit" className="text-sm font-medium">
                Submit button
              </label>
              <input
                id="form-submit"
                value={def.submitLabel}
                maxLength={FORM_LIMITS.footer}
                onChange={(e) => setDef({ ...def, submitLabel: e.currentTarget.value })}
                className={input}
              />
            </div>
            <div>
              <label htmlFor="form-tag" className="text-sm font-medium">
                Tag people who submit
              </label>
              <input
                id="form-tag"
                value={f.addTag}
                maxLength={40}
                placeholder="e.g. vip"
                onChange={(e) => setF({ ...f, addTag: e.currentTarget.value })}
                className={input}
              />
            </div>
          </div>
          <div>
            <label htmlFor="form-thanks" className="text-sm font-medium">
              Thank-you reply (optional)
            </label>
            <textarea
              id="form-thanks"
              value={f.thankYou}
              rows={2}
              maxLength={1024}
              placeholder="Thanks! You are on the list. 🎉"
              onChange={(e) => setF({ ...f, thankYou: e.currentTarget.value })}
              className={input + ' py-2'}
            />
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              data-testid="form-prefill"
              checked={def.prefill === true}
              onChange={(e) =>
                setDef({ ...def, prefill: e.currentTarget.checked || undefined } as FormDefinition)
              }
              className="mt-1"
            />
            <span>
              <span className="font-medium">Fill in the name we already know</span>
              <span className="block text-fg-muted">
                Name questions on the first page start with the customer’s name when you send the
                form from the inbox. Makes this a live form.
              </span>
            </span>
          </label>
          {live ? (
            <p
              data-testid="live-note"
              className={`rounded-md p-3 text-sm ${liveReady ? 'bg-info-bg text-info' : 'bg-warning-bg text-warning'}`}
            >
              {liveReady
                ? 'Live form: when it opens, WhatsApp asks this server for the name and the latest in-stock products. Publishing sets up a secure key for the number with Meta.'
                : 'Live form: this server is not set up for live forms yet (FLOW_KEYS_SECRET and an https INGRESS_PUBLIC_URL). Publishing will fail until an admin adds them.'}
            </p>
          ) : null}
        </fieldset>

        <fieldset
          disabled={!editable}
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
        >
          <legend className="px-1 text-h4 font-semibold">Questions</legend>
          <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Pages">
            {def.pages.map((p, i) => (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={i === pi}
                onClick={() => setPage(i)}
                className={`min-h-9 rounded-md border px-3 text-sm ${i === pi ? 'border-primary bg-surface-2 font-medium' : 'border-border'}`}
              >
                Page {i + 1}
                {p.title ? `: ${p.title.slice(0, 16)}` : ''}
              </button>
            ))}
            {def.pages.length < FORM_LIMITS.pages ? (
              <button
                type="button"
                onClick={() => {
                  setDef({
                    ...def,
                    pages: [
                      ...def.pages,
                      {
                        title: `Page ${def.pages.length + 1}`,
                        fields: [
                          {
                            id: fieldKey('Question', allKeys),
                            kind: 'short_text',
                            label: 'Question',
                            required: true,
                          },
                        ],
                      },
                    ],
                  });
                  setPage(def.pages.length);
                }}
                className="inline-flex min-h-9 items-center gap-1 rounded-md px-3 text-sm text-primary hover:bg-surface-2"
              >
                <Plus aria-hidden className="size-4" /> Add page
              </button>
            ) : null}
          </div>

          {pg ? (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
                <div>
                  <label htmlFor="page-title" className="text-sm font-medium">
                    Page title
                  </label>
                  <input
                    id="page-title"
                    value={pg.title}
                    maxLength={FORM_LIMITS.pageTitle}
                    onChange={(e) => setPageAt(pi, { title: e.currentTarget.value })}
                    className={input}
                  />
                </div>
                {def.pages.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDef({ ...def, pages: def.pages.filter((_, j) => j !== pi) });
                      setPage(Math.max(0, pi - 1));
                    }}
                    className="self-end min-h-11 rounded-md px-3 text-sm text-danger hover:bg-surface-2"
                  >
                    Remove page
                  </button>
                ) : null}
              </div>
              <div>
                <label htmlFor="page-intro" className="text-sm font-medium">
                  Text above the questions (optional)
                </label>
                <textarea
                  id="page-intro"
                  value={pg.intro ?? ''}
                  rows={2}
                  maxLength={FORM_LIMITS.intro}
                  onChange={(e) => setPageAt(pi, { intro: e.currentTarget.value })}
                  className={input + ' py-2'}
                />
              </div>

              <ol className="space-y-3">
                {pg.fields.map((x, k) => {
                  const choices = saveChoices(x.kind);
                  const custom = typeof x.saveTo === 'string' && x.saveTo.startsWith('attr:');
                  return (
                    <li
                      key={k}
                      data-testid="form-field"
                      className="rounded-md border border-border bg-bg p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{k + 1}.</span>
                        <select
                          aria-label={`Question ${k + 1} type`}
                          value={x.kind}
                          onChange={(e) => {
                            const kind = e.currentTarget.value as FormFieldKind;
                            const keep =
                              x.saveTo &&
                              (x.saveTo.startsWith('attr:') ||
                                saveChoices(kind).includes(x.saveTo as never));
                            setField(pi, k, {
                              kind,
                              saveTo: keep ? x.saveTo : null,
                              ...(WITH_OPTIONS.has(kind) && !x.options?.length
                                ? { options: ['Option 1', 'Option 2'] }
                                : {}),
                            });
                          }}
                          className="min-h-9 rounded-md border border-border-input bg-bg px-2 text-sm"
                        >
                          {FORM_FIELD_KINDS.map((kind) => (
                            <option key={kind} value={kind}>
                              {FORM_FIELD_LABELS[kind]}
                            </option>
                          ))}
                        </select>
                        <label className="ml-auto flex items-center gap-1 text-sm">
                          <input
                            type="checkbox"
                            checked={x.required}
                            onChange={(e) => setField(pi, k, { required: e.currentTarget.checked })}
                          />
                          Required
                        </label>
                        <button
                          type="button"
                          aria-label={`Move question ${k + 1} up`}
                          disabled={k === 0}
                          onClick={() => moveField(pi, k, -1)}
                          className="grid size-9 place-items-center rounded-md hover:bg-surface-2 disabled:opacity-40"
                        >
                          <ArrowUp aria-hidden className="size-4" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move question ${k + 1} down`}
                          disabled={k === pg.fields.length - 1}
                          onClick={() => moveField(pi, k, 1)}
                          className="grid size-9 place-items-center rounded-md hover:bg-surface-2 disabled:opacity-40"
                        >
                          <ArrowDown aria-hidden className="size-4" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove question ${k + 1}`}
                          onClick={() =>
                            setPageAt(pi, { fields: pg.fields.filter((_, j) => j !== k) })
                          }
                          className="grid size-9 place-items-center rounded-md text-danger hover:bg-surface-2"
                        >
                          <Trash2 aria-hidden className="size-4" />
                        </button>
                      </div>
                      <div className="mt-2 grid gap-3 sm:grid-cols-2">
                        <div>
                          <label htmlFor={`q-${pi}-${k}-label`} className="text-xs text-fg-muted">
                            Question ({x.label.length}/{labelLimit(x.kind)})
                          </label>
                          <input
                            id={`q-${pi}-${k}-label`}
                            value={x.label}
                            onChange={(e) => setField(pi, k, { label: e.currentTarget.value })}
                            className={small}
                          />
                        </div>
                        <div>
                          <label htmlFor={`q-${pi}-${k}-save`} className="text-xs text-fg-muted">
                            Save answer to the contact
                          </label>
                          <select
                            id={`q-${pi}-${k}-save`}
                            value={custom ? 'attr' : (x.saveTo ?? '')}
                            onChange={(e) => {
                              const v = e.currentTarget.value;
                              setField(pi, k, {
                                saveTo:
                                  v === ''
                                    ? null
                                    : v === 'attr'
                                      ? (`attr:${x.id}` as FormSaveTarget)
                                      : (v as FormSaveTarget),
                              });
                            }}
                            className={small}
                          >
                            <option value="">Don’t save (answer kept with the form)</option>
                            {choices.map((c) => (
                              <option key={c} value={c}>
                                {FORM_SAVE_LABELS[c]}
                              </option>
                            ))}
                            {x.kind !== 'opt_in' ? (
                              <option value="attr">A custom field…</option>
                            ) : null}
                          </select>
                          {custom ? (
                            <input
                              aria-label={`Question ${k + 1} custom field name`}
                              value={x.saveTo!.slice(5)}
                              onChange={(e) =>
                                setField(pi, k, {
                                  saveTo: `attr:${e.currentTarget.value
                                    .toLowerCase()
                                    .replace(/[^a-z0-9_]/g, '_')
                                    .slice(0, 40)}` as FormSaveTarget,
                                })
                              }
                              className={small + ' font-mono'}
                            />
                          ) : null}
                        </div>
                        {x.kind === 'dropdown' && pi === 0 ? (
                          <label className="flex items-center gap-2 text-sm sm:col-span-2">
                            <input
                              type="checkbox"
                              aria-label={`Question ${k + 1}: list catalog products`}
                              checked={x.optionsFrom === 'catalog'}
                              onChange={(e) =>
                                setField(pi, k, {
                                  optionsFrom: e.currentTarget.checked ? 'catalog' : null,
                                })
                              }
                            />
                            List in-stock products from the number’s WhatsApp catalog (live)
                          </label>
                        ) : null}
                        {WITH_OPTIONS.has(x.kind) && x.optionsFrom !== 'catalog' ? (
                          <div className="sm:col-span-2">
                            <label
                              htmlFor={`q-${pi}-${k}-options`}
                              className="text-xs text-fg-muted"
                            >
                              Options, one per line
                            </label>
                            <textarea
                              id={`q-${pi}-${k}-options`}
                              rows={3}
                              value={(x.options ?? []).join('\n')}
                              onChange={(e) =>
                                setField(pi, k, { options: e.currentTarget.value.split('\n') })
                              }
                              className={small + ' py-1'}
                            />
                          </div>
                        ) : null}
                        {x.kind !== 'opt_in' && !WITH_OPTIONS.has(x.kind) ? (
                          <div>
                            <label
                              htmlFor={`q-${pi}-${k}-helper`}
                              className="text-xs text-fg-muted"
                            >
                              Hint under the box (optional)
                            </label>
                            <input
                              id={`q-${pi}-${k}-helper`}
                              value={x.helper ?? ''}
                              maxLength={FORM_LIMITS.helper}
                              onChange={(e) => setField(pi, k, { helper: e.currentTarget.value })}
                              className={small}
                            />
                          </div>
                        ) : null}
                        <div>
                          <label htmlFor={`q-${pi}-${k}-key`} className="text-xs text-fg-muted">
                            Answer key (for CSV and the API)
                          </label>
                          <input
                            id={`q-${pi}-${k}-key`}
                            value={x.id}
                            onChange={(e) =>
                              setField(pi, k, {
                                id: e.currentTarget.value
                                  .toLowerCase()
                                  .replace(/[^a-z0-9_]/g, '_')
                                  .slice(0, 40),
                              })
                            }
                            className={small + ' font-mono'}
                          />
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {pg.fields.length < FORM_LIMITS.fieldsPerPage ? (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="add-question" className="text-sm font-medium">
                    Add a question
                  </label>
                  <select
                    id="add-question"
                    value=""
                    onChange={(e) => addField(e.currentTarget.value as FormFieldKind)}
                    className="min-h-11 rounded-md border border-border-input bg-bg px-3"
                  >
                    <option value="">Choose type…</option>
                    {FORM_FIELD_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {FORM_FIELD_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        {problems.length ? (
          <section
            aria-labelledby="problems-title"
            className="rounded-md bg-warning-bg p-3 text-sm text-warning"
          >
            <h2 id="problems-title" className="font-semibold">
              Fix before publishing
            </h2>
            <ul className="mt-1 list-disc pl-5" data-testid="form-problems">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {editable ? (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => run('save')}
              disabled={pending || !dirty}
              className="min-h-11 rounded-md border border-border px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
            >
              Save draft
            </button>
            {numbers.length > 1 ? (
              <label className="flex items-center gap-2 text-sm">
                On
                <select
                  aria-label="WhatsApp number"
                  value={number}
                  onChange={(e) => setNumber(e.currentTarget.value)}
                  className="min-h-11 rounded-md border border-border-input bg-bg px-3"
                >
                  {numbers.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <button
              type="button"
              onClick={() => run('publish')}
              disabled={pending || problems.length > 0 || !numbers.length}
              data-testid="publish-form"
              className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Working…' : published ? 'Publish changes' : 'Publish on WhatsApp'}
            </button>
            {!numbers.length ? (
              <span className="text-sm text-fg-muted">Connect a WhatsApp number first.</span>
            ) : null}
            {dirty && !pending ? (
              <span className="text-sm text-fg-muted">Unsaved changes</span>
            ) : null}
          </div>
        ) : null}
        {status ? (
          <div
            role={status.tone === 'error' ? 'alert' : 'status'}
            data-testid="form-status"
            className={`rounded-md p-3 text-sm ${status.tone === 'error' ? 'bg-danger-bg text-danger' : 'bg-success-bg text-success'}`}
          >
            {status.text}
            {status.details?.length ? (
              <ul className="mt-1 list-disc pl-5">
                {status.details.slice(0, 8).map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>

      <FormPreview form={f} page={pi} onPage={setPage} businessName={businessName} />
    </div>
  );
}

/** Phone preview: the chat message with its button, then the form page as WhatsApp shows it. */
function FormPreview({
  form,
  page,
  onPage,
  businessName,
}: {
  form: FormBuilderInitial;
  page: number;
  onPage: (i: number) => void;
  businessName: string;
}) {
  const def = form.definition;
  const p = def.pages[page];
  const last = page === def.pages.length - 1;
  return (
    <aside aria-label="Preview" className="space-y-4 lg:sticky lg:top-4 lg:self-start">
      <figure className="overflow-hidden rounded-2xl border border-border bg-[#efeae2] dark:bg-[#0b141a]">
        <figcaption className="bg-[#008069] px-4 py-2 text-sm font-semibold text-white">
          {businessName}
        </figcaption>
        <div className="p-3">
          <div className="max-w-[85%] rounded-lg rounded-tl-none bg-white p-2 text-sm text-[#111b21] shadow-sm dark:bg-[#202c33] dark:text-[#e9edef]">
            <p className="whitespace-pre-wrap">{form.messageBody || 'Your message'}</p>
            <p className="mt-2 flex items-center justify-center gap-1 border-t border-black/10 pt-2 font-medium text-[#027eb5] dark:border-white/10 dark:text-[#53bdeb]">
              <ClipboardList aria-hidden className="size-4" /> {form.messageCta || 'Open form'}
            </p>
          </div>
        </div>
      </figure>
      {p ? (
        <figure
          data-testid="form-preview"
          className="overflow-hidden rounded-2xl border border-border bg-white text-[#111b21] dark:bg-[#111b21] dark:text-[#e9edef]"
        >
          <figcaption className="flex items-center justify-between border-b border-black/10 px-4 py-3 text-sm font-semibold dark:border-white/10">
            <span>{p.title || 'Page title'}</span>
            <span className="text-xs font-normal opacity-70">
              {page + 1}/{def.pages.length}
            </span>
          </figcaption>
          <div className="space-y-3 p-4 text-sm">
            {p.intro ? <p className="opacity-80">{p.intro}</p> : null}
            {p.fields.map((x, i) => (
              <PreviewField key={i} field={x} />
            ))}
          </div>
          <div className="border-t border-black/10 p-3 dark:border-white/10">
            <button
              type="button"
              onClick={() => onPage(last ? 0 : page + 1)}
              className="min-h-10 w-full rounded-full bg-[#008069] text-sm font-semibold text-white"
            >
              {last ? def.submitLabel || 'Submit' : 'Continue'}
            </button>
          </div>
        </figure>
      ) : null}
      <p className="text-xs text-fg-muted">
        A close sketch of how WhatsApp draws the form; the real one follows the customer’s phone
        settings.
      </p>
    </aside>
  );
}

function PreviewField({ field }: { field: FormField }) {
  const label = `${field.label}${field.required ? '' : ' (optional)'}`;
  const box = 'rounded-md border border-black/20 px-3 py-2 opacity-70 dark:border-white/20';
  const options = (field.options ?? []).filter((o) => o.trim());
  switch (field.kind) {
    case 'opt_in':
      return (
        <p className="flex items-start gap-2">
          <span
            aria-hidden
            className="mt-0.5 size-4 shrink-0 rounded border border-black/40 dark:border-white/40"
          />
          <span>{field.label}</span>
        </p>
      );
    case 'choice':
    case 'checkboxes':
      return (
        <div>
          <p className="font-medium">{label}</p>
          <ul className="mt-1 space-y-1">
            {options.map((o) => (
              <li key={o} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className={`size-4 border border-black/40 dark:border-white/40 ${field.kind === 'choice' ? 'rounded-full' : 'rounded'}`}
                />
                {o}
              </li>
            ))}
          </ul>
        </div>
      );
    case 'dropdown':
      return <p className={box}>{label} ▾</p>;
    case 'date':
      return <p className={box}>{label} 📅</p>;
    case 'long_text':
      return <p className={`${box} min-h-16`}>{label}</p>;
    default:
      return (
        <div>
          <p className={box}>{label}</p>
          {field.helper ? <p className="mt-1 text-xs opacity-60">{field.helper}</p> : null}
        </div>
      );
  }
}
