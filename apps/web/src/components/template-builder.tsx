'use client';

import { useMemo, useRef, useState, useTransition } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  Upload,
  CircleCheck,
  Info,
  Plus,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import {
  BINDING_SOURCES,
  TEMPLATE_CATEGORIES,
  TEMPLATE_LANGUAGES,
  WA_LIMITS,
  ORDER_DETAILS_BUTTON_TEXT,
  lintTemplate,
  slugTemplateName,
  variableSlots,
  variablesIn,
  type CarouselCard,
  type LintIssue,
  type TemplateButton,
  type TemplateDraft,
  type TemplateHeader,
} from '@nudgely/core/templates';
import { WhatsAppPreview } from './whatsapp-preview';

type UploadAction = (form: FormData) => Promise<{ id?: string; error?: string }>;
type Format = 'standard' | 'offer' | 'carousel';

type SaveAction = (
  draft: TemplateDraft,
) => Promise<{ error?: string; version?: number; newVersion?: boolean }>;

const input =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 disabled:opacity-70';
const CATEGORY_HELP: Record<string, string> = {
  marketing: 'Offers, cart reminders, launches. Needs marketing consent.',
  utility: 'Order updates the customer expects: confirmations, shipping. No promotions.',
  authentication: 'One-time passcodes only.',
};
const BUTTON_LABEL: Record<TemplateButton['type'], string> = {
  quick_reply: 'Quick reply',
  url: 'Visit website',
  phone: 'Call phone number',
  copy_code: 'Copy offer code',
  form: 'Open a form',
  order_details: 'Review and Pay (payment request)',
};

/** A published form a template button can open. */
export interface FormOption {
  id: string;
  name: string;
  flowId: string;
  cta: string;
  /** Live forms open through our endpoint. */
  live?: boolean;
}

/** Form element id for each lint field, so an issue can move focus to its field. */
function fieldId(field: string): string {
  if (field.startsWith('variable.')) return `tpl-var-${field.slice(9).replace(/\./g, '-')}`;
  if (field.startsWith('button.')) return `tpl-button-${field.slice(7)}`;
  return (
    {
      name: 'tpl-name',
      header: 'tpl-header-text',
      body: 'tpl-body',
      footer: 'tpl-footer',
      buttons: 'tpl-add-button',
      offer: 'tpl-offer-text',
      carousel: 'tpl-format',
    }[field] ?? (field.startsWith('card.') ? `tpl-card-${field.slice(5)}-body` : 'tpl-body')
  );
}

function Counter({ value, max }: { value: string; max: number }) {
  const n = [...value].length;
  const tone = n > max ? 'text-danger' : n > max * 0.9 ? 'text-warning' : 'text-fg-subtle';
  return (
    <span className={`text-xs tabular-nums ${tone}`} aria-live="polite">
      {n.toLocaleString('en-IN')}/{max.toLocaleString('en-IN')}
    </span>
  );
}

const ISSUE_STYLE = {
  error: { icon: CircleAlert, className: 'text-danger', word: 'Must fix' },
  warning: { icon: TriangleAlert, className: 'text-warning', word: 'Check' },
  info: { icon: Info, className: 'text-info', word: 'Tip' },
} as const;

function FieldIssues({ issues, field }: { issues: LintIssue[]; field: string }) {
  const mine = issues.filter((i) => i.field === field);
  if (!mine.length) return null;
  return (
    <ul className="mt-1 space-y-0.5">
      {mine.map((i, n) => {
        const s = ISSUE_STYLE[i.severity];
        return (
          <li key={`${i.code}-${n}`} className={`flex gap-1 text-xs ${s.className}`}>
            <s.icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <span className="sr-only">{s.word}: </span>
              {i.message}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Uploads the header (or card) file as soon as one is chosen. Meta reviews it with the template,
 * and every message shows it.
 */
function MediaPicker({
  id,
  kind,
  fileId,
  upload,
  mediaBase,
  onChange,
  disabled,
}: {
  id: string;
  kind: 'image' | 'video' | 'document';
  fileId: string | undefined;
  upload: UploadAction | undefined;
  mediaBase: string | undefined;
  onChange: (fileId: string) => void;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept =
    kind === 'image' ? 'image/jpeg,image/png' : kind === 'video' ? 'video/mp4' : 'application/pdf';
  const hint =
    kind === 'image'
      ? 'JPG or PNG, up to 5 MB'
      : kind === 'video'
        ? 'MP4, up to 16 MB'
        : 'PDF, up to 16 MB';
  if (!upload) return <p className="mt-1 text-xs text-fg-muted">Uploading needs a workspace.</p>;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3">
      {fileId && mediaBase && kind === 'image' ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={`${mediaBase}/${fileId}`}
          alt=""
          className="size-16 rounded-md border border-border object-cover"
        />
      ) : null}
      <label
        htmlFor={id}
        className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border-input px-3 text-sm hover:bg-surface-2 ${disabled || busy ? 'pointer-events-none opacity-60' : ''}`}
      >
        <Upload aria-hidden className="size-4" />
        {busy ? 'Uploading…' : fileId ? `Replace ${kind}` : `Upload ${kind}`}
      </label>
      <input
        id={id}
        type="file"
        accept={accept}
        className="sr-only"
        disabled={disabled || busy}
        onChange={async (e) => {
          const input = e.currentTarget;
          const file = input.files?.[0];
          if (!file) return;
          setBusy(true);
          setError(null);
          const form = new FormData();
          form.set('kind', kind);
          form.set('file', file);
          try {
            const r = await upload(form);
            if (r.id) onChange(r.id);
            else setError(r.error ?? 'Upload failed.');
          } catch {
            setError('Upload failed. Try again.');
          } finally {
            input.value = '';
            setBusy(false);
          }
        }}
      />
      <span className="text-xs text-fg-subtle">
        {fileId ? 'Uploaded. ' : ''}
        {hint}
      </span>
      {error ? (
        <p role="alert" className="w-full text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const newCard = (): CarouselCard => ({
  body: '',
  buttons: [{ type: 'url', text: 'Shop now', url: 'https://' }],
});

export function TemplateBuilder({
  initial,
  editable,
  locked,
  save,
  newVersionNotice,
  linkBase,
  businessName,
  uploadMedia,
  mediaBase,
  forms = [],
  formsHref,
}: {
  /** Published forms for "Open a form" buttons. */
  forms?: FormOption[];
  /** Link to the Forms page, shown when there are none. */
  formsHref?: string;
  /** Uploads a header or carousel file; omitted where uploads are not possible. */
  uploadMedia?: UploadAction;
  /** Where uploaded files are served, e.g. /w/<slug>/media. */
  mediaBase?: string;
  /** Shown as the sender in the phone preview. */
  businessName?: string;
  initial: TemplateDraft;
  editable: boolean;
  /** Name and language are fixed once submitted. */
  locked: boolean;
  save: SaveAction;
  newVersionNotice: boolean;
  /** Tracked-link address, e.g. https://go.nudgely.app (buttons point to <base>/l/{{1}}). */
  linkBase?: string;
}) {
  const [draft, setDraft] = useState<TemplateDraft>(initial);
  const [saved, setSaved] = useState<string>(JSON.stringify(initial));
  const [status, setStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [mode, setMode] = useState<'samples' | 'names'>('samples');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [pending, start] = useTransition();
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const issues = useMemo(() => lintTemplate(draft), [draft]);
  const slots = useMemo(() => variableSlots(draft), [draft]);
  const dirty = JSON.stringify(draft) !== saved;
  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;

  const update = (patch: Partial<TemplateDraft>) => {
    setStatus(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const format: Format = draft.carousel ? 'carousel' : draft.offer ? 'offer' : 'standard';
  /** Switching format resets what the new format cannot have, so the checks stay meaningful. */
  const setFormat = (f: Format) => {
    setStatus(null);
    setDraft((d) => {
      const { offer: _o, carousel: _c, ...rest } = d;
      if (f === 'standard') return rest;
      if (f === 'offer')
        return {
          ...rest,
          category: 'marketing',
          footer: '',
          header:
            d.header.type === 'text' || d.header.type === 'document' ? { type: 'none' } : d.header,
          buttons: [
            { type: 'copy_code', example: '' },
            {
              type: 'url',
              text: 'Shop now',
              url: d.buttons.find((b) => b.type === 'url')?.url ?? 'https://',
            },
          ],
          offer: { text: '', hasExpiration: true, hours: 48 },
        };
      return {
        ...rest,
        category: 'marketing',
        footer: '',
        header: { type: 'none' },
        buttons: [],
        carousel: { format: 'image', cards: [newCard(), newCard()] },
      };
    });
  };
  const setCard = (i: number, patch: Partial<CarouselCard>) =>
    setDraft((d) =>
      d.carousel
        ? {
            ...d,
            carousel: {
              ...d.carousel,
              cards: d.carousel.cards.map((k, j) => (j === i ? { ...k, ...patch } : k)),
            },
          }
        : d,
    );
  /** Every card must have the same buttons: adding or removing one does it on all cards. */
  const setCardButtons = (fn: (b: CarouselCard['buttons']) => CarouselCard['buttons']) =>
    setDraft((d) =>
      d.carousel
        ? {
            ...d,
            carousel: {
              ...d.carousel,
              cards: d.carousel.cards.map((k) => ({ ...k, buttons: fn(k.buttons) })),
            },
          }
        : d,
    );
  const setVar = (slot: string, patch: Partial<TemplateDraft['variables'][string]>) =>
    setDraft((d) => ({
      ...d,
      variables: { ...d.variables, [slot]: { sample: '', ...d.variables[slot], ...patch } },
    }));
  const setButton = (i: number, b: TemplateButton) =>
    update({ buttons: draft.buttons.map((x, j) => (j === i ? b : x)) });
  const moveButton = (i: number, dir: -1 | 1) => {
    const next = [...draft.buttons];
    const [b] = next.splice(i, 1);
    next.splice(i + dir, 0, b!);
    update({ buttons: next });
  };

  /** Wraps the body selection in a WhatsApp marker, or inserts text at the cursor. */
  function editBody(kind: { wrap: string } | { insert: string }) {
    const el = bodyRef.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const next =
      'wrap' in kind
        ? value.slice(0, a) + kind.wrap + value.slice(a, b) + kind.wrap + value.slice(b)
        : value.slice(0, a) + kind.insert + value.slice(b);
    update({ body: next });
    const caret = 'wrap' in kind ? b + kind.wrap.length * 2 : a + kind.insert.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }
  const nextVar = Math.max(0, ...variablesIn(draft.body)) + 1;

  function onSave() {
    start(async () => {
      const r = await save(draft);
      if (r.error) setStatus({ tone: 'error', text: r.error });
      else {
        setSaved(JSON.stringify(draft));
        setStatus({ tone: 'ok', text: r.newVersion ? `Saved as version ${r.version}.` : 'Saved.' });
      }
    });
  }

  const disabled = !editable || pending;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="space-y-6">
        {newVersionNotice && editable ? (
          <p role="note" className="flex gap-2 rounded-md bg-info-bg p-3 text-sm text-info">
            <Info aria-hidden className="size-4 shrink-0" />
            This version was submitted. Saving changes starts a new version; the submitted one stays
            as it is.
          </p>
        ) : null}

        <fieldset
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
          disabled={disabled}
        >
          <legend className="px-1 text-h4 font-semibold">Basics</legend>
          <div>
            <label htmlFor="tpl-name" className="block text-sm font-medium">
              Template name
            </label>
            <input
              id="tpl-name"
              value={draft.name}
              disabled={locked || disabled}
              onChange={(e) =>
                update({ name: e.currentTarget.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })
              }
              onBlur={() => update({ name: slugTemplateName(draft.name) })}
              className={input + ' font-mono text-sm'}
              aria-describedby="tpl-name-hint"
            />
            <p id="tpl-name-hint" className="mt-1 text-xs text-fg-subtle">
              {locked
                ? 'Fixed after submission.'
                : 'Lowercase letters, numbers and underscores. Customers never see it.'}
            </p>
            <FieldIssues issues={issues} field="name" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="tpl-category" className="block text-sm font-medium">
                Category
              </label>
              <select
                id="tpl-category"
                value={draft.category}
                onChange={(e) =>
                  update({ category: e.currentTarget.value as TemplateDraft['category'] })
                }
                className={input}
              >
                {TEMPLATE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c[0]!.toUpperCase() + c.slice(1)}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-fg-subtle">{CATEGORY_HELP[draft.category]}</p>
            </div>
            <div>
              <label htmlFor="tpl-language" className="block text-sm font-medium">
                Language
              </label>
              <select
                id="tpl-language"
                value={draft.language}
                disabled={locked || disabled}
                onChange={(e) => update({ language: e.currentTarget.value })}
                className={input}
              >
                {TEMPLATE_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </fieldset>

        <fieldset
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
          disabled={disabled}
        >
          <legend className="px-1 text-h4 font-semibold">Message</legend>
          <div>
            <label htmlFor="tpl-format" className="block text-sm font-medium">
              Format
            </label>
            <select
              id="tpl-format"
              value={format}
              onChange={(e) => setFormat(e.currentTarget.value as Format)}
              className={input}
            >
              <option value="standard">Standard message</option>
              <option value="offer">Limited-time offer (code + countdown)</option>
              <option value="carousel">Carousel (2–10 scrolling cards)</option>
            </select>
            <p className="mt-1 text-xs text-fg-subtle">
              {format === 'offer'
                ? 'Marketing only. Shows a highlighted offer, an optional countdown and a copy-code button.'
                : format === 'carousel'
                  ? 'Marketing only. Each card has its own image or video, short text and buttons.'
                  : 'Text with an optional header, footer and up to 10 buttons.'}
            </p>
            <FieldIssues issues={issues} field="carousel" />
          </div>
          {format !== 'carousel' ? (
            <div>
              <label htmlFor="tpl-header-type" className="block text-sm font-medium">
                Header (optional)
              </label>
              <select
                id="tpl-header-type"
                value={draft.header.type}
                onChange={(e) => {
                  const t = e.currentTarget.value as TemplateHeader['type'];
                  update({
                    header:
                      t === 'text' ? { type: 'text', text: '' } : ({ type: t } as TemplateHeader),
                  });
                }}
                className={input}
              >
                <option value="none">None</option>
                {format === 'standard' ? <option value="text">Text</option> : null}
                <option value="image">Image</option>
                <option value="video">Video</option>
                {format === 'standard' ? <option value="document">Document</option> : null}
              </select>
              {draft.header.type === 'text' ? (
                <div className="mt-2">
                  <div className="flex items-end justify-between">
                    <label htmlFor="tpl-header-text" className="text-sm">
                      Header text
                    </label>
                    <Counter value={draft.header.text} max={WA_LIMITS.headerTextMax} />
                  </div>
                  <input
                    id="tpl-header-text"
                    value={draft.header.text}
                    onChange={(e) =>
                      update({ header: { type: 'text', text: e.currentTarget.value } })
                    }
                    className={input}
                  />
                </div>
              ) : draft.header.type !== 'none' ? (
                <MediaPicker
                  id="tpl-header-file"
                  kind={draft.header.type}
                  fileId={draft.header.mediaFileId}
                  upload={uploadMedia}
                  mediaBase={mediaBase}
                  disabled={disabled}
                  onChange={(id) =>
                    draft.header.type !== 'none' && draft.header.type !== 'text'
                      ? update({ header: { type: draft.header.type, mediaFileId: id } })
                      : undefined
                  }
                />
              ) : null}
              <FieldIssues issues={issues} field="header" />
            </div>
          ) : null}

          {draft.offer ? (
            <div className="space-y-3 rounded-md border border-border p-3">
              <div>
                <div className="flex items-end justify-between">
                  <label htmlFor="tpl-offer-text" className="text-sm font-medium">
                    Offer line
                  </label>
                  <Counter value={draft.offer.text} max={WA_LIMITS.offerTextMax} />
                </div>
                <input
                  id="tpl-offer-text"
                  value={draft.offer.text}
                  placeholder="Flat 20% off"
                  onChange={(e) =>
                    update({ offer: { ...draft.offer!, text: e.currentTarget.value } })
                  }
                  className={input}
                />
              </div>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.offer.hasExpiration}
                  onChange={(e) =>
                    update({ offer: { ...draft.offer!, hasExpiration: e.currentTarget.checked } })
                  }
                  className="size-4"
                />
                Show a countdown
              </label>
              {draft.offer.hasExpiration ? (
                <div>
                  <label htmlFor="tpl-offer-hours" className="block text-sm">
                    Offer ends after (hours from sending)
                  </label>
                  <input
                    id="tpl-offer-hours"
                    type="number"
                    min={1}
                    max={WA_LIMITS.offerHoursMax}
                    value={draft.offer.hours}
                    onChange={(e) =>
                      update({
                        offer: {
                          ...draft.offer!,
                          hours: Math.trunc(Number(e.currentTarget.value) || 0),
                        },
                      })
                    }
                    className={input + ' max-w-40'}
                  />
                  <p className="mt-1 text-xs text-fg-subtle">
                    Each customer sees the countdown from the moment their message is sent.
                  </p>
                </div>
              ) : null}
              <FieldIssues issues={issues} field="offer" />
            </div>
          ) : null}

          <div>
            <div className="flex items-end justify-between">
              <label htmlFor="tpl-body" className="block text-sm font-medium">
                Body
              </label>
              <Counter value={draft.body} max={WA_LIMITS.bodyMax} />
            </div>
            <div
              role="toolbar"
              aria-label="Formatting"
              aria-controls="tpl-body"
              className="mt-1 flex flex-wrap gap-1"
            >
              {[
                { label: 'Bold', wrap: '*', show: <b>B</b> },
                { label: 'Italic', wrap: '_', show: <i>I</i> },
                { label: 'Strikethrough', wrap: '~', show: <s>S</s> },
                { label: 'Monospace', wrap: '```', show: <code>M</code> },
              ].map((t) => (
                <button
                  key={t.label}
                  type="button"
                  aria-label={t.label}
                  onClick={() => editBody({ wrap: t.wrap })}
                  className="grid size-9 place-items-center rounded-md border border-border-input text-sm hover:bg-surface-2"
                >
                  {t.show}
                </button>
              ))}
              <button
                type="button"
                onClick={() => editBody({ insert: `{{${nextVar}}}` })}
                className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border-input px-2 text-sm hover:bg-surface-2"
              >
                <Plus aria-hidden className="size-4" /> Variable {`{{${nextVar}}}`}
              </button>
            </div>
            <textarea
              id="tpl-body"
              ref={bodyRef}
              rows={7}
              value={draft.body}
              onChange={(e) => update({ body: e.currentTarget.value })}
              className={input + ' py-2'}
              aria-describedby="tpl-body-hint"
            />
            <p id="tpl-body-hint" className="mt-1 text-xs text-fg-subtle">
              *bold*, _italic_, ~strike~, ```monospace```. Variables like {'{{1}}'} are filled per
              customer.
            </p>
            <FieldIssues issues={issues} field="body" />
          </div>

          {format === 'standard' ? (
            <div>
              <div className="flex items-end justify-between">
                <label htmlFor="tpl-footer" className="block text-sm font-medium">
                  Footer (optional)
                </label>
                <Counter value={draft.footer} max={WA_LIMITS.footerMax} />
              </div>
              <input
                id="tpl-footer"
                value={draft.footer}
                onChange={(e) => update({ footer: e.currentTarget.value })}
                className={input}
              />
              {draft.category === 'marketing' && !/stop|unsubscribe/i.test(draft.footer) ? (
                <button
                  type="button"
                  onClick={() => update({ footer: 'Reply STOP to unsubscribe' })}
                  className="mt-1 text-xs font-medium text-primary hover:underline"
                >
                  Use “Reply STOP to unsubscribe”
                </button>
              ) : null}
              <FieldIssues issues={issues} field="footer" />
            </div>
          ) : (
            <FieldIssues issues={issues} field="footer" />
          )}
        </fieldset>

        {draft.carousel ? (
          <fieldset
            className="space-y-4 rounded-lg border border-border bg-surface p-5"
            disabled={disabled}
          >
            <legend className="px-1 text-h4 font-semibold">Cards</legend>
            <div className="flex flex-wrap items-center gap-3">
              <label htmlFor="tpl-card-format" className="text-sm font-medium">
                Cards show
              </label>
              <select
                id="tpl-card-format"
                value={draft.carousel.format}
                onChange={(e) =>
                  update({
                    carousel: {
                      format: e.currentTarget.value as 'image' | 'video',
                      // A file of the other type cannot stay.
                      cards: draft.carousel!.cards.map(({ mediaFileId: _m, ...k }) => k),
                    },
                  })
                }
                className="min-h-11 rounded-md border border-border-input bg-bg px-3"
              >
                <option value="image">Images</option>
                <option value="video">Videos</option>
              </select>
              <span className="text-xs text-fg-subtle">
                Every card has the same buttons. Card text has no variables.
              </span>
            </div>
            {draft.carousel.cards.map((k, i) => (
              <div
                key={i}
                className="space-y-2 rounded-md border border-border p-3"
                data-testid="tpl-card"
              >
                <div className="flex items-center gap-2">
                  <span className="flex-1 text-sm font-medium">Card {i + 1}</span>
                  <button
                    type="button"
                    aria-label={`Remove card ${i + 1}`}
                    disabled={draft.carousel!.cards.length <= WA_LIMITS.carouselCardsMin}
                    onClick={() =>
                      update({
                        carousel: {
                          ...draft.carousel!,
                          cards: draft.carousel!.cards.filter((_, j) => j !== i),
                        },
                      })
                    }
                    className="grid size-9 place-items-center rounded-md text-danger hover:bg-surface-2 disabled:opacity-40"
                  >
                    <Trash2 aria-hidden className="size-4" />
                  </button>
                </div>
                <MediaPicker
                  id={`tpl-card-${i}-file`}
                  kind={draft.carousel!.format}
                  fileId={k.mediaFileId}
                  upload={uploadMedia}
                  mediaBase={mediaBase}
                  disabled={disabled}
                  onChange={(id) => setCard(i, { mediaFileId: id })}
                />
                <div>
                  <div className="flex items-end justify-between">
                    <label htmlFor={`tpl-card-${i}-body`} className="text-sm">
                      Card text
                    </label>
                    <Counter value={k.body} max={WA_LIMITS.cardBodyMax} />
                  </div>
                  <input
                    id={`tpl-card-${i}-body`}
                    value={k.body}
                    onChange={(e) => setCard(i, { body: e.currentTarget.value })}
                    className={input}
                  />
                </div>
                {k.buttons.map((b, j) => (
                  <div key={j} className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <label htmlFor={`tpl-card-${i}-btn-${j}`} className="block text-sm">
                        {b.type === 'url' ? 'Website button' : 'Quick reply'} label
                      </label>
                      <input
                        id={`tpl-card-${i}-btn-${j}`}
                        value={b.text}
                        onChange={(e) =>
                          setCard(i, {
                            buttons: k.buttons.map((x, m) =>
                              m === j ? { ...x, text: e.currentTarget.value } : x,
                            ),
                          })
                        }
                        className={input}
                      />
                    </div>
                    {b.type === 'url' ? (
                      <div>
                        <label htmlFor={`tpl-card-${i}-btn-${j}-url`} className="block text-sm">
                          Web address
                        </label>
                        <input
                          id={`tpl-card-${i}-btn-${j}-url`}
                          value={b.url}
                          onChange={(e) =>
                            setCard(i, {
                              buttons: k.buttons.map((x, m) =>
                                m === j && x.type === 'url'
                                  ? { ...x, url: e.currentTarget.value }
                                  : x,
                              ),
                            })
                          }
                          className={input + ' font-mono text-xs'}
                        />
                      </div>
                    ) : null}
                  </div>
                ))}
                <FieldIssues issues={issues} field={`card.${i}`} />
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={draft.carousel.cards.length >= WA_LIMITS.carouselCardsMax}
                onClick={() =>
                  update({
                    carousel: {
                      ...draft.carousel!,
                      cards: [
                        ...draft.carousel!.cards,
                        // Same button layout as the others, ready to fill in.
                        {
                          body: '',
                          buttons: (draft.carousel!.cards[0]?.buttons ?? newCard().buttons).map(
                            (b) => ({ ...b }),
                          ),
                        },
                      ],
                    },
                  })
                }
                className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border-input px-3 text-sm hover:bg-surface-2 disabled:opacity-40"
              >
                <Plus aria-hidden className="size-4" /> Add card
              </button>
              {(draft.carousel.cards[0]?.buttons.length ?? 0) < WA_LIMITS.cardButtonsMax ? (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      setCardButtons((b) => [
                        ...b,
                        { type: 'quick_reply', text: 'Stop promotions' },
                      ])
                    }
                    className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border-input px-3 text-sm hover:bg-surface-2"
                  >
                    <Plus aria-hidden className="size-4" /> Quick reply on every card
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCardButtons((b) => [...b, { type: 'url', text: 'View', url: 'https://' }])
                    }
                    className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border-input px-3 text-sm hover:bg-surface-2"
                  >
                    <Plus aria-hidden className="size-4" /> Website button on every card
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setCardButtons((b) => b.slice(0, -1))}
                  className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border-input px-3 text-sm hover:bg-surface-2"
                >
                  <Trash2 aria-hidden className="size-4" /> Remove last button from every card
                </button>
              )}
            </div>
          </fieldset>
        ) : null}

        {format !== 'carousel' ? (
          <fieldset
            className="space-y-3 rounded-lg border border-border bg-surface p-5"
            disabled={disabled}
          >
            <legend className="px-1 text-h4 font-semibold">
              {format === 'offer' ? 'Buttons' : 'Buttons (optional)'}
            </legend>
            {draft.buttons.map((b, i) => (
              <div key={i} className="rounded-md border border-border p-3">
                <div className="flex items-center gap-2">
                  <span className="flex-1 text-sm font-medium">{BUTTON_LABEL[b.type]}</span>
                  <button
                    type="button"
                    aria-label={`Move button ${i + 1} up`}
                    disabled={i === 0}
                    onClick={() => moveButton(i, -1)}
                    className="grid size-9 place-items-center rounded-md hover:bg-surface-2 disabled:opacity-40"
                  >
                    <ArrowUp aria-hidden className="size-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Move button ${i + 1} down`}
                    disabled={i === draft.buttons.length - 1}
                    onClick={() => moveButton(i, 1)}
                    className="grid size-9 place-items-center rounded-md hover:bg-surface-2 disabled:opacity-40"
                  >
                    <ArrowDown aria-hidden className="size-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove button ${i + 1}`}
                    onClick={() => update({ buttons: draft.buttons.filter((_, j) => j !== i) })}
                    className="grid size-9 place-items-center rounded-md text-danger hover:bg-surface-2"
                  >
                    <Trash2 aria-hidden className="size-4" />
                  </button>
                </div>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  {b.type === 'order_details' ? (
                    <p className="text-sm text-text-muted sm:col-span-2">
                      Meta labels this button “{ORDER_DETAILS_BUTTON_TEXT}”. Send it from the inbox
                      with <strong>Request payment</strong> when the chat window has closed; the
                      customer sees the items and pays inside WhatsApp.
                    </p>
                  ) : b.type === 'copy_code' ? (
                    <div>
                      <label htmlFor={`tpl-button-${i}`} className="block text-sm">
                        Example code
                      </label>
                      <input
                        id={`tpl-button-${i}`}
                        value={b.example}
                        maxLength={20}
                        onChange={(e) => setButton(i, { ...b, example: e.currentTarget.value })}
                        className={input}
                      />
                    </div>
                  ) : (
                    <div>
                      <div className="flex items-end justify-between">
                        <label htmlFor={`tpl-button-${i}`} className="text-sm">
                          Label
                        </label>
                        <Counter value={b.text} max={WA_LIMITS.buttonTextMax} />
                      </div>
                      <input
                        id={`tpl-button-${i}`}
                        value={b.text}
                        onChange={(e) => setButton(i, { ...b, text: e.currentTarget.value })}
                        className={input}
                      />
                    </div>
                  )}
                  {b.type === 'url' ? (
                    <div>
                      <label htmlFor={`tpl-button-${i}-url`} className="block text-sm">
                        Web address
                      </label>
                      <input
                        id={`tpl-button-${i}-url`}
                        value={b.url}
                        placeholder="https://your-store.in/{{1}}"
                        onChange={(e) => setButton(i, { ...b, url: e.currentTarget.value })}
                        className={input + ' font-mono text-xs'}
                      />
                    </div>
                  ) : b.type === 'form' ? (
                    <div>
                      <label htmlFor={`tpl-button-${i}-form`} className="block text-sm">
                        Form
                      </label>
                      <select
                        id={`tpl-button-${i}-form`}
                        value={b.formId}
                        onChange={(e) => {
                          const f = forms.find((x) => x.id === e.currentTarget.value);
                          if (f)
                            setButton(i, {
                              type: 'form',
                              text: b.text || f.cta.slice(0, WA_LIMITS.buttonTextMax),
                              formId: f.id,
                              flowId: f.flowId,
                              ...(f.live ? { live: true } : {}),
                            });
                        }}
                        className={input}
                      >
                        <option value="">Choose a published form…</option>
                        {forms.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                      {!forms.length ? (
                        <p className="mt-1 text-xs text-fg-muted">
                          No published forms yet.{' '}
                          {formsHref ? (
                            <a href={formsHref} className="text-primary underline">
                              Create one on the Forms page
                            </a>
                          ) : null}
                        </p>
                      ) : null}
                    </div>
                  ) : b.type === 'phone' ? (
                    <div>
                      <label htmlFor={`tpl-button-${i}-phone`} className="block text-sm">
                        Phone number
                      </label>
                      <input
                        id={`tpl-button-${i}-phone`}
                        type="tel"
                        value={b.phone}
                        placeholder="+91 98765 43210"
                        onChange={(e) => setButton(i, { ...b, phone: e.currentTarget.value })}
                        className={input}
                      />
                    </div>
                  ) : null}
                </div>
                <FieldIssues issues={issues} field={`button.${i}`} />
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="tpl-add-button" className="text-sm font-medium">
                Add a button
              </label>
              <select
                id="tpl-add-button"
                value=""
                disabled={draft.buttons.length >= WA_LIMITS.buttonsMax || disabled}
                onChange={(e) => {
                  const t = e.currentTarget.value as TemplateButton['type'];
                  const b: TemplateButton =
                    t === 'url'
                      ? { type: 'url', text: '', url: 'https://' }
                      : t === 'phone'
                        ? { type: 'phone', text: 'Call us', phone: '+91' }
                        : t === 'copy_code'
                          ? { type: 'copy_code', example: '' }
                          : t === 'order_details'
                            ? { type: 'order_details' }
                            : t === 'form'
                              ? forms[0]
                                ? {
                                    type: 'form',
                                    text: forms[0].cta.slice(0, WA_LIMITS.buttonTextMax),
                                    formId: forms[0].id,
                                    flowId: forms[0].flowId,
                                    ...(forms[0].live ? { live: true } : {}),
                                  }
                                : { type: 'form', text: 'Open form', formId: '', flowId: '' }
                              : { type: 'quick_reply', text: '' };
                  update({ buttons: [...draft.buttons, b] });
                }}
                className="min-h-11 rounded-md border border-border-input bg-bg px-3"
              >
                <option value="">Choose type…</option>
                {(Object.keys(BUTTON_LABEL) as TemplateButton['type'][]).map((t) => (
                  <option key={t} value={t}>
                    {BUTTON_LABEL[t]}
                  </option>
                ))}
              </select>
              {draft.buttons.length >= WA_LIMITS.buttonsMax ? (
                <span className="text-xs text-fg-muted">
                  Maximum {WA_LIMITS.buttonsMax} buttons.
                </span>
              ) : null}
            </div>
            <FieldIssues issues={issues} field="buttons" />
          </fieldset>
        ) : null}

        {slots.length ? (
          <fieldset
            className="space-y-4 rounded-lg border border-border bg-surface p-5"
            disabled={disabled}
          >
            <legend className="px-1 text-h4 font-semibold">Variables</legend>
            <p className="text-sm text-fg-muted">
              Meta reviews the template with the samples. When sending, each variable is filled from
              the field you choose.
            </p>
            {slots.map(({ slot, label }) => {
              const v = draft.variables[slot] ?? { sample: '' };
              const id = `tpl-var-${slot.replace(/\./g, '-')}`;
              return (
                <div
                  key={slot}
                  className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-3"
                >
                  <p className="text-sm font-medium sm:col-span-3">{label}</p>
                  <div>
                    <label htmlFor={id} className="block text-sm">
                      Sample
                    </label>
                    <input
                      id={id}
                      value={v.sample}
                      onChange={(e) => setVar(slot, { sample: e.currentTarget.value })}
                      className={input}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${id}-binding`} className="block text-sm">
                      Filled from
                    </label>
                    <select
                      id={`${id}-binding`}
                      value={v.binding ?? ''}
                      onChange={(e) =>
                        setVar(slot, { binding: (e.currentTarget.value || undefined) as never })
                      }
                      className={input}
                    >
                      <option value="">Choose…</option>
                      {[...new Set(BINDING_SOURCES.map((b) => b.group))].map((g) => (
                        <optgroup key={g} label={g}>
                          {BINDING_SOURCES.filter((b) => b.group === g).map((b) => (
                            <option key={b.value} value={b.value}>
                              {b.label}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={`${id}-fallback`} className="block text-sm">
                      {v.binding === 'static' ? 'Fixed text' : 'If empty, use'}
                    </label>
                    <input
                      id={`${id}-fallback`}
                      value={v.fallback ?? ''}
                      onChange={(e) => setVar(slot, { fallback: e.currentTarget.value })}
                      className={input}
                    />
                  </div>
                  {v.binding === 'link.tracked' && slot.startsWith('button.') ? (
                    <div className="text-sm text-fg-muted sm:col-span-3">
                      Each message gets its own short link that opens the page you choose in the
                      campaign, so clicks and orders can be counted.{' '}
                      {linkBase ? (
                        <button
                          type="button"
                          className="font-medium text-primary hover:underline"
                          onClick={() => {
                            const i = Number(slot.split('.')[1]);
                            const b = draft.buttons[i];
                            if (b?.type === 'url')
                              setButton(i, { ...b, url: `${linkBase}/l/{{1}}` });
                          }}
                        >
                          Set the button link to {linkBase}/l/{'{{1}}'}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="sm:col-span-3">
                    <FieldIssues issues={issues} field={`variable.${slot}`} />
                  </div>
                </div>
              );
            })}
          </fieldset>
        ) : null}
      </div>

      <aside className="space-y-4 lg:sticky lg:top-20 lg:self-start">
        <div className="flex flex-wrap gap-2 text-sm" role="group" aria-label="Preview options">
          <button
            type="button"
            aria-pressed={mode === 'samples'}
            onClick={() => setMode(mode === 'samples' ? 'names' : 'samples')}
            className="min-h-9 rounded-md border border-border-input px-3 hover:bg-surface-2"
          >
            {mode === 'samples' ? 'Showing samples' : 'Showing {{n}}'}
          </button>
          <button
            type="button"
            aria-pressed={theme === 'dark'}
            onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            className="min-h-9 rounded-md border border-border-input px-3 hover:bg-surface-2"
          >
            {theme === 'light' ? 'Light chat' : 'Dark chat'}
          </button>
        </div>
        <WhatsAppPreview
          draft={draft}
          mode={mode}
          theme={theme}
          businessName={businessName}
          {...(mediaBase ? { mediaBase } : {})}
        />

        <section
          aria-labelledby="checks-title"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="checks-title" className="flex items-center gap-2 font-semibold">
            {errors ? (
              <CircleAlert aria-hidden className="size-4 text-danger" />
            ) : (
              <CircleCheck aria-hidden className="size-4 text-success" />
            )}
            {errors
              ? `${errors} to fix before submitting`
              : warnings
                ? 'Ready, with suggestions'
                : 'Ready to submit'}
          </h2>
          {issues.length ? (
            <ul className="mt-2 space-y-1.5">
              {issues.map((i) => {
                const s = ISSUE_STYLE[i.severity];
                return (
                  <li key={`${i.field}-${i.code}`}>
                    <button
                      type="button"
                      onClick={() => document.getElementById(fieldId(i.field))?.focus()}
                      className={`flex gap-1.5 text-left text-xs hover:underline ${s.className}`}
                    >
                      <s.icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                      <span>
                        <span className="font-semibold">{s.word}:</span> {i.message}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>

        {editable ? (
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onSave}
                disabled={pending || !dirty}
                className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
              >
                {pending ? 'Saving…' : dirty ? 'Save draft' : 'Saved'}
              </button>
              <span
                role="status"
                className={`text-sm ${status?.tone === 'error' ? 'text-danger' : 'text-success'}`}
              >
                {status?.text ??
                  (dirty ? <span className="text-fg-muted">Unsaved changes</span> : null)}
              </span>
            </div>
            <p className="text-xs text-fg-subtle">
              Save, then use “Submit for approval” at the top of the page.
            </p>
          </div>
        ) : (
          <p className="text-sm text-fg-muted">
            You can view templates. Owners, admins and marketers can edit them.
          </p>
        )}
      </aside>
    </div>
  );
}
