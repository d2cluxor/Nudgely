'use client';

import { startTransition, useActionState, useState } from 'react';
import { Download, Pause, Play, Trash2 } from 'lucide-react';
import { SHORT_LINK_LIMITS, type ShortLinkKind, type ShortLinkUtm } from '@nudgely/core';
import type { ShortLinkFormState } from '@/app/short-link-actions';

type Action = (prev: ShortLinkFormState, form: FormData) => Promise<ShortLinkFormState>;

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const label = 'block text-sm font-medium';
const button =
  'inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-60';
const ghost =
  'inline-flex min-h-10 items-center gap-2 rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-60';

function Notice({ state, saved = 'Saved.' }: { state: ShortLinkFormState; saved?: string }) {
  if (state.error)
    return (
      <p role="alert" className="text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok)
    return (
      <p role="status" className="text-sm text-success">
        {saved}
      </p>
    );
  return null;
}

export interface LinkFormInitial {
  name: string;
  kind: ShortLinkKind;
  targetUrl: string;
  waText: string | null;
  channelAccountId: string | null;
  entryPointId: string | null;
  utm: ShortLinkUtm;
  expiresOn: string;
}

const KIND_LABEL: Record<ShortLinkKind, string> = {
  url: 'A web page (https)',
  whatsapp: 'A WhatsApp chat with you',
  optin: 'One of your opt-in links (Get subscribers)',
};

/** Create (with an ending) or edit a short link. */
export function ShortLinkForm({
  action,
  numbers,
  optins,
  linkBase,
  initial,
  submitLabel,
}: {
  action: Action;
  numbers: Array<{ id: string; name: string; phone: string }>;
  optins: Array<{ id: string; name: string; code: string }>;
  /** Shown before the ending field on create; omitted on edit (the ending cannot change). */
  linkBase?: string;
  initial?: LinkFormInitial;
  submitLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [kind, setKind] = useState<ShortLinkKind>(initial?.kind ?? 'url');
  const creating = linkBase !== undefined;
  return (
    <form
      key={creating ? (state.createdId ?? 'new') : 'edit'}
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startTransition(() => formAction(data));
      }}
      className="space-y-4 rounded-lg border border-border bg-surface p-4"
      data-testid={creating ? 'new-short-link' : 'edit-short-link'}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="sl-name" className={label}>
            Name
          </label>
          <input
            id="sl-name"
            name="name"
            required
            maxLength={SHORT_LINK_LIMITS.name}
            defaultValue={initial?.name}
            placeholder="Diwali store poster"
            className={input}
          />
        </div>
        <div>
          <label htmlFor="sl-kind" className={label}>
            The link opens
          </label>
          <select
            id="sl-kind"
            name="kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as ShortLinkKind)}
            className={input}
          >
            {(Object.keys(KIND_LABEL) as ShortLinkKind[]).map((k) => (
              <option
                key={k}
                value={k}
                disabled={
                  (k === 'whatsapp' && !numbers.length) || (k === 'optin' && !optins.length)
                }
              >
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {kind === 'url' ? (
        <div>
          <label htmlFor="sl-url" className={label}>
            Web address
          </label>
          <input
            id="sl-url"
            name="url"
            type="url"
            required
            maxLength={SHORT_LINK_LIMITS.url}
            defaultValue={initial?.kind === 'url' ? initial.targetUrl : ''}
            placeholder="https://yourstore.com/collections/diwali"
            className={input}
          />
        </div>
      ) : null}
      {kind === 'whatsapp' ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="sl-number" className={label}>
              WhatsApp number
            </label>
            <select
              id="sl-number"
              name="channelAccountId"
              defaultValue={initial?.channelAccountId ?? numbers[0]?.id}
              className={input}
            >
              {numbers.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.phone})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sl-watext" className={label}>
              Message ready to send (optional)
            </label>
            <input
              id="sl-watext"
              name="waText"
              maxLength={SHORT_LINK_LIMITS.waText}
              defaultValue={initial?.waText ?? ''}
              placeholder="Hi! I saw your Diwali poster"
              className={input}
            />
          </div>
        </div>
      ) : null}
      {kind === 'optin' ? (
        <div>
          <label htmlFor="sl-optin" className={label}>
            Opt-in link
          </label>
          <select
            id="sl-optin"
            name="entryPointId"
            defaultValue={initial?.entryPointId ?? optins[0]?.id}
            className={input}
          >
            {optins.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} (ref: {o.code})
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-fg-muted">
            Scans open the same WhatsApp message, so opt-ins and tags still work, and you also get
            scan counts.
          </p>
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        {creating ? (
          <div>
            <label htmlFor="sl-slug" className={label}>
              Custom ending (optional)
            </label>
            <div className="mt-1 flex items-center gap-1 text-sm">
              <span className="shrink-0 text-fg-muted">
                {linkBase.replace(/^https?:\/\//, '')}/
              </span>
              <input
                id="sl-slug"
                name="slug"
                maxLength={SHORT_LINK_LIMITS.slugMax}
                pattern="[a-z0-9\-]{3,40}"
                placeholder="diwali"
                className={input.replace('mt-1 ', '')}
                aria-describedby="sl-slug-help"
              />
            </div>
            <p id="sl-slug-help" className="mt-1 text-xs text-fg-muted">
              3–40 lowercase letters, digits and hyphens. Leave empty for a random one. It cannot be
              changed later, because it may be printed.
            </p>
          </div>
        ) : null}
        <div>
          <label htmlFor="sl-expires" className={label}>
            Stops working after (optional)
          </label>
          <input
            id="sl-expires"
            name="expiresOn"
            type="date"
            defaultValue={initial?.expiresOn ?? ''}
            className={input}
          />
        </div>
      </div>

      {kind === 'url' ? (
        <details className="rounded-md border border-border p-3" open={hasUtm(initial?.utm)}>
          <summary className="cursor-pointer text-sm font-medium">
            UTM tracking for Google Analytics and Shopify (optional)
          </summary>
          <p className="mt-2 text-xs text-fg-muted">
            Added to the web address automatically. Any UTM already in the address is kept.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            {(
              [
                ['utmSource', 'source', 'poster'],
                ['utmMedium', 'medium', 'offline'],
                ['utmCampaign', 'campaign', 'diwali-2026'],
                ['utmTerm', 'term', ''],
                ['utmContent', 'content', 'a4'],
              ] as const
            ).map(([name, key, ph]) => (
              <div key={name}>
                <label htmlFor={`sl-${name}`} className="block text-xs font-medium">
                  utm_{key}
                </label>
                <input
                  id={`sl-${name}`}
                  name={name}
                  maxLength={SHORT_LINK_LIMITS.utmValue}
                  defaultValue={initial?.utm[key] ?? ''}
                  placeholder={ph}
                  className={input}
                />
              </div>
            ))}
          </div>
        </details>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={button}>
          {pending ? 'Saving…' : submitLabel}
        </button>
        <Notice state={state} saved={creating ? 'Link created.' : 'Saved.'} />
      </div>
    </form>
  );
}

const hasUtm = (u?: ShortLinkUtm) => !!u && Object.values(u).some(Boolean);

export function PauseButton({
  action,
  paused,
}: {
  action: () => Promise<ShortLinkFormState>;
  paused: boolean;
}) {
  const [state, setState] = useState<ShortLinkFormState>({});
  const [pending, setPending] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={pending}
        className={ghost}
        onClick={async () => {
          setPending(true);
          setState(await action());
          setPending(false);
        }}
      >
        {paused ? (
          <Play aria-hidden className="size-4" />
        ) : (
          <Pause aria-hidden className="size-4" />
        )}
        {paused ? 'Resume link' : 'Pause link'}
      </button>
      {state.error ? (
        <span role="alert" className="text-sm text-danger">
          {state.error}
        </span>
      ) : null}
    </div>
  );
}

export function DeleteLinkForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="sl-confirm" className="block text-xs font-medium">
          Type <strong>delete</strong> to confirm
        </label>
        <input id="sl-confirm" name="confirm" autoComplete="off" className={input} />
      </div>
      <button type="submit" disabled={pending} className={`${ghost} text-danger`}>
        <Trash2 aria-hidden className="size-4" /> Delete link
      </button>
      <Notice state={state} />
    </form>
  );
}

const SIZES = [
  ['a4', 'A4 poster'],
  ['a5', 'A5 flyer'],
  ['a6', 'A6 table card'],
  ['sticker', 'Square sticker, 80 mm'],
] as const;

/** Pick a size and texts, preview, and download the poster or the code. */
export function PosterBuilder({
  base,
  headline: initialHeadline,
  subtext: initialSubtext,
}: {
  /** /w/<brand>/links/<id>/poster */
  base: string;
  headline: string;
  subtext: string;
}) {
  const [size, setSize] = useState<string>('a4');
  const [headline, setHeadline] = useState(initialHeadline);
  const [subtext, setSubtext] = useState(initialSubtext);
  const [src, setSrc] = useState('poster');
  const q = (format: string, download = false) => {
    const p = new URLSearchParams({ size, format, src, headline, subtext });
    if (download) p.set('download', '1');
    return `${base}?${p}`;
  };
  // The preview follows the inputs only when asked, so typing does not render a PNG per key.
  const [preview, setPreview] = useState(q('png'));
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_280px]" data-testid="poster-builder">
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="pb-size" className={label}>
              Size
            </label>
            <select
              id="pb-size"
              value={size}
              onChange={(e) => setSize(e.target.value)}
              className={input}
            >
              {SIZES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="pb-src" className={label}>
              Label for scans in the stats
            </label>
            <input
              id="pb-src"
              value={src}
              maxLength={24}
              pattern="[a-z0-9\-]{1,24}"
              onChange={(e) => setSrc(e.target.value.toLowerCase())}
              className={input}
            />
          </div>
        </div>
        <div>
          <label htmlFor="pb-headline" className={label}>
            Headline
          </label>
          <input
            id="pb-headline"
            value={headline}
            maxLength={60}
            onChange={(e) => setHeadline(e.target.value)}
            className={input}
          />
        </div>
        <div>
          <label htmlFor="pb-subtext" className={label}>
            Short text
          </label>
          <input
            id="pb-subtext"
            value={subtext}
            maxLength={120}
            onChange={(e) => setSubtext(e.target.value)}
            className={input}
          />
        </div>
        <p className="text-xs text-fg-muted">
          Each scan opens the short link with ?src={src || 'poster'}, so it shows as its own line in
          the stats. Use a different label per place (for example counter, packaging).
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ghost} onClick={() => setPreview(q('png'))}>
            Update preview
          </button>
          <a href={q('pdf', true)} className={button}>
            <Download aria-hidden className="size-4" /> PDF for printing
          </a>
          <a href={q('png', true)} className={ghost}>
            <Download aria-hidden className="size-4" /> PNG
          </a>
          <a href={q('qr-png', true)} className={ghost}>
            <Download aria-hidden className="size-4" /> QR code only (PNG)
          </a>
          <a href={q('qr-svg', true)} className={ghost}>
            <Download aria-hidden className="size-4" /> QR code only (SVG)
          </a>
        </div>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element -- generated per request, private */}
      <img
        src={preview}
        alt="Poster preview"
        className="w-full rounded-md border border-border bg-white shadow-sm"
      />
    </div>
  );
}

export function PosterKitForm({
  action,
  logoAction,
  initial,
  logoUrl,
  canEdit,
}: {
  action: Action;
  logoAction: Action;
  initial: { color: string; headline: string; subtext: string };
  /** null when no logo is stored */
  logoUrl: string | null;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [logoState, logoFormAction, logoPending] = useActionState(logoAction, {});
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <form
        action={formAction}
        className="space-y-3 rounded-lg border border-border bg-surface p-4"
      >
        <fieldset disabled={!canEdit} className="space-y-3">
          <div className="grid grid-cols-[auto_1fr] items-end gap-3">
            <div>
              <label htmlFor="pk-color" className={label}>
                Brand colour
              </label>
              <input
                id="pk-color"
                name="color"
                type="color"
                defaultValue={initial.color}
                className="mt-1 h-10 w-16 rounded-md border border-border-input"
              />
            </div>
            <div>
              <label htmlFor="pk-headline" className={label}>
                Default headline
              </label>
              <input
                id="pk-headline"
                name="headline"
                maxLength={60}
                defaultValue={initial.headline}
                className={input}
              />
            </div>
          </div>
          <div>
            <label htmlFor="pk-subtext" className={label}>
              Default short text
            </label>
            <input
              id="pk-subtext"
              name="subtext"
              maxLength={120}
              defaultValue={initial.subtext}
              className={input}
            />
          </div>
          {canEdit ? (
            <div className="flex items-center gap-3">
              <button type="submit" disabled={pending} className={button}>
                Save
              </button>
              <Notice state={state} />
            </div>
          ) : null}
        </fieldset>
      </form>
      <form
        action={logoFormAction}
        className="space-y-3 rounded-lg border border-border bg-surface p-4"
      >
        <span className={label}>Logo in the middle of the QR code</span>
        <div className="flex items-center gap-4">
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- private, re-encoded PNG
            <img
              src={logoUrl}
              alt="Your logo"
              className="size-16 rounded-md border border-border object-contain"
            />
          ) : (
            <span className="flex size-16 items-center justify-center rounded-md border border-dashed border-border text-xs text-fg-subtle">
              No logo
            </span>
          )}
          {canEdit ? (
            <input
              name="logo"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="Logo file"
              className="text-sm"
            />
          ) : null}
        </div>
        <p className="text-xs text-fg-muted">
          PNG, JPG or WebP up to 5 MB. A square logo on a plain background scans best.
        </p>
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" disabled={logoPending} className={button}>
              Upload
            </button>
            {logoUrl ? (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="remove" className="size-4" /> Remove the logo
              </label>
            ) : null}
            <Notice state={logoState} />
          </div>
        ) : null}
      </form>
    </div>
  );
}
