'use client';

import {
  ClipboardList,
  FileText,
  Lock,
  MessageSquareText,
  Paperclip,
  Plus,
  SendHorizontal,
  Smile,
  Sticker,
  StickyNote,
  X,
  ShoppingBag,
} from 'lucide-react';
import { startTransition, useActionState, useEffect, useRef, useState } from 'react';
import type { FormState } from '@/app/actions';
import { CopilotBar, type CopilotActions } from './copilot';
import { FormPicker, type FormPickerActions } from './form-picker';
import { ProductPicker, type ProductActions } from './product-picker';

const QUICK = ['🙏', '😊', '👍', '🎉', '🚚', '✅'];
/** WhatsApp's limits for what the inbox sends (the server checks the bytes again). */
const ATTACH: Record<string, { max: number; label: string }> = {
  'image/jpeg': { max: 5 * 1024 * 1024, label: 'photos' },
  'image/png': { max: 5 * 1024 * 1024, label: 'photos' },
  'application/pdf': { max: 16 * 1024 * 1024, label: 'PDFs' },
  'video/mp4': { max: 16 * 1024 * 1024, label: 'videos' },
  'video/3gpp': { max: 16 * 1024 * 1024, label: 'videos' },
  'image/webp': { max: 500 * 1024, label: 'stickers' },
};
const ACCEPT = Object.keys(ATTACH).join(',');
/** Brand-neutral stickers that ship with the app (512×512 WebP, under 100 KB each). */
const STICKERS = [
  { name: 'thumbs-up', label: 'Thumbs up' },
  { name: 'thank-you', label: 'Thank you' },
  { name: 'smile', label: 'Smile' },
  { name: 'heart', label: 'Heart' },
  { name: 'done', label: 'Done' },
];
const size = (n: number) =>
  n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} KB`
    : `${(n / 1024 / 1024).toFixed(1)} MB`;

export interface ComposerSavedReply {
  id: string;
  shortcut: string;
  title: string;
  body: string;
}

/** Fills the placeholders a saved reply may use. */
export function fillSavedReply(body: string, firstName: string | null | undefined): string {
  return body.replace(/\{\{\s*first_name\s*\}\}/gi, firstName?.trim() || 'there');
}

/**
 * The typing bar at the bottom of a chat. Enter sends, Shift+Enter adds a line. When replying
 * is not allowed (window closed, opted out) it shows why instead of a text box.
 */
export function WaComposer({
  action,
  attachAction,
  locked,
  windowNote,
  noteAction,
  savedReplies = [],
  firstName,
  products,
  forms,
  copilot,
}: {
  /** AI copilot (A1): draft, summarise, translate, improve. Results go into the text box only. */
  copilot?: CopilotActions;
  /** Catalog products (search + send); shows the shopping-bag button when given. */
  products?: ProductActions;
  /** Published forms to send; shows the form button when given. */
  forms?: FormPickerActions;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  /** Sends a photo, video, sticker or PDF (field `file`) with an optional caption (`text`). */
  attachAction?: (prev: FormState, form: FormData) => Promise<FormState>;
  locked?: string | null;
  windowNote?: string | null;
  /** Team inbox: saves an internal note (field `text`). Works even when replying is locked. */
  noteAction?: (prev: FormState, form: FormData) => Promise<FormState>;
  /** Picked with "/" or the saved-replies button; `{{first_name}}` is filled in. */
  savedReplies?: ComposerSavedReply[];
  firstName?: string | null;
}) {
  const [textState, textAction, textPending] = useActionState(action, {});
  const [mediaState, mediaAction, mediaPending] = useActionState(
    attachAction ?? (async () => ({ error: 'Attachments are not available here.' })),
    {},
  );
  const [noteState, noteSubmit, notePending] = useActionState(
    noteAction ?? (async () => ({ error: 'Notes are not available here.' })),
    {},
  );
  const pending = textPending || mediaPending || notePending;
  const [mode, setMode] = useState<'reply' | 'note'>('reply');
  const [savedId, setSavedId] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [shop, setShop] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [stickers, setStickers] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The latest result of either action decides what to show.
  const [last, setLast] = useState<'text' | 'media' | 'note'>('text');
  const state = last === 'media' ? mediaState : last === 'note' ? noteState : textState;
  const [text, setText] = useState('');
  const [emoji, setEmoji] = useState(false);
  // Phones: the tool buttons fold behind a + so the message box keeps its width.
  const [tools, setTools] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  // Clear the box after a successful send (state adjusted during render, not in an effect).
  // Each action is tracked on its own: switching between them must not replay an old result.
  const [seenText, setSeenText] = useState(textState);
  if (textState !== seenText) {
    setSeenText(textState);
    if (textState.ok) {
      setText('');
      setSavedId(null);
    }
  }
  const [seenNote, setSeenNote] = useState(noteState);
  if (noteState !== seenNote) {
    setSeenNote(noteState);
    if (noteState.ok) setText('');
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
    if (!spec)
      return setLocalError('Send a JPG or PNG photo, an MP4 video, a WebP sticker or a PDF.');
    if (f.size > spec.max)
      return setLocalError(
        spec.max < 1024 * 1024
          ? `That sticker is too big. WhatsApp allows ${spec.max / 1024} KB.`
          : `That file is too big. WhatsApp allows ${spec.max / 1024 / 1024} MB for ${spec.label}.`,
      );
    setFile(f);
    setPreview(
      f.type.startsWith('image/') || f.type.startsWith('video/') ? URL.createObjectURL(f) : null,
    );
    ref.current?.focus();
  };
  const isSticker = file?.type === 'image/webp';
  /** A built-in sticker goes at once (stickers have no caption). */
  const sendSticker = async (name: string) => {
    if (pending) return;
    setLocalError(null);
    try {
      const res = await fetch(`/stickers/${name}.webp`);
      if (!res.ok) throw new Error(String(res.status));
      const fd = new FormData();
      fd.set('text', '');
      fd.set('file', new File([await res.blob()], `${name}.webp`, { type: 'image/webp' }));
      setStickers(false);
      setLast('media');
      startTransition(() => mediaAction(fd));
    } catch {
      setLocalError('Could not load that sticker. Try again.');
    }
  };
  const submit = () => {
    if (pending) return;
    const fd = new FormData();
    fd.set('text', text);
    if (mode === 'note') {
      if (!text.trim()) return;
      setLast('note');
      startTransition(() => noteSubmit(fd));
      return;
    }
    if (savedId) fd.set('savedReplyId', savedId);
    if (file) {
      // Stickers have no caption: typed text is not sent with them.
      if (file.type === 'image/webp') fd.set('text', '');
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

  const slash =
    mode === 'reply' && /^\/[a-z0-9_-]*$/i.test(text) ? text.slice(1).toLowerCase() : null;
  const matches =
    slash !== null || picker
      ? savedReplies
          .filter(
            (r) =>
              slash === null ||
              r.shortcut.startsWith(slash) ||
              r.title.toLowerCase().includes(slash),
          )
          .slice(0, 8)
      : [];
  const pick = (r: ComposerSavedReply) => {
    setText(fillSavedReply(r.body, firstName));
    setSavedId(r.id);
    setPicker(false);
    ref.current?.focus();
  };
  const tabs = noteAction ? (
    <div className="mb-2 flex gap-1 text-sm" role="tablist" aria-label="Reply or note">
      {(['reply', 'note'] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="tab"
          aria-selected={mode === m}
          onClick={() => {
            setMode(m);
            setPicker(false);
            setLast(m === 'note' ? 'note' : 'text');
          }}
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors ${mode === m ? (m === 'note' ? 'bg-warning-bg font-medium text-warning' : 'bg-wa-accent/15 font-medium text-[#008069] dark:text-wa-accent') : 'text-wa-meta hover:bg-black/5'}`}
        >
          {m === 'note' ? (
            <StickyNote aria-hidden className="size-3.5" />
          ) : (
            <SendHorizontal aria-hidden className="size-3.5" />
          )}
          {m === 'note' ? 'Internal note' : 'Reply'}
        </button>
      ))}
    </div>
  ) : null;

  const copilotBar = (m: 'reply' | 'note' | 'locked') =>
    copilot ? (
      <CopilotBar
        copilot={copilot}
        mode={m}
        text={text}
        onText={(t) => {
          setText(t);
          setSavedId(null);
          ref.current?.focus();
        }}
        onNote={(t) => {
          if (noteAction) {
            setMode('note');
            setLast('note');
          }
          setText(t);
        }}
      />
    ) : null;

  if (locked && mode === 'reply')
    return (
      <div className="bg-wa-panel px-3 py-2">
        {tabs}
        {copilotBar('locked')}
        <div className="flex items-center justify-center gap-2 px-1 py-1 text-center text-sm text-wa-meta">
          <Lock aria-hidden className="size-4 shrink-0" />
          {locked}
        </div>
      </div>
    );

  return (
    <div className={`px-3 py-2 ${mode === 'note' ? 'bg-warning-bg/60' : 'bg-wa-panel'}`}>
      {tabs}
      {copilotBar(mode)}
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
          {preview && file.type.startsWith('video/') ? (
            <video
              src={preview}
              muted
              preload="metadata"
              className="size-14 rounded bg-black object-cover"
            />
          ) : preview ? (
            // eslint-disable-next-line @next/next/no-img-element -- local preview of the chosen file
            <img
              src={preview}
              alt=""
              className={`size-14 rounded ${isSticker ? 'object-contain' : 'object-cover'}`}
            />
          ) : (
            <span className="grid size-14 place-items-center rounded bg-danger text-white">
              <FileText aria-hidden className="size-6" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{file.name}</span>
            <span className="block text-xs text-wa-meta">
              {size(file.size)} ·{' '}
              {isSticker
                ? 'stickers are sent without a caption'
                : 'type a caption below, or just send'}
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
      {matches.length ? (
        <ul
          className="mb-2 max-h-56 overflow-y-auto rounded-lg border border-border bg-bg shadow-md"
          aria-label="Saved replies"
          data-testid="saved-reply-picker"
        >
          {matches.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => pick(r)}
                className="flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-wa-selected"
              >
                <span className="shrink-0 rounded bg-surface-2 px-1.5 font-mono text-xs text-fg-muted">
                  /{r.shortcut}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{r.title}</span>
                  <span className="block truncate text-xs text-fg-muted">
                    {fillSavedReply(r.body, firstName)}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : picker && mode === 'reply' ? (
        <p className="mb-2 rounded-lg bg-bg px-3 py-2 text-sm text-fg-muted">
          No saved replies yet. Add them under “Team inbox” below the chats.
        </p>
      ) : null}
      {shop && products && mode === 'reply' ? (
        <ProductPicker actions={products} onClose={() => setShop(false)} />
      ) : null}
      {formOpen && forms && mode === 'reply' ? (
        <FormPicker actions={forms} onClose={() => setFormOpen(false)} />
      ) : null}
      {stickers && attachAction && mode === 'reply' ? (
        <div
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-bg p-2"
          role="group"
          aria-label="Send a sticker"
          data-testid="sticker-picker"
        >
          {STICKERS.map((st) => (
            <button
              key={st.name}
              type="button"
              disabled={pending}
              onClick={() => void sendSticker(st.name)}
              aria-label={`Send the ${st.label} sticker`}
              className="grid size-16 place-items-center rounded-lg hover:bg-black/5 disabled:opacity-50"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- tiny static sticker */}
              <img src={`/stickers/${st.name}.webp`} alt="" className="size-14 object-contain" />
            </button>
          ))}
          <span className="text-xs text-wa-meta">
            Or attach your own: WebP, 512×512 pixels, up to 100 KB (500 KB if animated).
          </span>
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
        className="flex flex-wrap items-end gap-2 sm:flex-nowrap"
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
        {mode === 'reply' ? (
          <button
            type="button"
            aria-label={tools ? 'Hide tools' : 'More tools'}
            aria-expanded={tools}
            onClick={() => setTools((v) => !v)}
            className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5 sm:hidden"
          >
            <Plus
              aria-hidden
              className={`size-6 transition-transform ${tools ? 'rotate-45' : ''}`}
            />
          </button>
        ) : null}
        <div
          className={`items-center gap-2 sm:contents ${tools ? 'order-first flex w-full' : 'hidden'}`}
          data-testid="composer-tools"
        >
          {mode === 'reply' ? (
            <button
              type="button"
              aria-label="Saved replies"
              aria-pressed={picker}
              onClick={() => setPicker((v) => !v)}
              className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
            >
              <MessageSquareText aria-hidden className="size-5" />
            </button>
          ) : null}
          {products && mode === 'reply' ? (
            <button
              type="button"
              aria-label="Send products"
              aria-pressed={shop}
              onClick={() => setShop((v) => !v)}
              className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
            >
              <ShoppingBag aria-hidden className="size-5" />
            </button>
          ) : null}
          {forms && mode === 'reply' ? (
            <button
              type="button"
              aria-label="Send a form"
              aria-pressed={formOpen}
              onClick={() => setFormOpen((v) => !v)}
              className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
            >
              <ClipboardList aria-hidden className="size-5" />
            </button>
          ) : null}
          {attachAction && mode === 'reply' ? (
            <>
              <button
                type="button"
                aria-label="Stickers"
                aria-pressed={stickers}
                onClick={() => setStickers((v) => !v)}
                className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
              >
                <Sticker aria-hidden className="size-5" />
              </button>
              <button
                type="button"
                aria-label="Attach a photo, video, sticker or PDF"
                onClick={() => fileRef.current?.click()}
                className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
              >
                <Paperclip aria-hidden className="size-5" />
              </button>
              <input
                ref={fileRef}
                type="file"
                accept={ACCEPT}
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                data-testid="wa-attach-input"
                onChange={(e) => choose(e.target.files?.[0] ?? null)}
              />
            </>
          ) : null}
        </div>
        <label className="sr-only" htmlFor="wa-reply">
          Type a message
        </label>
        <textarea
          id="wa-reply"
          ref={ref}
          name="text"
          rows={1}
          value={text}
          maxLength={mode === 'note' ? 2000 : file ? 1024 : 4096}
          placeholder={
            mode === 'note'
              ? 'Write a note for your team. The customer never sees it.'
              : file
                ? 'Add a caption'
                : savedReplies.length
                  ? 'Type a message, or / for saved replies'
                  : 'Type a message'
          }
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value) setSavedId(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if ((text.trim() || file) && !pending) formRef.current?.requestSubmit();
            }
          }}
          className={`max-h-36 min-h-10 min-w-0 flex-1 resize-none rounded-lg border-0 px-3 py-2 text-[0.9375rem] outline-none placeholder:text-wa-meta focus:ring-2 ${mode === 'note' ? 'bg-bg text-fg focus:ring-warning' : 'bg-wa-in text-wa-text focus:ring-wa-accent'}`}
        />
        <button
          type="submit"
          aria-label={mode === 'note' ? 'Save note' : 'Send'}
          disabled={pending || (!text.trim() && !file)}
          className={`grid size-10 shrink-0 place-items-center rounded-full text-white shadow-sm transition hover:brightness-95 disabled:opacity-50 ${mode === 'note' ? 'bg-warning' : 'bg-wa-accent'}`}
        >
          {mode === 'note' ? (
            <StickyNote aria-hidden className="size-5" />
          ) : (
            <SendHorizontal aria-hidden className="size-5" />
          )}
        </button>
      </form>
      {windowNote && mode === 'reply' ? (
        <p className="mt-1 text-center text-[0.6875rem] text-wa-meta">{windowNote}</p>
      ) : null}
    </div>
  );
}
