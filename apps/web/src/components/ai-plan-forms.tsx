'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  CheckCircle2,
  Loader2,
  Megaphone,
  Route,
  Send,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  applyAiPlanAction,
  createAiPlanAction,
  discardAiPlanAction,
  refineAiPlanAction,
} from '@/app/ai-plan-actions';

type Kind = 'campaign' | 'journey';

const primary =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const secondary =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-border-input px-4 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';
const chip =
  'inline-flex min-h-9 items-center rounded-full border border-border bg-bg px-3 text-left text-sm text-fg-muted hover:border-primary hover:text-fg disabled:opacity-60';

const EXAMPLES: Array<{ kind: Kind; text: string }> = [
  { kind: 'campaign', text: 'Diwali sale: 20% off for repeat buyers' },
  { kind: 'campaign', text: "Win back customers who haven't ordered in 3 months" },
  { kind: 'campaign', text: 'Early access to the new collection for our VIP customers' },
  { kind: 'journey', text: 'Welcome series for new subscribers' },
  { kind: 'journey', text: 'Cart recovery with a 10% code' },
  { kind: 'journey', text: 'Reorder reminder when customers are about to run out' },
];

const STEPS: Record<'create' | 'refine', string[]> = {
  create: [
    'Reading your audience, cohorts and past campaign results…',
    'Picking who should get it…',
    'Writing the WhatsApp message…',
    'Choosing the best time to send…',
    'Checking segment rules, template rules and quiet hours…',
    'Polishing the draft…',
  ],
  refine: [
    'Reading your changes…',
    'Rewriting the draft…',
    'Checking it again…',
    'Polishing the draft…',
  ],
};

/** Shown while the agent works: it can take 10–40 seconds with Claude. */
export function AiPlanThinking({ mode }: { mode: 'create' | 'refine' }) {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const steps = STEPS[mode];
  const step = steps[Math.min(Math.floor(secs / 5), steps.length - 1)];
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="ai-plan-progress"
      className="rounded-lg border border-primary/30 bg-primary/5 p-4"
    >
      <p className="flex items-center gap-2 font-medium">
        <Loader2 aria-hidden className="size-5 animate-spin text-primary" />
        {step}
      </p>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-1000 ease-out"
          style={{ width: `${Math.min(95, 8 + secs * 2.5)}%` }}
        />
      </div>
      <p className="mt-2 text-xs text-fg-muted">
        {secs}s · This usually takes 10 to 40 seconds. You can keep this tab open.
      </p>
    </div>
  );
}

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {error}
    </p>
  );
}

export function AiPlanGoalForm({
  slug,
  initialKind,
  canJourney,
  canWrite,
  usage,
}: {
  slug: string;
  initialKind: Kind;
  canJourney: boolean;
  canWrite: boolean;
  usage: { usedToday: number; dailyLimit: number };
}) {
  const router = useRouter();
  const [kind, setKind] = useState<Kind>(canJourney ? initialKind : 'campaign');
  const [goal, setGoal] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const left = Math.max(0, usage.dailyLimit - usage.usedToday);
  const disabled = !canWrite || left === 0 || pending;

  const submit = () => {
    setError(null);
    start(async () => {
      let r: Awaited<ReturnType<typeof createAiPlanAction>>;
      try {
        r = await createAiPlanAction(slug, kind, goal);
      } catch {
        setError(
          'The request did not finish. Check your connection and try again. If the agent was slow, reload the page to see whether it finished.',
        );
        return;
      }
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setGoal('');
      router.push(`/w/${slug}/campaigns/ai?plan=${r.id}`);
    });
  };

  const kindBtn = (k: Kind, label: string, Icon: typeof Megaphone, hint: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={kind === k}
      data-testid={`ai-plan-kind-${k}`}
      disabled={pending || (k === 'journey' && !canJourney)}
      onClick={() => setKind(k)}
      className={`flex flex-1 items-start gap-2 rounded-md border p-3 text-left disabled:opacity-60 ${
        kind === k
          ? 'border-primary bg-primary/5 ring-1 ring-primary'
          : 'border-border bg-bg hover:bg-surface-2'
      }`}
    >
      <Icon aria-hidden className={`mt-0.5 size-5 ${kind === k ? 'text-primary' : ''}`} />
      <span>
        <span className="block font-medium">{label}</span>
        <span className="block text-xs text-fg-muted">{hint}</span>
      </span>
    </button>
  );

  return (
    <form
      className="space-y-4"
      aria-label="Describe your goal"
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled && goal.trim()) submit();
      }}
    >
      <div role="radiogroup" aria-label="What to draft" className="flex flex-col gap-2 sm:flex-row">
        {kindBtn('campaign', 'Campaign', Megaphone, 'One broadcast to a segment')}
        {kindBtn('journey', 'Journey', Route, 'Automatic messages after a store event')}
      </div>
      <div>
        <label htmlFor="ai-plan-goal" className="block text-sm font-medium">
          What do you want to achieve?
        </label>
        <textarea
          id="ai-plan-goal"
          data-testid="ai-plan-goal"
          rows={3}
          maxLength={600}
          value={goal}
          disabled={!canWrite || pending}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !disabled && goal.trim()) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={
            kind === 'journey'
              ? 'e.g. Remind people who left items in their cart, with a 10% code on the second message'
              : 'e.g. Diwali sale, 20% off for customers who have ordered at least twice'
          }
          className="mt-1 block w-full rounded-md border border-border-input bg-bg p-3 shadow-xs disabled:opacity-70"
        />
      </div>
      <div>
        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-fg-subtle">
          Try an example
        </p>
        <div className="flex flex-wrap gap-2">
          {EXAMPLES.filter((x) => canJourney || x.kind === 'campaign').map((x) => (
            <button
              key={x.text}
              type="button"
              data-testid="ai-plan-example"
              disabled={!canWrite || pending}
              onClick={() => {
                setKind(x.kind);
                setGoal(x.text);
              }}
              className={chip}
            >
              {x.kind === 'journey' ? (
                <Route aria-hidden className="mr-1.5 size-3.5" />
              ) : (
                <Megaphone aria-hidden className="mr-1.5 size-3.5" />
              )}
              {x.text}
            </button>
          ))}
        </div>
      </div>
      <ErrorLine error={error} />
      {pending ? <AiPlanThinking mode="create" /> : null}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          data-testid="ai-plan-create"
          disabled={disabled || !goal.trim()}
          className={primary}
        >
          {pending ? (
            <Loader2 aria-hidden className="size-4 animate-spin" />
          ) : (
            <Wand2 aria-hidden className="size-4" />
          )}
          {pending ? 'Drafting…' : kind === 'journey' ? 'Draft journey' : 'Draft campaign'}
        </button>
        <p
          data-testid="ai-plan-usage"
          className={`text-sm ${left === 0 ? 'text-warning' : 'text-fg-muted'}`}
        >
          {left === 0
            ? `You have used all ${usage.dailyLimit} drafts for today. Try again tomorrow.`
            : `${left} of ${usage.dailyLimit} drafts left today`}
        </p>
      </div>
      {!canWrite ? (
        <p className="text-sm text-fg-muted">Your role can view plans but not draft new ones.</p>
      ) : null}
    </form>
  );
}

const REFINE_CHIPS = ['Make it shorter', 'Write it in Hinglish', 'Send tomorrow evening'];

export function AiPlanRefine({
  slug,
  id,
  kind,
  disabled,
}: {
  slug: string;
  id: string;
  kind: Kind;
  disabled: boolean;
}) {
  const router = useRouter();
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const chips =
    kind === 'campaign' ? [...REFINE_CHIPS, 'Add an A/B test'] : REFINE_CHIPS.slice(0, 2);

  const submit = (text: string) => {
    if (!text.trim()) return;
    setError(null);
    start(async () => {
      let r: Awaited<ReturnType<typeof refineAiPlanAction>>;
      try {
        r = await refineAiPlanAction(slug, id, text);
      } catch {
        setError(
          'The request did not finish. Check your connection and try again. If the agent was slow, reload the page to see whether it finished.',
        );
        return;
      }
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setMessage('');
      router.refresh();
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {chips.map((c) => (
          <button
            key={c}
            type="button"
            disabled={disabled || pending}
            onClick={() => submit(c)}
            className={chip}
          >
            {c}
          </button>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit(message);
        }}
      >
        <label htmlFor="ai-plan-refine-input" className="sr-only">
          Ask for changes
        </label>
        <input
          id="ai-plan-refine-input"
          data-testid="ai-plan-refine-input"
          value={message}
          maxLength={600}
          disabled={disabled || pending}
          onChange={(e) => setMessage(e.target.value)}
          placeholder='e.g. "only Mumbai", "friendlier tone", "add a Shop now button"'
          className="block min-h-11 w-full flex-1 rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70"
        />
        <button
          type="submit"
          data-testid="ai-plan-refine"
          disabled={disabled || pending || !message.trim()}
          className={primary}
        >
          {pending ? (
            <Loader2 aria-hidden className="size-4 animate-spin" />
          ) : (
            <Send aria-hidden className="size-4" />
          )}
          <span className="hidden sm:inline">{pending ? 'Updating…' : 'Update'}</span>
        </button>
      </form>
      <ErrorLine error={error} />
      {pending ? <AiPlanThinking mode="refine" /> : null}
    </div>
  );
}

export function AiPlanActions({
  slug,
  id,
  kind,
  canApply,
  canDiscard,
  hasIssues,
}: {
  slug: string;
  id: string;
  kind: Kind;
  canApply: boolean;
  canDiscard: boolean;
  hasIssues: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [which, setWhich] = useState<'apply' | 'discard' | null>(null);

  const run = (what: 'apply' | 'discard') => {
    if (
      what === 'discard' &&
      !window.confirm('Discard this plan? Any drafts already created from it stay in your lists.')
    )
      return;
    setError(null);
    setWhich(what);
    start(async () => {
      let r: { ok: true } | { ok: false; error: string };
      try {
        r =
          what === 'apply'
            ? await applyAiPlanAction(slug, id)
            : await discardAiPlanAction(slug, id);
      } catch {
        setError(
          'The request did not finish. Check your connection and try again. If the agent was slow, reload the page to see whether it finished.',
        );
        return;
      }
      if (!r.ok) {
        setError(r.error);
        return;
      }
      router.refresh();
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {canApply ? (
          <button
            type="button"
            data-testid="ai-plan-apply"
            disabled={pending}
            onClick={() => run('apply')}
            className={primary}
          >
            {pending && which === 'apply' ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <CheckCircle2 aria-hidden className="size-4" />
            )}
            {pending && which === 'apply'
              ? 'Creating drafts…'
              : kind === 'journey'
                ? 'Create journey draft'
                : 'Create campaign draft'}
          </button>
        ) : null}
        {canDiscard ? (
          <button
            type="button"
            data-testid="ai-plan-discard"
            disabled={pending}
            onClick={() => run('discard')}
            className={secondary}
          >
            <Trash2 aria-hidden className="size-4" />
            {pending && which === 'discard' ? 'Discarding…' : 'Discard'}
          </button>
        ) : null}
      </div>
      {canApply ? (
        <p className="flex items-start gap-1.5 text-xs text-fg-muted">
          <Sparkles aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          {kind === 'journey'
            ? 'Creates a journey (switched off) and WhatsApp template drafts. Templates are not submitted to Meta.'
            : 'Creates a segment, WhatsApp template draft(s) and a campaign draft. Templates are not submitted to Meta and the campaign is not scheduled.'}
          {hasIssues ? ' Fix the issues above in the drafts before you submit or schedule.' : ''}
        </p>
      ) : null}
      <ErrorLine error={error} />
    </div>
  );
}
