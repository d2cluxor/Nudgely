'use client';

import { Lock, SendHorizontal, Smile } from 'lucide-react';
import { useActionState, useEffect, useRef, useState } from 'react';
import type { FormState } from '@/app/actions';

const QUICK = ['🙏', '😊', '👍', '🎉', '🚚', '✅'];

/**
 * The typing bar at the bottom of a chat. Enter sends, Shift+Enter adds a line. When replying
 * is not allowed (window closed, opted out) it shows why instead of a text box.
 */
export function WaComposer({
  action,
  locked,
  windowNote,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  locked?: string | null;
  windowNote?: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [text, setText] = useState('');
  const [emoji, setEmoji] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  // Clear the box after a successful send (state adjusted during render, not in an effect).
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state.ok) setText('');
  }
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
      {state.error ? (
        <p role="alert" className="mb-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">
          {state.error}
        </p>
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
      <form ref={formRef} action={formAction} className="flex items-end gap-2">
        <button
          type="button"
          aria-label="Emoji"
          aria-pressed={emoji}
          onClick={() => setEmoji((v) => !v)}
          className="grid size-10 shrink-0 place-items-center rounded-full text-wa-meta hover:bg-black/5"
        >
          <Smile aria-hidden className="size-6" />
        </button>
        <label className="sr-only" htmlFor="wa-reply">
          Type a message
        </label>
        <textarea
          id="wa-reply"
          ref={ref}
          name="text"
          rows={1}
          value={text}
          maxLength={4096}
          placeholder="Type a message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (text.trim() && !pending) formRef.current?.requestSubmit();
            }
          }}
          className="max-h-36 min-h-10 flex-1 resize-none rounded-lg border-0 bg-wa-in px-3 py-2 text-[0.9375rem] text-wa-text outline-none placeholder:text-wa-meta focus:ring-2 focus:ring-wa-accent"
        />
        <button
          type="submit"
          aria-label="Send"
          disabled={pending || !text.trim()}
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
