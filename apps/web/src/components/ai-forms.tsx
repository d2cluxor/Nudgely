'use client';

import { useActionState, useRef, useTransition } from 'react';
import { Bot, Plus, Send, Trash2, UserRound } from 'lucide-react';
import {
  AI_TONES,
  DEFAULT_HANDOFF_MESSAGE,
  type AiSettings,
  type KnowledgeKind,
} from '@nudgely/core';
import type { FormState } from '@/app/actions';
import { WaBubble } from './wa-chat';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';
const areaCls =
  'mt-1 block w-full rounded-md border border-border-input bg-bg p-3 shadow-xs disabled:opacity-70';
const btnCls =
  'inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';

const TONE_LABEL: Record<string, string> = {
  friendly: 'Friendly: warm, simple words, an emoji now and then',
  professional: 'Professional: polite and to the point',
  playful: 'Playful: light and fun, still clear',
};

const KIND_LABEL: Record<KnowledgeKind, string> = {
  faq: 'FAQ (questions and answers)',
  policy: 'Policy (shipping, returns, COD…)',
  doc: 'Other information',
};

function Notice({ state }: { state: FormState }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok && state.values?.result)
    return (
      <p role="status" className="rounded-md bg-success-bg p-3 text-sm text-success">
        {state.values.result}
      </p>
    );
  return null;
}

export function AiSettingsForm({
  action,
  current,
  canEdit,
}: {
  action: Action;
  current: AiSettings;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  const val = (k: keyof AiSettings) => (v && k in v ? v[k] : String(current[k]));
  const checked = (k: 'enabled' | 'includeProducts') => (v ? v[k] === 'on' : current[k]);
  return (
    <form action={formAction} className="space-y-5" aria-label="AI assistant settings">
      <label className="flex items-start gap-3 rounded-lg border border-border bg-bg p-4">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={checked('enabled')}
          disabled={!canEdit}
          className="mt-1 size-5 accent-[var(--color-primary)]"
        />
        <span>
          <span className="block font-medium">Answer WhatsApp chats with AI</span>
          <span className="block text-sm text-fg-muted">
            Replies to customer messages that no keyword, button or journey handles, using your
            knowledge base, the customer&apos;s orders and what it remembers about them. It hands
            the chat to your team when it is unsure, when the customer asks for a person, and for
            refunds or complaints.
          </span>
        </span>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="ai-name" className="block text-sm font-medium">
            Assistant name
          </label>
          <input
            id="ai-name"
            name="assistantName"
            maxLength={40}
            required
            defaultValue={val('assistantName')}
            disabled={!canEdit}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="ai-tone" className="block text-sm font-medium">
            Tone
          </label>
          <select
            id="ai-tone"
            name="tone"
            defaultValue={val('tone')}
            disabled={!canEdit}
            className={inputCls}
          >
            {AI_TONES.map((t) => (
              <option key={t} value={t}>
                {TONE_LABEL[t] ?? t}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor="ai-instructions" className="block text-sm font-medium">
          Extra instructions <span className="font-normal text-fg-muted">(optional)</span>
        </label>
        <textarea
          id="ai-instructions"
          name="instructions"
          rows={4}
          maxLength={4000}
          defaultValue={val('instructions')}
          disabled={!canEdit}
          placeholder="e.g. Always suggest prepaid for the 5% discount. Never promise delivery dates. Reply in Hindi if the customer writes in Hindi."
          className={areaCls}
        />
      </div>
      <div>
        <label htmlFor="ai-handoff" className="block text-sm font-medium">
          Message when handing over to your team
        </label>
        <input
          id="ai-handoff"
          name="handoffMessage"
          maxLength={500}
          defaultValue={val('handoffMessage')}
          placeholder={DEFAULT_HANDOFF_MESSAGE}
          disabled={!canEdit}
          className={inputCls}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="flex items-center gap-2 text-sm sm:col-span-3">
          <input
            type="checkbox"
            name="includeProducts"
            defaultChecked={checked('includeProducts')}
            disabled={!canEdit}
            className="size-4"
          />
          Let it recommend products from your synced catalog
        </label>
        <div>
          <label htmlFor="ai-daily" className="block text-sm font-medium">
            AI replies per day (workspace)
          </label>
          <input
            id="ai-daily"
            name="dailyCap"
            type="number"
            min={1}
            max={20000}
            defaultValue={val('dailyCap')}
            disabled={!canEdit}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="ai-contact" className="block text-sm font-medium">
            AI replies per customer per day
          </label>
          <input
            id="ai-contact"
            name="perContactDailyCap"
            type="number"
            min={1}
            max={200}
            defaultValue={val('perContactDailyCap')}
            disabled={!canEdit}
            className={inputCls}
          />
        </div>
      </div>
      <Notice state={state} />
      {canEdit && (
        <button type="submit" disabled={pending} className={btnCls}>
          {pending ? 'Saving…' : 'Save settings'}
        </button>
      )}
    </form>
  );
}

export function KnowledgeForm({
  action,
  entry,
  canEdit,
}: {
  action: Action;
  entry?: { id: string; kind: KnowledgeKind; title: string; content: string; enabled: boolean };
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.error ? state.values : undefined;
  const key = state.ok && !entry ? JSON.stringify(state) : 'form';
  return (
    <form
      key={key}
      action={formAction}
      className="space-y-3"
      aria-label={entry ? `Edit ${entry.title}` : 'Add knowledge'}
    >
      {entry && <input type="hidden" name="id" value={entry.id} />}
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <select
          name="kind"
          aria-label="Type"
          defaultValue={v?.kind ?? entry?.kind ?? 'faq'}
          disabled={!canEdit}
          className={inputCls}
        >
          {(Object.keys(KIND_LABEL) as KnowledgeKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <input
          name="title"
          aria-label="Title"
          placeholder="Title, e.g. Shipping and delivery"
          maxLength={120}
          required
          defaultValue={v?.title ?? entry?.title}
          disabled={!canEdit}
          className={inputCls}
        />
      </div>
      <textarea
        name="content"
        aria-label="Content"
        rows={entry ? 6 : 5}
        maxLength={20000}
        required
        defaultValue={v?.content ?? entry?.content}
        disabled={!canEdit}
        placeholder={
          'Q: How long does delivery take?\nA: 3–5 days in metros, 5–8 days elsewhere.\n\nQ: Do you offer COD?\nA: Yes, on orders up to ₹5,000.'
        }
        className={`${areaCls} font-mono text-sm`}
      />
      {entry && (
        <label className="flex items-center gap-2 text-sm">
          <input type="hidden" name="enabled" value="off" />
          <input
            type="checkbox"
            name="enabled"
            value="on"
            defaultChecked={entry.enabled}
            disabled={!canEdit}
            className="size-4"
          />
          Use this in replies
        </label>
      )}
      <Notice state={state} />
      {canEdit && (
        <button type="submit" disabled={pending} className={btnCls}>
          {entry ? null : <Plus aria-hidden className="size-4" />}
          {pending ? 'Saving…' : entry ? 'Save' : 'Add to knowledge base'}
        </button>
      )}
    </form>
  );
}

/** A small button that runs a server action bound to its arguments. */
export function RunButton({
  action,
  children,
  confirm,
  className,
}: {
  action: () => Promise<void>;
  children: React.ReactNode;
  confirm?: string;
  className?: string;
}) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => {
        if (confirm && !window.confirm(confirm)) return;
        start(() => action());
      }}
      className={
        className ??
        'inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-60'
      }
    >
      {children}
    </button>
  );
}

export function TryItForm({ action, assistantName }: { action: Action; assistantName: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <div className="space-y-3">
      <div className="wa-wall min-h-48 space-y-2 rounded-lg p-3" aria-live="polite">
        {v?.question ? (
          <WaBubble side="in" time="now">
            {v.question}
          </WaBubble>
        ) : (
          <p className="mx-auto w-fit rounded-md bg-wa-note px-3 py-1 text-xs text-wa-note-fg">
            Ask what a customer might ask. Nothing is sent.
          </p>
        )}
        {pending && <p className="text-xs text-fg-muted">{assistantName} is typing…</p>}
        {state.ok && v?.reply && (
          <WaBubble side="out" time="now" label={`${assistantName} · AI`}>
            {v.reply}
          </WaBubble>
        )}
        {state.ok && v?.handoff && (
          <p className="mx-auto w-fit rounded-md bg-wa-note px-3 py-1 text-xs text-wa-note-fg">
            <UserRound aria-hidden className="mr-1 inline size-3" />
            Handed to your team{v.handoffReason ? `: ${v.handoffReason}` : ''}
          </p>
        )}
      </div>
      <form action={formAction} className="flex gap-2">
        <label htmlFor="try-q" className="sr-only">
          Customer message
        </label>
        <input
          id="try-q"
          name="question"
          required
          maxLength={1000}
          placeholder="e.g. Where is my order? / COD milega kya?"
          className={`${inputCls} mt-0`}
        />
        <button type="submit" disabled={pending} className={btnCls} aria-label="Ask">
          <Send aria-hidden className="size-4" />
        </button>
      </form>
      <Notice state={state} />
      {state.ok && v?.model && (
        <p className="text-xs text-fg-muted">
          <Bot aria-hidden className="mr-1 inline size-3" />
          Answered by{' '}
          {v.model === 'demo'
            ? 'the demo assistant (no AI key set)'
            : v.model === 'rule'
              ? 'a rule (asked for a person)'
              : v.model}
        </p>
      )}
    </div>
  );
}

export function MemoryPanel({
  memories,
  addAction,
  deleteAction,
  canEdit,
}: {
  memories: { id: string; fact: string; source: 'ai' | 'agent' }[];
  addAction: Action;
  deleteAction: (id: string) => Promise<void>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(addAction, {});
  const ref = useRef<HTMLFormElement>(null);
  return (
    <div className="space-y-2">
      {memories.length === 0 ? (
        <p className="text-sm text-fg-muted">
          Nothing remembered yet. The AI notes preferences and details customers share.
        </p>
      ) : (
        <ul className="space-y-1">
          {memories.map((m) => (
            <li key={m.id} className="flex items-start gap-2 text-sm">
              <span
                className="mt-0.5 rounded bg-surface-2 px-1.5 text-[10px] uppercase text-fg-muted"
                title={m.source === 'ai' ? 'Noted by the AI' : 'Added by your team'}
              >
                {m.source === 'ai' ? 'AI' : 'Team'}
              </span>
              <span className="flex-1">{m.fact}</span>
              {canEdit && (
                <RunButton
                  action={() => deleteAction(m.id)}
                  className="text-fg-muted hover:text-danger"
                >
                  <Trash2 aria-label={`Forget: ${m.fact}`} className="size-4" />
                </RunButton>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <form
          ref={ref}
          key={state.ok ? JSON.stringify(state) + memories.length : 'mem'}
          action={formAction}
          className="flex gap-2"
        >
          <label htmlFor="mem-fact" className="sr-only">
            Something to remember
          </label>
          <input
            id="mem-fact"
            name="fact"
            maxLength={300}
            required
            placeholder="e.g. Prefers Hindi; size M"
            className={`${inputCls} mt-0 min-h-9 text-sm`}
          />
          <button
            type="submit"
            disabled={pending}
            className="min-h-9 rounded-md border border-border px-3 text-sm hover:bg-surface-2"
          >
            Add
          </button>
        </form>
      )}
      {state.error && (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      )}
    </div>
  );
}
