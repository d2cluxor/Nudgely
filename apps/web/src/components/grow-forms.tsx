'use client';

import { startTransition, useActionState, useState } from 'react';
import { Download, Link2, MessageCircle, QrCode, Users, X } from 'lucide-react';
import { defaultEntryMessage, isExplicitOptIn, ENTRY_LIMITS, type EntryKind } from '@nudgely/core';
import type { GrowFormState } from '@/app/grow-actions';
import { CopyField } from '@/components/channel-forms';

type Action = (prev: GrowFormState, form: FormData) => Promise<GrowFormState>;

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const label = 'block text-sm font-medium';

const KIND_LABEL: Record<EntryKind, string> = {
  link: 'Link (Instagram bio, ads, emails)',
  qr: 'QR code (packaging, inserts, store counter)',
  widget: 'Website chat button',
};

function Notice({ state }: { state: GrowFormState }) {
  if (state.error)
    return (
      <p role="alert" className="text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok)
    return (
      <p role="status" className="text-sm text-success">
        Saved.
      </p>
    );
  return null;
}

/** How the customer's first message looks on their phone, before they tap send. */
function PhonePreview({ brand, text }: { brand: string; text: string }) {
  return (
    <div
      className="self-start overflow-hidden rounded-xl border border-border shadow-sm"
      aria-label="Preview"
    >
      <div className="flex items-center gap-2 bg-wa-header px-3 py-2 text-white">
        <span className="flex size-8 items-center justify-center rounded-full bg-white/20 text-sm font-semibold">
          {brand.slice(0, 1).toUpperCase() || 'B'}
        </span>
        <span className="text-sm font-semibold">{brand || 'Your brand'}</span>
      </div>
      <div className="wa-wall min-h-40 p-3">
        <p className="mx-auto mb-3 w-fit rounded-md bg-white/90 px-2 py-0.5 text-[11px] text-fg-muted">
          The customer taps send
        </p>
        <div className="ml-auto max-w-[85%] rounded-lg rounded-tr-none bg-wa-out px-2.5 py-1.5 text-sm text-fg shadow-xs">
          {text}
          <span className="mt-0.5 block text-right text-[10px] text-fg-subtle">now</span>
        </div>
      </div>
    </div>
  );
}

export function NewEntryPointForm({
  action,
  brand,
  numbers,
}: {
  action: Action;
  brand: string;
  numbers: Array<{ id: string; name: string; phone: string | null; sandbox: boolean }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  // A new key after each create starts the form afresh (message back to the default).
  return (
    <NewEntryFields
      key={state.createdId ?? 'new'}
      state={state}
      formAction={formAction}
      pending={pending}
      brand={brand}
      numbers={numbers}
    />
  );
}

function NewEntryFields({
  state,
  formAction,
  pending,
  brand,
  numbers,
}: {
  state: GrowFormState;
  formAction: (form: FormData) => void;
  pending: boolean;
  brand: string;
  numbers: Array<{ id: string; name: string; phone: string | null; sandbox: boolean }>;
}) {
  const [subscribes, setSubscribes] = useState(true);
  const [message, setMessage] = useState(defaultEntryMessage(brand, true));
  const [touched, setTouched] = useState(false);
  const [code, setCode] = useState('');
  const weak = subscribes && !isExplicitOptIn(message);

  if (!numbers.length)
    return (
      <p className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
        Connect a WhatsApp number first (Settings → Channels). You can use the test number to try
        this out.
      </p>
    );

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          startTransition(() => formAction(data));
        }}
        className="space-y-4 rounded-lg border border-border bg-surface p-4"
        data-testid="new-entry-point"
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="ep-name" className={label}>
              Name
            </label>
            <input
              id="ep-name"
              name="name"
              required
              maxLength={ENTRY_LIMITS.name}
              placeholder="Instagram bio"
              className={input}
            />
          </div>
          <div>
            <label htmlFor="ep-kind" className={label}>
              Where you will use it
            </label>
            <select id="ep-kind" name="kind" defaultValue="link" className={input}>
              {(Object.keys(KIND_LABEL) as EntryKind[]).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
          </div>
        </div>
        {numbers.length > 1 ? (
          <div>
            <label htmlFor="ep-number" className={label}>
              WhatsApp number
            </label>
            <select id="ep-number" name="channelAccountId" className={input}>
              {numbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} {n.phone ? `(${n.phone})` : ''}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <input type="hidden" name="channelAccountId" value={numbers[0]!.id} />
        )}
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            name="subscribes"
            checked={subscribes}
            onChange={(e) => {
              setSubscribes(e.target.checked);
              if (!touched) setMessage(defaultEntryMessage(brand, e.target.checked));
            }}
            className="mt-1 size-4"
          />
          <span>
            <span className="text-sm font-medium">Subscribe people to WhatsApp offers</span>
            <span className="block text-sm text-fg-muted">
              When the customer sends the message, they are opted in to marketing, with their own
              message kept as proof. Only if the message they send asks for offers or updates.
            </span>
          </span>
        </label>
        <div>
          <div className="flex items-baseline justify-between">
            <label htmlFor="ep-message" className={label}>
              The message the customer sends
            </label>
            <span className="text-xs text-fg-subtle">
              {message.length}/{ENTRY_LIMITS.message}
            </span>
          </div>
          <textarea
            id="ep-message"
            name="message"
            rows={2}
            required
            maxLength={ENTRY_LIMITS.message}
            value={message}
            onChange={(e) => {
              setTouched(true);
              setMessage(e.target.value);
            }}
            className={`${input} py-2`}
          />
          {weak ? (
            <p className="mt-1 text-xs text-warning">
              Say what they sign up for, for example “Please send me offers and updates on
              WhatsApp”.
            </p>
          ) : (
            <p className="mt-1 text-xs text-fg-subtle">
              A short reference like “(ref: IG)” is added at the end, so you know where each chat
              came from.
            </p>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="ep-tag" className={label}>
              Tag new contacts <span className="font-normal text-fg-subtle">(optional)</span>
            </label>
            <input
              id="ep-tag"
              name="tag"
              maxLength={ENTRY_LIMITS.tag}
              placeholder="instagram"
              className={input}
            />
          </div>
          <div>
            <label htmlFor="ep-code" className={label}>
              Reference code <span className="font-normal text-fg-subtle">(optional)</span>
            </label>
            <input
              id="ep-code"
              name="code"
              value={code}
              onChange={(e) =>
                setCode(
                  e.target.value
                    .toUpperCase()
                    .replace(/[^A-Z0-9]/g, '')
                    .slice(0, 12),
                )
              }
              placeholder="Made from the name"
              className={`${input} font-mono uppercase`}
            />
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={pending}
            className="inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
          >
            <Link2 aria-hidden className="size-4" />
            {pending ? 'Creating…' : 'Create link and QR code'}
          </button>
          <Notice state={state} />
        </div>
      </form>
      <PhonePreview brand={brand} text={`${message} (ref: ${code || 'CODE'})`} />
    </div>
  );
}

export interface EntryCardData {
  id: string;
  code: string;
  name: string;
  kind: EntryKind;
  message: string;
  subscribes: boolean;
  tag: string | null;
  archived: boolean;
  link: string | null;
  prefill: string;
  number: { name: string; sandbox: boolean };
  stats: { chats: number; newContacts: number; optIns: number };
}

export function EntryPointCard({
  entry,
  qrBase,
  action,
  canEdit,
}: {
  entry: EntryCardData;
  qrBase: string;
  action: Action;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [editing, setEditing] = useState(false);
  return (
    <li
      className={`rounded-lg border border-border bg-surface p-4 ${entry.archived ? 'opacity-60' : ''}`}
      data-testid="entry-point"
      data-code={entry.code}
    >
      <div className="flex flex-wrap items-start gap-4">
        {entry.link && !entry.archived ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`${qrBase}?format=svg`}
            alt={`QR code for ${entry.name}`}
            className="size-28 shrink-0 rounded-md border border-border bg-white p-1"
          />
        ) : (
          <span className="flex size-28 shrink-0 items-center justify-center rounded-md border border-dashed border-border text-fg-subtle">
            <QrCode aria-hidden className="size-8" />
          </span>
        )}
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{entry.name}</h3>
            <code className="rounded bg-surface-2 px-1.5 text-xs">{entry.code}</code>
            {entry.subscribes ? (
              <span className="rounded-full bg-success-bg px-2 text-xs font-medium text-success">
                Subscribes
              </span>
            ) : null}
            {entry.tag ? (
              <span className="rounded-full bg-surface-2 px-2 text-xs">#{entry.tag}</span>
            ) : null}
            {entry.archived ? (
              <span className="rounded-full bg-surface-2 px-2 text-xs">Archived</span>
            ) : null}
            {entry.number.sandbox ? (
              <span className="rounded-full bg-warning-bg px-2 text-xs text-warning">
                Test number
              </span>
            ) : null}
          </div>
          <p className="text-sm text-fg-muted">“{entry.prefill}”</p>
          <dl className="flex flex-wrap gap-4 text-sm" data-testid="entry-stats">
            <div className="flex items-center gap-1">
              <MessageCircle aria-hidden className="size-4 text-fg-subtle" />
              <dt className="sr-only">Chats</dt>
              <dd>
                <b>{entry.stats.chats}</b> {entry.stats.chats === 1 ? 'chat' : 'chats'}
              </dd>
            </div>
            <div className="flex items-center gap-1">
              <Users aria-hidden className="size-4 text-fg-subtle" />
              <dt className="sr-only">New contacts</dt>
              <dd>
                <b>{entry.stats.newContacts}</b> new{' '}
                {entry.stats.newContacts === 1 ? 'contact' : 'contacts'}
              </dd>
            </div>
            <div className="flex items-center gap-1">
              <dt className="sr-only">Opt-ins</dt>
              <dd>
                <b>{entry.stats.optIns}</b> subscribed
              </dd>
            </div>
          </dl>
        </div>
      </div>
      {entry.link && !entry.archived ? (
        <div className="mt-3 space-y-2">
          <CopyField label="Link" value={entry.link} testId="entry-link" />
          <div className="flex flex-wrap gap-2">
            <a
              href={`${qrBase}?format=png&download=1`}
              className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
            >
              <Download aria-hidden className="size-4" /> QR code (PNG)
            </a>
            <a
              href={`${qrBase}?format=svg&download=1`}
              className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
            >
              <Download aria-hidden className="size-4" /> QR code for print (SVG)
            </a>
            {canEdit ? (
              <button
                type="button"
                onClick={() => setEditing((x) => !x)}
                className="inline-flex min-h-9 items-center rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
              >
                {editing ? 'Close' : 'Edit'}
              </button>
            ) : null}
          </div>
        </div>
      ) : canEdit ? (
        <button
          type="button"
          onClick={() => setEditing((x) => !x)}
          className="mt-3 inline-flex min-h-9 items-center rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
        >
          {editing ? 'Close' : 'Edit'}
        </button>
      ) : null}
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            startTransition(() => formAction(data));
          }}
          className="mt-4 space-y-3 border-t border-border pt-4"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor={`n-${entry.id}`}>
                Name
              </label>
              <input id={`n-${entry.id}`} name="name" defaultValue={entry.name} className={input} />
            </div>
            <div>
              <label className={label} htmlFor={`k-${entry.id}`}>
                Where you use it
              </label>
              <select id={`k-${entry.id}`} name="kind" defaultValue={entry.kind} className={input}>
                {(Object.keys(KIND_LABEL) as EntryKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className={label} htmlFor={`m-${entry.id}`}>
              Message
            </label>
            <textarea
              id={`m-${entry.id}`}
              name="message"
              rows={2}
              defaultValue={entry.message}
              className={`${input} py-2`}
            />
            <p className="mt-1 text-xs text-fg-subtle">
              QR codes you already printed keep the old text, but still count here: the reference
              code never changes.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor={`t-${entry.id}`}>
                Tag
              </label>
              <input
                id={`t-${entry.id}`}
                name="tag"
                defaultValue={entry.tag ?? ''}
                className={input}
              />
            </div>
            <div className="flex flex-col justify-end gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="subscribes"
                  defaultChecked={entry.subscribes}
                  className="size-4"
                />{' '}
                Subscribes people
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="archived"
                  defaultChecked={entry.archived}
                  className="size-4"
                />{' '}
                Archived (stops tagging and subscribing)
              </label>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={pending}
              className="inline-flex min-h-9 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Saving…' : 'Save'}
            </button>
            <Notice state={state} />
          </div>
        </form>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Website chat button
// ---------------------------------------------------------------------------

export interface WidgetFormData {
  enabled: boolean;
  entryPointId: string | null;
  greeting: string;
  buttonLabel: string;
  color: string;
  position: 'left' | 'right';
  popupEnabled: boolean;
  popupDelaySeconds: number;
  popupTitle: string;
  popupText: string;
  token: string | null;
  options: Array<{ id: string; name: string; code: string; subscribes: boolean }>;
}

export function WidgetForm({
  action,
  initial,
  snippet,
  brand,
  canEdit,
}: {
  action: Action;
  initial: WidgetFormData;
  snippet: string | null;
  brand: string;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [w, setW] = useState(initial);
  const set = (patch: Partial<WidgetFormData>) => setW((x) => ({ ...x, ...patch }));
  const [popupOpen, setPopupOpen] = useState(true);
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          startTransition(() => formAction(data));
        }}
        className="space-y-4 rounded-lg border border-border bg-surface p-4"
        data-testid="widget-form"
      >
        <fieldset disabled={!canEdit} className="space-y-4">
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              name="enabled"
              checked={w.enabled}
              onChange={(e) => set({ enabled: e.target.checked })}
              className="mt-1 size-4"
            />
            <span>
              <span className="text-sm font-semibold">Show the WhatsApp button on my website</span>
              <span className="block text-sm text-fg-muted">
                A round button in the corner opens a chat with your number. Works on Shopify and any
                other site.
              </span>
            </span>
          </label>
          <div>
            <label htmlFor="w-entry" className={label}>
              Which link it opens
            </label>
            <select
              id="w-entry"
              name="entryPointId"
              value={w.entryPointId ?? ''}
              onChange={(e) => set({ entryPointId: e.target.value || null })}
              className={input}
            >
              <option value="">Choose…</option>
              {w.options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name} ({o.code}){o.subscribes ? ' · subscribes' : ''}
                </option>
              ))}
            </select>
            {!w.options.length ? (
              <p className="mt-1 text-xs text-fg-subtle">
                Create a link above first (choose “Website chat button”).
              </p>
            ) : null}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="w-label" className={label}>
                Button text
              </label>
              <input
                id="w-label"
                name="buttonLabel"
                maxLength={30}
                value={w.buttonLabel}
                onChange={(e) => set({ buttonLabel: e.target.value })}
                className={input}
              />
            </div>
            <div className="flex gap-4">
              <div>
                <label htmlFor="w-color" className={label}>
                  Colour
                </label>
                <input
                  id="w-color"
                  type="color"
                  name="color"
                  value={w.color}
                  onChange={(e) => set({ color: e.target.value })}
                  className="mt-1 block h-10 w-16 rounded-md border border-border-input bg-bg"
                />
              </div>
              <div className="flex-1">
                <label htmlFor="w-pos" className={label}>
                  Corner
                </label>
                <select
                  id="w-pos"
                  name="position"
                  value={w.position}
                  onChange={(e) => set({ position: e.target.value === 'left' ? 'left' : 'right' })}
                  className={input}
                >
                  <option value="right">Bottom right</option>
                  <option value="left">Bottom left</option>
                </select>
              </div>
            </div>
          </div>
          <div>
            <label htmlFor="w-greeting" className={label}>
              Greeting above the button
            </label>
            <input
              id="w-greeting"
              name="greeting"
              maxLength={200}
              value={w.greeting}
              onChange={(e) => set({ greeting: e.target.value })}
              className={input}
            />
          </div>
          <div className="rounded-md border border-border p-3">
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                name="popupEnabled"
                checked={w.popupEnabled}
                onChange={(e) => set({ popupEnabled: e.target.checked })}
                className="mt-1 size-4"
              />
              <span>
                <span className="text-sm font-medium">
                  Pop-up asking visitors to get offers on WhatsApp
                </span>
                <span className="block text-sm text-fg-muted">
                  Shows once per visitor after a delay. “Yes” opens WhatsApp with the message;
                  nothing is collected on your site.
                </span>
              </span>
            </label>
            {w.popupEnabled ? (
              <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_120px]">
                <div>
                  <label htmlFor="w-ptitle" className={label}>
                    Title
                  </label>
                  <input
                    id="w-ptitle"
                    name="popupTitle"
                    maxLength={60}
                    value={w.popupTitle}
                    onChange={(e) => set({ popupTitle: e.target.value })}
                    className={input}
                  />
                </div>
                <div>
                  <label htmlFor="w-pdelay" className={label}>
                    After (seconds)
                  </label>
                  <input
                    id="w-pdelay"
                    name="popupDelaySeconds"
                    type="number"
                    min={2}
                    max={120}
                    value={w.popupDelaySeconds}
                    onChange={(e) => set({ popupDelaySeconds: Number(e.target.value) })}
                    className={input}
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="w-ptext" className={label}>
                    Text
                  </label>
                  <input
                    id="w-ptext"
                    name="popupText"
                    maxLength={200}
                    value={w.popupText}
                    onChange={(e) => set({ popupText: e.target.value })}
                    className={input}
                  />
                </div>
              </div>
            ) : (
              <>
                <input type="hidden" name="popupTitle" value={w.popupTitle} />
                <input type="hidden" name="popupText" value={w.popupText} />
                <input type="hidden" name="popupDelaySeconds" value={w.popupDelaySeconds} />
              </>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={pending}
              className="inline-flex min-h-10 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Saving…' : 'Save button'}
            </button>
            <Notice state={state} />
          </div>
        </fieldset>
        {snippet ? (
          <div className="border-t border-border pt-4">
            <CopyField
              label="Paste before </body> on your website"
              value={snippet}
              testId="widget-snippet"
            />
            <p className="mt-1 text-xs text-fg-subtle">
              Shopify: Online Store → Themes → Edit code → theme.liquid. Changes here show on your
              site within a few minutes, no need to paste again.
            </p>
          </div>
        ) : null}
      </form>
      {/* Preview of the corner of a web page. */}
      <div
        className="relative h-96 overflow-hidden rounded-xl border border-border bg-gradient-to-b from-surface-2 to-bg"
        aria-label="Website preview"
        data-testid="widget-preview"
      >
        <div className="space-y-2 p-4" aria-hidden>
          <div className="h-3 w-24 rounded bg-border" />
          <div className="h-20 rounded bg-border/60" />
          <div className="h-3 w-40 rounded bg-border" />
          <div className="h-3 w-32 rounded bg-border" />
        </div>
        {w.popupEnabled && popupOpen ? (
          <div className="absolute inset-x-4 top-16 rounded-xl bg-white p-4 shadow-lg">
            <button
              type="button"
              aria-label="Close pop-up preview"
              onClick={() => setPopupOpen(false)}
              className="absolute right-2 top-2 text-fg-subtle"
            >
              <X className="size-4" />
            </button>
            <p className="pr-4 font-semibold">{w.popupTitle || 'Title'}</p>
            <p className="mt-1 text-sm text-fg-muted">{w.popupText}</p>
            <span
              className="mt-3 inline-flex min-h-9 items-center rounded-full px-4 text-sm font-semibold text-white"
              style={{ background: w.color }}
            >
              Yes, open WhatsApp
            </span>
          </div>
        ) : null}
        <div
          className={`absolute bottom-4 flex flex-col gap-2 ${w.position === 'left' ? 'left-4 items-start' : 'right-4 items-end'}`}
        >
          {w.greeting ? (
            <p className="max-w-56 rounded-lg bg-white px-3 py-2 text-xs shadow-md">
              <b className="block">{brand}</b>
              {w.greeting}
            </p>
          ) : null}
          <span
            className="inline-flex min-h-12 items-center gap-2 rounded-full px-4 text-sm font-semibold text-white shadow-lg"
            style={{ background: w.color }}
          >
            <MessageCircle aria-hidden className="size-5" />
            {w.buttonLabel}
          </span>
        </div>
      </div>
    </div>
  );
}
