'use client';

import { startTransition, useActionState, useRef, useState } from 'react';
import { Mic, PhoneCall, PhoneOff, Play } from 'lucide-react';
import {
  VOICE_LANGUAGE_INFO,
  VOICE_LANGUAGES,
  VOICE_LIMITS,
  VOICE_OPTIONS,
  VOICE_OUTCOME_LABELS,
  VOICE_PURPOSE_INFO,
  VOICE_PURPOSES,
  WEEK_DAYS,
  type InboundMode,
  type VoiceAgentSettings,
  type VoiceLanguage,
  type VoiceSessionPurpose,
} from '@nudgely/core';
import {
  endVoiceTestAction,
  runVoiceSampleAction,
  speakVoiceAction,
  startVoiceTestAction,
  voiceTestTurnAction,
  type VoiceFormState,
} from '@/app/voice-agent-actions';

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const label = 'block text-sm font-medium';
const box = 'space-y-4 rounded-lg border border-border bg-surface p-4';
const dayShort = (d: string) => d.charAt(0) + d.slice(1, 3).toLowerCase();

const MODES: { id: InboundMode; label: string }[] = [
  { id: 'off', label: 'Never: only my team answers' },
  { id: 'no_answer', label: 'When nobody on my team picks up (and when we are closed)' },
  { id: 'outside_hours', label: 'Only when we are closed' },
  { id: 'always', label: 'Always, straight away' },
];

export function VoiceAgentForm({
  action,
  initial,
  canEdit,
}: {
  action: (prev: VoiceFormState, form: FormData) => Promise<VoiceFormState>;
  initial: VoiceAgentSettings;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [s, setS] = useState<VoiceAgentSettings>(initial);
  const set = (patch: Partial<VoiceAgentSettings>) => setS((x) => ({ ...x, ...patch }));
  const hoursFor = (day: string) => s.teamHours.find((h) => h.day === day);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData();
        data.set('settings', JSON.stringify(s));
        startTransition(() => formAction(data));
      }}
      className="space-y-5"
      data-testid="voice-agent-form"
    >
      <fieldset disabled={!canEdit} className="space-y-5">
        <label className="flex items-start gap-3 rounded-lg border border-border bg-surface p-4">
          <input
            type="checkbox"
            className="mt-1 size-4"
            checked={s.enabled}
            onChange={(e) => set({ enabled: e.target.checked })}
          />
          <span>
            <span className="font-medium">Voice agent on</span>
            <span className="block text-sm text-fg-muted">
              Off means the agent never answers or calls, whatever is set below.
            </span>
          </span>
        </label>

        <section className={box}>
          <h3 className="font-semibold">Customer calls</h3>
          <label className={label}>
            When should the agent answer?
            <select
              className={input}
              value={s.inbound.mode}
              onChange={(e) =>
                set({ inbound: { ...s.inbound, mode: e.target.value as InboundMode } })
              }
            >
              {MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          {s.inbound.mode === 'no_answer' ? (
            <label className={label}>
              Let it ring for your team this many seconds first
              <input
                type="number"
                className={input}
                min={VOICE_LIMITS.ringSeconds[0]}
                max={VOICE_LIMITS.ringSeconds[1]}
                value={s.inbound.ringSeconds}
                onChange={(e) =>
                  set({ inbound: { ...s.inbound, ringSeconds: Number(e.target.value) } })
                }
              />
            </label>
          ) : null}
          <div>
            <p className={label}>Team hours ({s.timezone})</p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {WEEK_DAYS.map((d) => {
                const h = hoursFor(d);
                return (
                  <div key={d} className="flex items-center gap-2 text-sm">
                    <label className="flex w-16 items-center gap-1">
                      <input
                        type="checkbox"
                        checked={Boolean(h)}
                        onChange={(e) =>
                          set({
                            teamHours: e.target.checked
                              ? [...s.teamHours, { day: d, open: '10:00', close: '19:00' }]
                              : s.teamHours.filter((x) => x.day !== d),
                          })
                        }
                      />
                      {dayShort(d)}
                    </label>
                    {h ? (
                      <>
                        <input
                          type="time"
                          aria-label={`${dayShort(d)} opens`}
                          className="rounded border border-border-input bg-bg px-2"
                          value={h.open}
                          onChange={(e) =>
                            set({
                              teamHours: s.teamHours.map((x) =>
                                x.day === d ? { ...x, open: e.target.value } : x,
                              ),
                            })
                          }
                        />
                        –
                        <input
                          type="time"
                          aria-label={`${dayShort(d)} closes`}
                          className="rounded border border-border-input bg-bg px-2"
                          value={h.close}
                          onChange={(e) =>
                            set({
                              teamHours: s.teamHours.map((x) =>
                                x.day === d ? { ...x, close: e.target.value } : x,
                              ),
                            })
                          }
                        />
                      </>
                    ) : (
                      <span className="text-fg-subtle">Closed</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <section className={box}>
          <h3 className="font-semibold">Calls the agent places</h3>
          <p className="text-sm text-fg-muted">
            Only to customers who allowed calls on WhatsApp, never to anyone who opted out. Cart
            calls also need marketing consent and the customer’s own “Allow calls”, and respect your
            quiet hours and hold-out group.
          </p>
          {VOICE_PURPOSES.map((p) => (
            <div key={p} className="flex flex-wrap items-start gap-3 border-t border-border pt-3">
              <label className="flex flex-1 items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={s.purposes[p].enabled}
                  onChange={(e) =>
                    set({
                      purposes: {
                        ...s.purposes,
                        [p]: { ...s.purposes[p], enabled: e.target.checked },
                      },
                    })
                  }
                />
                <span>
                  <span className="font-medium">{VOICE_PURPOSE_INFO[p].label}</span>
                  <span className="block text-sm text-fg-muted">
                    {VOICE_PURPOSE_INFO[p].description}
                  </span>
                </span>
              </label>
              <label className="text-sm">
                Wait (hours)
                <input
                  type="number"
                  className="ml-2 w-20 rounded border border-border-input bg-bg px-2"
                  min={VOICE_LIMITS.waitHours[0]}
                  max={VOICE_LIMITS.waitHours[1]}
                  value={s.purposes[p].waitHours}
                  onChange={(e) =>
                    set({
                      purposes: {
                        ...s.purposes,
                        [p]: { ...s.purposes[p], waitHours: Number(e.target.value) },
                      },
                    })
                  }
                />
              </label>
            </div>
          ))}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Calling hours from
              <input
                type="time"
                className={input}
                value={s.outbound.start}
                onChange={(e) => set({ outbound: { ...s.outbound, start: e.target.value } })}
              />
            </label>
            <label className={label}>
              to (latest 21:00)
              <input
                type="time"
                className={input}
                value={s.outbound.end}
                onChange={(e) => set({ outbound: { ...s.outbound, end: e.target.value } })}
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-3 text-sm">
            {WEEK_DAYS.map((d) => (
              <label key={d} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={s.outbound.days.includes(d)}
                  onChange={(e) =>
                    set({
                      outbound: {
                        ...s.outbound,
                        days: e.target.checked
                          ? [...s.outbound.days, d]
                          : s.outbound.days.filter((x) => x !== d),
                      },
                    })
                  }
                />
                {dayShort(d)}
              </label>
            ))}
          </div>
          <label className={label}>
            Tries per order
            <select
              className={input}
              value={s.maxAttempts}
              onChange={(e) => set({ maxAttempts: Number(e.target.value) })}
            >
              <option value={1}>1</option>
              <option value={2}>2 (second try 3 hours later)</option>
            </select>
          </label>
        </section>

        <section className={box}>
          <h3 className="font-semibold">Limits</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Longest call (seconds)
              <input
                type="number"
                className={input}
                min={VOICE_LIMITS.maxCallSeconds[0]}
                max={VOICE_LIMITS.maxCallSeconds[1]}
                value={s.maxCallSeconds}
                onChange={(e) => set({ maxCallSeconds: Number(e.target.value) })}
              />
            </label>
            <label className={label}>
              Calls the agent places per day
              <input
                type="number"
                className={input}
                min={VOICE_LIMITS.dailyCap[0]}
                max={VOICE_LIMITS.dailyCap[1]}
                value={s.dailyCap}
                onChange={(e) => set({ dailyCap: Number(e.target.value) })}
              />
              <span className="text-xs text-fg-subtle">
                Customer calls the agent answers are not counted and never blocked by this.
              </span>
            </label>
          </div>
        </section>

        <section className={box}>
          <h3 className="font-semibold">Voice, language and script</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Agent’s name
              <input
                className={input}
                maxLength={VOICE_LIMITS.nameChars}
                value={s.persona.name}
                onChange={(e) => set({ persona: { ...s.persona, name: e.target.value } })}
              />
            </label>
            <label className={label}>
              Voice
              <select
                className={input}
                value={s.voice}
                onChange={(e) => set({ voice: e.target.value })}
              >
                {VOICE_OPTIONS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div>
            <p className={label}>Languages it may speak</p>
            <div className="mt-1 flex flex-wrap gap-3 text-sm">
              {VOICE_LANGUAGES.map((l) => (
                <label key={l} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={s.language.allowed.includes(l)}
                    onChange={(e) =>
                      set({
                        language: {
                          ...s.language,
                          allowed: e.target.checked
                            ? [...s.language.allowed, l]
                            : s.language.allowed.filter((x) => x !== l),
                        },
                      })
                    }
                  />
                  {VOICE_LANGUAGE_INFO[l].label}
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-fg-subtle">
              English, Hindi and Hinglish are fully supported. For the others the agent speaks the
              language, but its fixed lines (like the AI notice) are in English.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={label}>
              Starts in
              <select
                className={input}
                value={s.language.default}
                onChange={(e) =>
                  set({ language: { ...s.language, default: e.target.value as VoiceLanguage } })
                }
              >
                {s.language.allowed.map((l) => (
                  <option key={l} value={l}>
                    {VOICE_LANGUAGE_INFO[l].label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 pt-6 text-sm">
              <input
                type="checkbox"
                checked={s.language.autoSwitch}
                onChange={(e) => set({ language: { ...s.language, autoSwitch: e.target.checked } })}
              />
              Switch to the customer’s language
            </label>
          </div>
          <label className={label}>
            Script and instructions (optional)
            <textarea
              className={`${input} min-h-28 py-2`}
              maxLength={VOICE_LIMITS.instructionsChars}
              placeholder="e.g. Be warm and brief. Mention free returns within 7 days if asked."
              value={s.persona.instructions}
              onChange={(e) => set({ persona: { ...s.persona, instructions: e.target.value } })}
            />
          </label>
          <p className="text-xs text-fg-subtle">
            The agent answers from your AI assistant’s knowledge base and the customer’s orders.
          </p>
        </section>

        <section className={box}>
          <h3 className="font-semibold">What the agent may do</h3>
          {(
            [
              ['confirmCod', 'Confirm a COD order when the customer says yes'],
              ['cancelCod', 'Cancel a COD order when the customer asks (before it ships)'],
              ['updateAddress', 'Take a new delivery address and pass it to your team'],
            ] as const
          ).map(([k, text]) => (
            <label key={k} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={s.actions[k]}
                onChange={(e) => set({ actions: { ...s.actions, [k]: e.target.checked } })}
              />
              {text}
            </label>
          ))}
          <p className="text-xs text-fg-subtle">
            It always reads the change back and waits for a clear “yes”. It can always hand over to
            your team, and it never takes card, UPI PIN, OTP or bank details.
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={s.recording}
              onChange={(e) => set({ recording: e.target.checked })}
            />
            <span>
              Record calls. The agent then starts with “This call is handled by an AI assistant and
              may be recorded”, and WhatsApp plays its own recording notice. Without this it still
              says the call is handled by an AI assistant.
            </span>
          </label>
        </section>
      </fieldset>

      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved.
        </p>
      ) : null}
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only owners and admins can change these settings.</p>
      )}
    </form>
  );
}

type Line = { from: 'agent' | 'customer' | 'system'; text: string };

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  start(): void;
}

/** Settings → Voice agent → Try a call: a sandbox call in the browser. Nothing changes, nothing is charged. */
export function VoiceTestCall({
  slug,
  languages,
  defaultLanguage,
  voice,
  samples,
}: {
  slug: string;
  languages: VoiceLanguage[];
  defaultLanguage: VoiceLanguage;
  voice: string;
  samples: { id: string; label: string }[];
}) {
  const [purpose, setPurpose] = useState<VoiceSessionPurpose>('cod_confirmation');
  const [language, setLanguage] = useState<VoiceLanguage>(defaultLanguage);
  const [session, setSession] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const speechLang = useRef('en-IN');

  async function speak(say: string, lang: VoiceLanguage) {
    if (!say) return;
    const r = await speakVoiceAction(slug, say, lang, voice).catch(() => ({ audio: null }));
    if (r.audio) {
      void new Audio(r.audio).play().catch(() => undefined);
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      const u = new SpeechSynthesisUtterance(say);
      u.lang = VOICE_LANGUAGE_INFO[lang].speech;
      window.speechSynthesis.speak(u);
    }
  }

  async function start() {
    setBusy(true);
    setError(null);
    setResult(null);
    const r = await startVoiceTestAction(slug, purpose, language);
    setBusy(false);
    if (r.error || !r.sessionId) return setError(r.error ?? 'Could not start the test call.');
    setSession(r.sessionId);
    speechLang.current = r.speechLanguage ?? 'en-IN';
    setLines([{ from: 'agent', text: r.opening ?? '' }]);
    void speak(r.opening ?? '', r.language ?? language);
  }

  async function send(said: string) {
    if (!session || !said.trim()) return;
    setBusy(true);
    setText('');
    setLines((x) => [...x, { from: 'customer', text: said }]);
    const r = await voiceTestTurnAction(slug, session, said);
    setBusy(false);
    if (r.error) return setError(r.error);
    const extra: Line[] = [];
    if (r.action) extra.push({ from: 'system', text: `Action: ${r.action.replace(/_/g, ' ')}` });
    if (r.handover) extra.push({ from: 'system', text: `Handed to the team: ${r.handover}` });
    setLines((x) => [...x, ...extra, ...(r.say ? [{ from: 'agent' as const, text: r.say }] : [])]);
    if (r.speechLanguage) speechLang.current = r.speechLanguage;
    void speak(r.say ?? '', r.language ?? language);
    if (r.end) await end();
  }

  async function end() {
    if (!session) return;
    const r = await endVoiceTestAction(slug, session);
    setSession(null);
    if (r.outcome) setResult(`${VOICE_OUTCOME_LABELS[r.outcome]}: ${r.summary ?? ''}`);
  }

  function listen() {
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Rec = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Rec) return setError('This browser cannot listen. Type what the customer says instead.');
    const rec = new Rec();
    rec.lang = speechLang.current;
    rec.interimResults = false;
    rec.onresult = (e) => {
      const said = e.results[0]?.[0]?.transcript ?? '';
      if (said) void send(said);
    };
    rec.onend = () => setListening(false);
    setListening(true);
    rec.start();
  }

  async function sample(id: string) {
    setBusy(true);
    setError(null);
    setResult(null);
    setSession(null);
    const r = await runVoiceSampleAction(slug, id);
    setBusy(false);
    if ('error' in r && r.error) return setError(r.error);
    if (!('turns' in r)) return;
    const out: Line[] = [{ from: 'agent', text: r.opening }];
    for (const t of r.turns) {
      out.push({ from: 'customer', text: t.customer });
      if (t.action) out.push({ from: 'system', text: `Action: ${t.action.replace(/_/g, ' ')}` });
      if (t.handover) out.push({ from: 'system', text: `Handed to the team: ${t.handover}` });
      if (t.agent) out.push({ from: 'agent', text: t.agent });
    }
    setLines(out);
    if (r.outcome) setResult(`${VOICE_OUTCOME_LABELS[r.outcome]}: ${r.summary ?? ''}`);
  }

  return (
    <section className={box} aria-labelledby="voice-test" data-testid="voice-test-call">
      <h2 id="voice-test" className="flex items-center gap-2 text-lg font-semibold">
        <PhoneCall aria-hidden className="size-5" /> Try a call
      </h2>
      <p className="text-sm text-fg-muted">
        Play the customer: speak (Chrome) or type. This uses a made-up order and changes nothing.
        Save your settings first to try them.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className={label}>
          About
          <select
            className={input}
            value={purpose}
            disabled={Boolean(session)}
            onChange={(e) => setPurpose(e.target.value as VoiceSessionPurpose)}
          >
            {(['inbound', ...VOICE_PURPOSES] as VoiceSessionPurpose[]).map((p) => (
              <option key={p} value={p}>
                {VOICE_PURPOSE_INFO[p].label}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Language
          <select
            className={input}
            value={language}
            disabled={Boolean(session)}
            onChange={(e) => setLanguage(e.target.value as VoiceLanguage)}
          >
            {languages.map((l) => (
              <option key={l} value={l}>
                {VOICE_LANGUAGE_INFO[l].label}
              </option>
            ))}
          </select>
        </label>
        {session ? (
          <button
            type="button"
            onClick={() => void end()}
            className="flex min-h-10 items-center gap-1 rounded-md border border-border px-3 text-sm"
          >
            <PhoneOff aria-hidden className="size-4" /> Hang up
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void start()}
            className="flex min-h-10 items-center gap-1 rounded-md bg-primary px-3 text-sm font-medium text-primary-fg disabled:opacity-60"
          >
            <PhoneCall aria-hidden className="size-4" /> Start test call
          </button>
        )}
      </div>

      {lines.length ? (
        <ol className="space-y-2 rounded-md bg-surface-2 p-3 text-sm" aria-live="polite">
          {lines.map((l, i) => (
            <li
              key={i}
              className={
                l.from === 'system'
                  ? 'text-xs text-fg-subtle'
                  : l.from === 'customer'
                    ? 'text-right'
                    : ''
              }
            >
              {l.from === 'system' ? (
                l.text
              ) : (
                <>
                  <span className="font-medium">{l.from === 'agent' ? 'Agent' : 'You'}: </span>
                  {l.text}
                </>
              )}
            </li>
          ))}
        </ol>
      ) : null}

      {session ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send(text);
          }}
        >
          <input
            className={`${input} mt-0`}
            aria-label="What the customer says"
            placeholder="e.g. Haan ji, confirm kar do"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={busy}
          />
          <button
            type="button"
            onClick={listen}
            disabled={busy || listening}
            aria-label="Speak"
            className="min-h-10 rounded-md border border-border px-3"
          >
            <Mic aria-hidden className="size-4" />
          </button>
          <button
            type="submit"
            disabled={busy}
            className="min-h-10 rounded-md bg-primary px-3 text-sm text-primary-fg disabled:opacity-60"
          >
            Say
          </button>
        </form>
      ) : null}

      {result ? (
        <p role="status" className="text-sm text-success">
          {result}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div>
        <p className={label}>Or play a sample</p>
        <div className="mt-1 flex flex-wrap gap-2">
          {samples.map((s) => (
            <button
              key={s.id}
              type="button"
              disabled={busy}
              onClick={() => void sample(s.id)}
              className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs"
            >
              <Play aria-hidden className="size-3" /> {s.label}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
