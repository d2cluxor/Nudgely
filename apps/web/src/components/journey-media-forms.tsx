'use client';

import { FileText, Loader2, Plus, Upload, Video, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';
import { choiceId } from '@nudgely/core/journey-editor';
import {
  MEDIA_URL_VARIABLES,
  type ButtonsChoice,
  type StepMedia,
  type StepMediaKind,
} from '@nudgely/core/journeys';
import type { EditorMedia, UploadMediaResult } from '@/app/journey-media-actions';

const input =
  'mt-1 block w-full rounded-md border border-border bg-bg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60';
const small =
  'rounded-md border border-border bg-bg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary';

export interface MediaOptions {
  /** The brand's stored files. */
  media?: EditorMedia[];
  /** Where stored files are served (`/w/<brand>/media`). */
  mediaBase?: string;
  uploadMedia?: (form: FormData) => Promise<UploadMediaResult>;
}

const KIND_LABEL: Record<StepMediaKind, string> = {
  image: 'Photo',
  video: 'Video',
  document: 'PDF',
  sticker: 'Sticker',
};
const KIND_ACCEPT: Record<StepMediaKind, string> = {
  image: 'image/jpeg,image/png',
  video: 'video/mp4,video/3gpp',
  document: 'application/pdf',
  sticker: 'image/webp',
};
const KIND_RULE: Record<StepMediaKind, string> = {
  image: 'JPG or PNG, up to 5 MB.',
  video: 'MP4 (H.264 video, AAC sound), up to 16 MB.',
  document: 'PDF, up to 16 MB.',
  sticker: 'WebP, 512×512 pixels, up to 100 KB (500 KB if animated).',
};

type Source = 'file' | 'variable' | 'url';
const sourceOf = (m: StepMedia | undefined): Source =>
  m?.file_id
    ? 'file'
    : m?.url && MEDIA_URL_VARIABLES.some((v) => v.value === m.url)
      ? 'variable'
      : m?.url !== undefined
        ? 'url'
        : 'file';

/** Choose a step's file: one of the brand's files (or upload one), a picture variable, or a web address. */
export function MediaSourcePicker({
  id,
  value,
  kinds,
  onChange,
  options,
  disabled,
}: {
  id: string;
  value: StepMedia | undefined;
  kinds: readonly StepMediaKind[];
  onChange: (m: StepMedia) => void;
  options: MediaOptions;
  disabled: boolean;
}) {
  const router = useRouter();
  const kind: StepMediaKind = value && kinds.includes(value.kind) ? value.kind : kinds[0]!;
  const [added, setAdded] = useState<EditorMedia[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [uploading, startUpload] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const source = sourceOf(value);
  const all = [...added, ...(options.media ?? []).filter((f) => !added.some((a) => a.id === f.id))];
  const files = all.filter((f) => f.kind === kind);

  const upload = (file: File) => {
    if (!options.uploadMedia) return;
    setError(null);
    const fd = new FormData();
    fd.set('file', file);
    startUpload(async () => {
      const r = await options.uploadMedia!(fd);
      if (!r.ok) return setError(r.error);
      if (r.file.kind !== kind) {
        setError(
          `That is a ${r.file.kind}, not a ${KIND_LABEL[kind].toLowerCase()}. It was saved to your files.`,
        );
        setAdded((a) => [r.file, ...a]);
        return;
      }
      setAdded((a) => [r.file, ...a]);
      onChange({
        kind,
        file_id: r.file.id,
        ...(r.file.filename ? { filename: r.file.filename } : {}),
      });
      router.refresh();
    });
  };

  return (
    <div className="space-y-2" data-testid="media-picker">
      {kinds.length > 1 ? (
        <label className="block text-sm font-medium">
          Kind of file
          <select
            value={kind}
            disabled={disabled}
            onChange={(e) => onChange({ kind: e.target.value as StepMediaKind })}
            className={input}
            name={`${id}-kind`}
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {kind !== 'sticker' ? (
        <fieldset>
          <legend className="text-sm font-medium">From</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {(
              [
                ['file', 'Your files'],
                ...(kind === 'image' ? [['variable', 'Product picture'] as const] : []),
                ['url', 'Web address'],
              ] as const
            ).map(([s, label]) => (
              <label key={s} className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`${id}-source`}
                  checked={source === s}
                  disabled={disabled}
                  onChange={() =>
                    onChange(
                      s === 'file'
                        ? { kind }
                        : { kind, url: s === 'variable' ? MEDIA_URL_VARIABLES[0]!.value : '' },
                    )
                  }
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {source === 'file' || kind === 'sticker' ? (
        <>
          {files.length ? (
            <ul className="grid grid-cols-3 gap-2" aria-label="Your files">
              {files.map((f) => {
                const on = value?.file_id === f.id;
                return (
                  <li key={f.id}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed={on}
                      title={f.filename ?? KIND_LABEL[kind]}
                      onClick={() =>
                        onChange({
                          kind,
                          file_id: f.id,
                          ...(f.filename ? { filename: f.filename } : {}),
                        })
                      }
                      className={`grid aspect-square w-full place-items-center overflow-hidden rounded-md border bg-bg ${on ? 'border-primary ring-2 ring-primary' : 'border-border hover:border-primary/60'}`}
                    >
                      {(kind === 'image' || kind === 'sticker') && options.mediaBase ? (
                        // eslint-disable-next-line @next/next/no-img-element -- private, per-user file route
                        <img
                          src={`${options.mediaBase}/${f.id}`}
                          alt={f.filename ?? KIND_LABEL[kind]}
                          loading="lazy"
                          className={`size-full ${kind === 'sticker' ? 'object-contain p-1' : 'object-cover'}`}
                        />
                      ) : (
                        <span className="flex flex-col items-center gap-1 p-1 text-center text-[0.6875rem] text-fg-muted">
                          {kind === 'video' ? (
                            <Video aria-hidden className="size-5" />
                          ) : (
                            <FileText aria-hidden className="size-5" />
                          )}
                          <span className="line-clamp-2 break-all">
                            {f.filename ?? KIND_LABEL[kind]}
                          </span>
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-fg-muted">No {KIND_LABEL[kind].toLowerCase()} files yet.</p>
          )}
          {options.uploadMedia && !disabled ? (
            <>
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline disabled:opacity-60"
              >
                {uploading ? (
                  <Loader2 aria-hidden className="size-4 animate-spin" />
                ) : (
                  <Upload aria-hidden className="size-4" />
                )}
                Upload a {KIND_LABEL[kind].toLowerCase()}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept={KIND_ACCEPT[kind]}
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) upload(f);
                }}
              />
              <p className="text-xs text-fg-muted">{KIND_RULE[kind]}</p>
            </>
          ) : null}
        </>
      ) : source === 'variable' ? (
        <label className="block text-sm font-medium">
          Picture
          <select
            value={value?.url ?? ''}
            disabled={disabled}
            onChange={(e) => onChange({ kind, url: e.target.value })}
            className={input}
          >
            {MEDIA_URL_VARIABLES.map((v) => (
              <option key={v.value} value={v.value}>
                {v.label}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs font-normal text-fg-muted">
            When the picture is missing, the step is skipped.
          </span>
        </label>
      ) : (
        <label className="block text-sm font-medium">
          Web address
          <input
            type="url"
            value={value?.url ?? ''}
            disabled={disabled}
            placeholder="https://"
            maxLength={500}
            onChange={(e) => onChange({ kind, url: e.target.value })}
            className={input}
            name={`${id}-url`}
          />
          <span className="mt-1 block text-xs font-normal text-fg-muted">
            A public https link to the file. {KIND_RULE[kind]}
          </span>
        </label>
      )}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** "Reply with buttons": the message, the buttons or list rows, and an optional picture above. */
export function ButtonsStepForm({
  config: c,
  set,
  options,
  disabled,
}: {
  config: Record<string, unknown>;
  set: (config: Record<string, unknown>) => void;
  options: MediaOptions;
  disabled: boolean;
}) {
  const list = c.style === 'list';
  const choices = (Array.isArray(c.choices) ? c.choices : []) as ButtonsChoice[];
  const max = list ? 10 : 3;
  const titleMax = list ? 24 : 20;
  const setChoices = (next: ButtonsChoice[]) => set({ ...c, choices: next });
  const headerMedia = c.header_media as StepMedia | undefined;
  return (
    <>
      <fieldset>
        <legend className="text-sm font-medium">Show as</legend>
        <div className="mt-1 flex gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="buttons-style"
              checked={!list}
              disabled={disabled}
              onChange={() => {
                const { list_button: _l, ...rest } = c;
                set({ ...rest, style: 'buttons', choices: choices.slice(0, 3) });
              }}
            />
            Buttons (up to 3)
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="buttons-style"
              checked={list}
              disabled={disabled}
              onChange={() => {
                const { header_media: _h, ...rest } = c;
                set({ ...rest, style: 'list', list_button: 'Choose' });
              }}
            />
            List (up to 10)
          </label>
        </div>
      </fieldset>
      {!list ? (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={headerMedia != null}
            disabled={disabled}
            onChange={(e) => {
              const { header_media: _h, ...rest } = c;
              set(e.target.checked ? { ...rest, header_media: { kind: 'image' } } : rest);
            }}
            className="size-4"
          />
          Picture, video or PDF above the message
        </label>
      ) : null}
      {!list && headerMedia ? (
        <MediaSourcePicker
          id="buttons-header"
          value={headerMedia}
          kinds={['image', 'video', 'document']}
          onChange={(m) => set({ ...c, header_media: m })}
          options={options}
          disabled={disabled}
        />
      ) : (
        <label className="block text-sm font-medium">
          Heading (optional)
          <input
            value={String(c.header ?? '')}
            disabled={disabled}
            maxLength={60}
            onChange={(e) => set({ ...c, header: e.target.value })}
            className={input}
            name="buttons-header-text"
          />
        </label>
      )}
      <label className="block text-sm font-medium">
        Message
        <textarea
          value={String(c.body ?? '')}
          disabled={disabled}
          rows={4}
          maxLength={1024}
          onChange={(e) => set({ ...c, body: e.target.value })}
          className={input}
          name="buttons-body"
        />
        <span className="mt-1 block text-xs font-normal text-fg-muted">
          Use {'{{contact.first_name}}'} or {'{{context.order.name}}'} for their name or order
          number.
        </span>
      </label>
      <label className="block text-sm font-medium">
        Small print (optional)
        <input
          value={String(c.footer ?? '')}
          disabled={disabled}
          maxLength={60}
          onChange={(e) => set({ ...c, footer: e.target.value })}
          className={input}
          name="buttons-footer"
        />
      </label>
      {list ? (
        <label className="block text-sm font-medium">
          Text on the list button
          <input
            value={String(c.list_button ?? '')}
            disabled={disabled}
            maxLength={20}
            onChange={(e) => set({ ...c, list_button: e.target.value })}
            className={input}
            name="buttons-list-button"
          />
        </label>
      ) : null}
      <fieldset>
        <legend className="text-sm font-medium">{list ? 'Options' : 'Buttons'}</legend>
        <p className="text-xs text-fg-muted">
          Each gets its own path on the canvas. Typing the same words also counts.
        </p>
        <ul className="mt-2 space-y-2">
          {choices.map((ch, i) => (
            <li
              key={ch.id}
              className="space-y-1 rounded-md border border-border p-2"
              data-testid="choice"
            >
              <div className="flex items-center gap-2">
                <label className="sr-only" htmlFor={`bt-l-${i}`}>
                  {list ? 'Option title' : 'Button text'}
                </label>
                <input
                  id={`bt-l-${i}`}
                  value={ch.label ?? ''}
                  disabled={disabled}
                  maxLength={titleMax}
                  onChange={(e) =>
                    setChoices(
                      choices.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)),
                    )
                  }
                  className={`${small} min-w-0 flex-1`}
                />
                <span className="w-10 shrink-0 text-right text-xs text-fg-muted">
                  {(ch.label ?? '').length}/{titleMax}
                </span>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setChoices(choices.filter((_, j) => j !== i))}
                  aria-label={`Remove ${ch.label || 'this option'}`}
                  className="grid size-8 place-items-center rounded hover:bg-black/5"
                >
                  <X aria-hidden className="size-4" />
                </button>
              </div>
              {list ? (
                <>
                  <label className="block text-xs text-fg-muted" htmlFor={`bt-d-${i}`}>
                    Small text (optional)
                  </label>
                  <input
                    id={`bt-d-${i}`}
                    value={ch.description ?? ''}
                    disabled={disabled}
                    maxLength={72}
                    onChange={(e) =>
                      setChoices(
                        choices.map((x, j) =>
                          j === i ? { ...x, description: e.target.value } : x,
                        ),
                      )
                    }
                    className={`${small} w-full`}
                  />
                </>
              ) : null}
            </li>
          ))}
        </ul>
        {choices.length < max ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              const label = `Option ${choices.length + 1}`;
              setChoices([
                ...choices,
                {
                  id: choiceId(
                    label,
                    choices.map((x) => x.id),
                  ),
                  label,
                },
              ]);
            }}
            className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <Plus aria-hidden className="size-4" /> Add {list ? 'an option' : 'a button'}
          </button>
        ) : null}
      </fieldset>
    </>
  );
}

/** "Send media": the file and, except for stickers, a caption. */
export function MediaStepForm({
  config: c,
  set,
  options,
  disabled,
}: {
  config: Record<string, unknown>;
  set: (config: Record<string, unknown>) => void;
  options: MediaOptions;
  disabled: boolean;
}) {
  const media = c.media as StepMedia | undefined;
  return (
    <>
      <MediaSourcePicker
        id="media"
        value={media}
        kinds={['image', 'video', 'document', 'sticker']}
        onChange={(m) => {
          const { caption: _c, ...rest } = c;
          set(m.kind === 'sticker' ? { ...rest, media: m } : { ...c, media: m });
        }}
        options={options}
        disabled={disabled}
      />
      {media?.kind !== 'sticker' ? (
        <label className="block text-sm font-medium">
          Caption (optional)
          <textarea
            value={String(c.caption ?? '')}
            disabled={disabled}
            rows={3}
            maxLength={1024}
            onChange={(e) => set({ ...c, caption: e.target.value })}
            className={input}
            name="media-caption"
          />
        </label>
      ) : (
        <p className="text-xs text-fg-muted">Stickers are sent without a caption.</p>
      )}
    </>
  );
}
