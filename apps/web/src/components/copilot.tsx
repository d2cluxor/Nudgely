'use client';

import { Languages, Loader2, ScrollText, Settings2, Sparkles, Undo2, Wand2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useRef, useState, useTransition } from 'react';
import type { FormState } from '@/app/actions';
import {
  COPILOT_LANGUAGES,
  COPILOT_TONES,
  COPILOT_TONE_LABELS,
  type CopilotTone,
} from '@nudgely/core/ai-copilot';

export interface CopilotResult {
  text?: string;
  original?: string;
  language?: string;
  translated?: number;
  error?: string;
}

/** What the inbox page hands the composer (server actions are bound to the chat). */
export interface CopilotActions {
  enabled: boolean;
  usedToday: number;
  dailyCap: number;
  agentLanguage: string;
  autoTranslate: boolean;
  customerLanguage: string;
  untranslated: number;
  /** Why a reply cannot be drafted now (24-hour window), or null. */
  draftBlocked: string | null;
  draft: (opts: {
    tone: string;
    language?: string | null;
    hint?: string | null;
  }) => Promise<CopilotResult>;
  summarise: () => Promise<CopilotResult>;
  translateOut: (text: string, language?: string | null) => Promise<CopilotResult>;
  improve: (text: string, mode: string) => Promise<CopilotResult>;
  translateIn: () => Promise<CopilotResult>;
  setLanguage: (language: string, autoTranslate: boolean) => Promise<CopilotResult>;
}

const label = (code: string) => COPILOT_LANGUAGES.find((l) => l.code === code)?.label ?? code;
const chip =
  'inline-flex min-h-8 items-center gap-1 rounded-full border border-border bg-bg px-2.5 text-xs font-medium text-fg hover:bg-surface-2 disabled:opacity-50';

/**
 * AI copilot buttons in the composer. Every result lands in the text box (or the note box for a
 * summary); nothing is sent until the agent presses send.
 */
export function CopilotBar({
  copilot,
  mode,
  text,
  onText,
  onNote,
}: {
  copilot: CopilotActions;
  /** 'locked': replying is not allowed now (window closed); only summary and translation work. */
  mode: 'reply' | 'note' | 'locked';
  text: string;
  onText: (t: string) => void;
  onNote: (t: string) => void;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const [tone, setTone] = useState<CopilotTone>('friendly');
  const [language, setLanguage] = useState(copilot.customerLanguage);
  const [used, setUsed] = useState(copilot.usedToday);
  const [settings, setSettings] = useState(false);
  const left = Math.max(0, copilot.dailyCap - used);

  const run = (
    name: string,
    fn: () => Promise<CopilotResult>,
    apply: (r: CopilotResult) => void,
  ) => {
    if (pending) return;
    setError(null);
    setNotice(null);
    setBusy(name);
    start(async () => {
      const r = await fn();
      setBusy(null);
      if (r.error) return setError(r.error);
      setUsed((u) => u + 1);
      apply(r);
    });
  };

  // Auto-translate what the customer wrote into the agent's language, once per chat opening.
  const tried = useRef(false);
  useEffect(() => {
    if (tried.current || !copilot.enabled || !copilot.autoTranslate || copilot.untranslated === 0)
      return;
    tried.current = true;
    start(async () => {
      const r = await copilot.translateIn();
      if (r.error) setError(r.error);
      else if (r.translated) {
        setUsed((u) => u + 1);
        router.refresh();
      }
    });
  }, [copilot, router]);

  if (!copilot.enabled) return null;
  const replyOk = mode === 'reply' && !copilot.draftBlocked;
  const spin = (name: string, Icon: typeof Sparkles) =>
    busy === name ? (
      <Loader2 aria-hidden className="size-3.5 animate-spin" />
    ) : (
      <Icon aria-hidden className="size-3.5" />
    );

  return (
    <div className="mb-2 space-y-1.5" data-testid="copilot-bar">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="AI copilot">
        {mode === 'reply' ? (
          <>
            <button
              type="button"
              className={chip}
              disabled={pending || !replyOk || left === 0}
              title={
                copilot.draftBlocked ??
                'Write a reply from the chat, your knowledge base and their orders'
              }
              onClick={() =>
                run(
                  'draft',
                  () => copilot.draft({ tone, language, hint: text.trim() || null }),
                  (r) => {
                    if (text.trim()) setUndo(text);
                    onText(r.text ?? '');
                    setNotice(
                      `AI draft in ${label(r.language ?? language)}. Check and edit it: nothing is sent until you press send.`,
                    );
                  },
                )
              }
            >
              {spin('draft', Sparkles)} Draft reply
            </button>
            <label className="sr-only" htmlFor="copilot-tone">
              Tone
            </label>
            <select
              id="copilot-tone"
              value={tone}
              onChange={(e) => setTone(e.target.value as CopilotTone)}
              className="min-h-8 rounded-full border border-border bg-bg px-2 text-xs"
            >
              {COPILOT_TONES.map((t) => (
                <option key={t} value={t}>
                  {COPILOT_TONE_LABELS[t]}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor="copilot-language">
              Customer language
            </label>
            <select
              id="copilot-language"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="min-h-8 rounded-full border border-border bg-bg px-2 text-xs"
              title="The language replies are written and translated into"
            >
              {COPILOT_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                  {l.code === copilot.customerLanguage ? ' (customer)' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={chip}
              disabled={pending || !replyOk || !text.trim() || left === 0}
              title={`Send your reply in ${label(language)}: write it in any language, then translate`}
              onClick={() =>
                run(
                  'translate',
                  () => copilot.translateOut(text, language),
                  (r) => {
                    setUndo(r.original ?? text);
                    onText(r.text ?? text);
                    setNotice(
                      `Translated to ${label(r.language ?? language)}. Your original is kept: undo to get it back.`,
                    );
                  },
                )
              }
            >
              {spin('translate', Languages)} Translate
            </button>
            <button
              type="button"
              className={chip}
              disabled={pending || !replyOk || !text.trim() || left === 0}
              title="Fix spelling and grammar"
              onClick={() =>
                run(
                  'fix',
                  () => copilot.improve(text, 'fix'),
                  (r) => {
                    setUndo(text);
                    onText(r.text ?? text);
                  },
                )
              }
            >
              {spin('fix', Wand2)} Fix grammar
            </button>
            <button
              type="button"
              className={chip}
              disabled={pending || !replyOk || !text.trim() || left === 0}
              title="Make it shorter"
              onClick={() =>
                run(
                  'shorten',
                  () => copilot.improve(text, 'shorten'),
                  (r) => {
                    setUndo(text);
                    onText(r.text ?? text);
                  },
                )
              }
            >
              {spin('shorten', Wand2)} Shorten
            </button>
          </>
        ) : null}
        <button
          type="button"
          className={chip}
          disabled={pending || left === 0}
          title="Summary of this chat for a teammate, as an internal note you can save"
          onClick={() =>
            run(
              'summary',
              () => copilot.summarise(),
              (r) => {
                onNote(r.text ?? '');
                setNotice(
                  'Summary added to the note box. Save it as an internal note, or edit it first.',
                );
              },
            )
          }
        >
          {spin('summary', ScrollText)} Summarise
        </button>
        {copilot.untranslated > 0 ? (
          <button
            type="button"
            className={chip}
            disabled={pending || left === 0}
            title={`Show their messages in ${label(copilot.agentLanguage)} under the originals`}
            onClick={() =>
              run(
                'translate-in',
                () => copilot.translateIn(),
                (r) => {
                  if (r.translated) router.refresh();
                },
              )
            }
          >
            {spin('translate-in', Languages)} Translate their messages
          </button>
        ) : null}
        <span className="ml-auto text-[0.6875rem] text-wa-meta" data-testid="copilot-usage">
          AI {used.toLocaleString('en-IN')} of {copilot.dailyCap.toLocaleString('en-IN')} today
        </span>
        <button
          type="button"
          aria-label="Copilot language settings"
          aria-expanded={settings}
          onClick={() => setSettings((v) => !v)}
          className="grid size-8 place-items-center rounded-full text-wa-meta hover:bg-black/5"
        >
          <Settings2 aria-hidden className="size-4" />
        </button>
      </div>
      {settings ? (
        <AgentLanguageForm
          language={copilot.agentLanguage}
          autoTranslate={copilot.autoTranslate}
          save={copilot.setLanguage}
          onSaved={() => {
            setSettings(false);
            router.refresh();
          }}
        />
      ) : null}
      {mode === 'reply' && copilot.draftBlocked ? (
        <p className="text-xs text-wa-meta">{copilot.draftBlocked}</p>
      ) : null}
      {left === 0 ? (
        <p className="text-xs text-warning">
          Today&apos;s AI limit is used up. It resets at midnight (India time).
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-md bg-danger-bg px-3 py-1.5 text-xs text-danger">
          {error}
        </p>
      ) : null}
      {notice || undo ? (
        <p className="flex flex-wrap items-center gap-2 text-xs text-wa-meta" role="status">
          {notice}
          {undo != null ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 font-medium text-wa-link hover:underline"
              onClick={() => {
                onText(undo);
                setUndo(null);
                setNotice(null);
              }}
            >
              <Undo2 aria-hidden className="size-3.5" /> Undo
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

function AgentLanguageForm({
  language,
  autoTranslate,
  save,
  onSaved,
}: {
  language: string;
  autoTranslate: boolean;
  save: (language: string, autoTranslate: boolean) => Promise<CopilotResult>;
  onSaved: () => void;
}) {
  const [lang, setLang] = useState(language);
  const [auto, setAuto] = useState(autoTranslate);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg bg-bg p-2 text-xs">
      <label className="flex items-center gap-1.5">
        My language
        <select
          value={lang}
          onChange={(e) => setLang(e.target.value)}
          className="min-h-8 rounded border border-border bg-bg px-2"
        >
          {COPILOT_LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-1.5">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
        Translate customer messages automatically (uses AI actions)
      </label>
      <button
        type="button"
        disabled={pending}
        className={chip}
        onClick={() =>
          start(async () => {
            const r = await save(lang, auto);
            if (r.error) setError(r.error);
            else onSaved();
          })
        }
      >
        Save
      </button>
      {error ? <span className="text-danger">{error}</span> : null}
    </div>
  );
}

/** A button that runs a server action and shows its error, if any. */
export function AsyncButton({
  action,
  children,
  className,
}: {
  action: () => Promise<{ error?: string } | void>;
  children: React.ReactNode;
  className?: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await action();
            if (r && r.error) setError(r.error);
          })
        }
        className={
          className ??
          'inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-60'
        }
      >
        {pending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
        {children}
      </button>
      {error ? (
        <span role="alert" className="text-sm text-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}

type FormAction = (prev: FormState, form: FormData) => Promise<FormState>;
const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';
const btnCls =
  'inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';

/** Copilot and conversation-analytics switches and daily limits (AI assistant page). */
export function CopilotSettingsForm({
  action,
  current,
  canEdit,
}: {
  action: FormAction;
  current: {
    copilotEnabled: boolean;
    copilotDailyCap: number;
    insightsEnabled: boolean;
    insightsDailyCap: number;
  };
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form action={formAction} className="space-y-4" aria-label="AI copilot settings">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex items-start gap-3 rounded-lg border border-border bg-bg p-3">
          <input
            type="checkbox"
            name="copilotEnabled"
            defaultChecked={v ? v.copilotEnabled === 'on' : current.copilotEnabled}
            disabled={!canEdit}
            className="mt-1 size-5"
          />
          <span>
            <span className="block font-medium">Copilot in the inbox</span>
            <span className="block text-sm text-fg-muted">
              Draft reply, Summarise, Translate and Improve buttons for your team. Drafts are never
              sent on their own.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-lg border border-border bg-bg p-3">
          <input
            type="checkbox"
            name="insightsEnabled"
            defaultChecked={v ? v.insightsEnabled === 'on' : current.insightsEnabled}
            disabled={!canEdit}
            className="mt-1 size-5"
          />
          <span>
            <span className="block font-medium">Conversation analytics</span>
            <span className="block text-sm text-fg-muted">
              Tags each conversation when it is closed and every night: topic, sentiment, resolved,
              AI or team.
            </span>
          </span>
        </label>
        <div>
          <label htmlFor="copilot-cap" className="block text-sm font-medium">
            Copilot actions per day (whole team)
          </label>
          <input
            id="copilot-cap"
            name="copilotDailyCap"
            type="number"
            min={1}
            max={10000}
            defaultValue={v?.copilotDailyCap ?? current.copilotDailyCap}
            disabled={!canEdit}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="insights-cap" className="block text-sm font-medium">
            Conversations tagged per day
          </label>
          <input
            id="insights-cap"
            name="insightsDailyCap"
            type="number"
            min={0}
            max={5000}
            defaultValue={v?.insightsDailyCap ?? current.insightsDailyCap}
            disabled={!canEdit}
            className={inputCls}
          />
        </div>
      </div>
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="rounded-md bg-success-bg p-3 text-sm text-success">
          Saved.
        </p>
      ) : null}
      {canEdit ? (
        <button type="submit" disabled={pending} className={btnCls}>
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

/** Adds a topic to the conversation-analytics list. */
export function InsightTopicForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2" aria-label="Add a topic">
      <div>
        <label htmlFor="topic-label" className="block text-sm font-medium">
          New topic
        </label>
        <input
          id="topic-label"
          name="label"
          maxLength={40}
          required
          defaultValue={state.ok ? '' : (state.values?.label ?? '')}
          placeholder="e.g. Sizing"
          className={inputCls}
        />
      </div>
      <button type="submit" disabled={pending} className={btnCls}>
        Add topic
      </button>
      {state.error ? (
        <p role="alert" className="w-full text-sm text-danger">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
