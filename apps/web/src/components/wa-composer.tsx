'use client';

import { FileText, Lock, Paperclip, SendHorizontal, Smile, X } from 'lucide-react';
import { startTransition, useActionState, useEffect, useRef, useState } from 'react';
import type { FormState } from '@/app/actions';

const QUICK = ['🙏', '😊', '👍', '🎉', '🚚', '✅'];
/** WhatsApp's limits for what the inbox sends (the server checks the bytes again). */
const ATTACH: Record<string, { max: number; label: string }> = {
  'image/jpeg': { max: 5 * 1024 * 1024, label: 'photos' },
  'image/png': { max: 5 * 1024 * 1024, label: 'photos' },
  'application/pdf': { max: 16 * 1024 * 1024, label: 'PDFs' },
};
const size = (n: number) =>
  n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} KB`
    : `${(n / 1024 / 1024).toFixed(1)} MB`;

/**
 * The typing bar at the bottom of a chat. Enter sends, Shift+Enter adds a line. When replying
 * is not allowed (window closed, opted out) it shows why instead of a text box.
 */
export function WaComposer({
  action,
  attachAction,
  locked,
  windowNote,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  /** Sends a photo or PDF (field `file`) with an optional caption (`text`). */
  attachAction?: (prev: FormState, form: FormData) => Promise<FormState>;
  locked?: string | null;
  windowNote?: string | null;
}) {
  const [textState, textAction, textPending] = useActionState(action, {});
  const [mediaState, mediaAction, mediaPending] = useActionState(
    attachAction ?? (async () => ({ error: 'Attachments are not available here.' })),
    {},
  );
  const pending = textPending || mediaPending;
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The latest result of either action decides what to show.
  const [last, setLast] = useState<'text' | 'media'>('text');
  const state = last === 'media' ? mediaState : textState;
  const [text, setText] = useState('');
  const [emoji, setEmoji] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  // Clear the box after a successful send (state adjusted during render, not in an effect).
  // Each action is tracked on its own: switching between them must not replay an old result.
  const [seenText, setSeenText] = useState(textState);
  if (textState !== seenText) {
    setSeenText(textState);
    if (textState.ok) setText('');
  }
  const [seenMedia, setSeenMedia] = useState(mediaState);
  if (mediaState !== seenMedia) {
    setSeenMedia(mediaState);
    if (mediaState.ok) {
      setText('');
      setFile(null);
      setPreview(null);
    }
  }
  useEffect(() => {
    if (!preview) return;
    return () => URL.revokeObjectURL(preview);
  }, [preview]);

  const choose = (f: File | null) => {
    setLocalError(null);
    if (fileRef.current) fileRef.current.value = '';
    if (!f) return;
    const spec = ATTACH[f.type];
    if (!spec) return setLocalError('Send a JPG or PNG photo, or a PDF.');
    if (f.size > spec.max)
      return setLocalError(
        `That file is too big. WhatsApp allows ${spec.max / 1024 / 1024} MB for ${spec.label}.`,
      );
    setFile(f);
    setPreview(f.type.startsWith('image/') ? URL.createObjectURL(f) : null);
    ref.current?.focus();
  };
  const submit = () => {
    if (pending) return;
    const fd = new FormData();
    fd.set('text', text);
    if (file) {
      fd.set('file', file);
      setLast('media');
      startTransition(() => mediaAction(fd));
    } else if (text.trim()) {
      setLast('text');
      startTransition(() => textAction(fd));
    }
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [text]);

  if (locked)
    return (
      <div className="flex items-center justify-center gap-2 bg-wa-panel px-4 py-3 text-center text-sm text-wa-meta">
        <Lock aria-hidden className="size-4 shrink-0" />
        {locked}
      </div>
    );

  return (
    <div className="bg-wa-panel px-3 py-2">
      {localError || state.error ? (
        <p role="alert" className="mb-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">
          {localError ?? state.error}
        </p>
      ) : null}
      {file ? (
        <div
          className="mb-2 flex items-center gap-3 rounded-lg bg-wa-in p-2 text-wa-text"
          data-testid="wa-attachment"
        >
          {preview ? (
            // eslint-disable-next-line @next/next/no-img-element -- local preview of the chosen file
            <img src={preview} alt="" className="size-14 rounded object-cover" />
          ) : (
            <span className="grid size-14 place-items-center rounded bg-danger text-white">
              <FileText aria-hidden className="size-6" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{file.name}</span>
            <span className="block text-xs text-wa-meta">
              {size(file.size)} · type a caption below, or just send
            </span>
          </span>
          <button
            type="button"
            aria-label="Remove the attachment"
            onClick={() => {
              setFile(null);
              setPreview(null);
            }}
            className="grid size-9 place-items-center rounded-full text-wa-meta hover:bg-black/5"
          >
            <X aria-hidden className="size-5" />
          </button>
        </div>
      ) : null}
      {emoji ? (
        <div className="mb-2 flex gap-1" role="group" aria-label="Add an emoji">
          {QUICK.map((e) => (
            <button
              key={e}
              type="button"
              className="grid size-9 place-items-center rounded-full text-xl hover:bg-black/5"
              onClick={() => {
                setText((t) => t + e);
                ref.current?.focus();
              }}
            >
              {e}
            </button>
          ))}
        </div>
      ) : null}
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex items-end gap-2"
      >
        <button
          type="button"
          aria-label="Emoji"
          aria-pressed={emoji}
          onClick={() => setEmoji((v) => !v)}
          className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
        >
          <Smile aria-hidden className="size-6" />
        </button>
        {attachAction ? (
          <>
            <button
              type="button"
              aria-label="Attach a photo or PDF"
              onClick={() => fileRef.current?.click()}
              className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
            >
              <Paperclip aria-hidden className="size-5" />
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/jpeg,image/png,application/pdf"
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              data-testid="wa-attach-input"
              onChange={(e) => choose(e.target.files?.[0] ?? null)}
            />
          </>
        ) : null}
        <label className="sr-only" htmlFor="wa-reply">
          Type a message
        </label>
        <textarea
          id="wa-reply"
          ref={ref}
          name="text"
          rows={1}
          value={text}
          maxLength={file ? 1024 : 4096}
          placeholder={file ? 'Add a caption' : 'Type a message'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if ((text.trim() || file) && !pending) formRef.current?.requestSubmit();
            }
          }}
          className="max-h-36 min-h-10 flex-1 resize-none rounded-lg border-0 bg-wa-in px-3 py-2 text-[0.9375rem] text-wa-text outline-none placeholder:text-wa-meta focus:ring-2 focus:ring-wa-accent"
        />
        <button
          type="submit"
          aria-label="Send"
          disabled={pending || (!text.trim() && !file)}
          className="grid size-10 shrink-0 place-items-center rounded-full bg-wa-accent text-white shadow-sm transition hover:brightness-95 disabled:opacity-50"
        >
          <SendHorizontal aria-hidden className="size-5" />
        </button>
      </form>
      {windowNote ? (
        <p className="mt-1 text-center text-[0.6875rem] text-wa-meta">{windowNote}</p>
      ) : null}
    </div>
  );
}
