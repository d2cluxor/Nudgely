import { AlertTriangle, CheckCircle2, Info, OctagonX, Sparkles } from 'lucide-react';
import type { TemplateAiCheck } from '@nudgely/core/campaign-score';
import type { CampaignScoreView } from '@nudgely/db';
import { AsyncButton } from './copilot';

const ICON = { error: OctagonX, warning: AlertTriangle, info: Info, ok: CheckCircle2 } as const;
const INK = {
  error: 'text-danger',
  warning: 'text-warning',
  info: 'text-fg-muted',
  ok: 'text-success',
} as const;
const GRADE = {
  good: { label: 'Good to send', cls: 'bg-success-bg text-success' },
  fair: { label: 'Check the warnings', cls: 'bg-warning-bg text-warning' },
  poor: { label: 'Fix before sending', cls: 'bg-danger-bg text-danger' },
} as const;
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

/**
 * Pre-send score (A4) on the campaign review and in the approval step: 0–100 with plain
 * reasons. Only errors block sending; warnings are advice.
 */
export function CampaignScorePanel({
  score,
  runAiCheck,
}: {
  score: CampaignScoreView;
  /** Runs the AI template check (one copilot action); omitted when the role cannot. */
  runAiCheck?: () => Promise<{ error?: string } | void>;
}) {
  const g = GRADE[score.grade];
  return (
    <section
      aria-labelledby="score-title"
      className="space-y-3 rounded-lg border border-border bg-surface p-5"
      data-testid="campaign-score"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="score-title" className="flex-1 font-semibold">
          Pre-send score
        </h2>
        <span className="text-3xl font-semibold tabular-nums" data-testid="campaign-score-value">
          {score.score}
          <span className="text-base font-normal text-fg-muted">/100</span>
        </span>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${g.cls}`}>{g.label}</span>
      </div>
      {score.blocked ? (
        <p role="alert" className="rounded-md bg-danger-bg p-2 text-sm text-danger">
          It cannot be sent until the errors below are fixed.
        </p>
      ) : null}
      <ul className="space-y-1.5 text-sm">
        {score.items.map((i) => {
          const Icon = ICON[i.level];
          return (
            <li key={i.key} className="flex gap-2">
              <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${INK[i.level]}`} />
              <span>
                <span className="sr-only">{i.level}: </span>
                {i.message}
                {i.fix ? <span className="text-fg-muted"> {i.fix}</span> : null}
                {i.points ? <span className="text-xs text-fg-muted"> (−{i.points})</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3 text-xs text-fg-muted">
        {score.aiChecked ? (
          <span>Includes the AI check of the template text.</span>
        ) : runAiCheck ? (
          <AsyncButton action={runAiCheck}>
            <Sparkles aria-hidden className="size-4" /> Check the template with AI
          </AsyncButton>
        ) : (
          <span>The AI template check has not been run.</span>
        )}
        {score.approval ? (
          <span data-testid="campaign-score-approval">
            Score at approval: {score.approval.score}/100
            {score.approval.by ? `, approved by ${score.approval.by}` : ''} on{' '}
            {timeFmt.format(score.approval.at)}.
          </span>
        ) : null}
      </div>
    </section>
  );
}

/** Rule checks and the AI check of a template's text (A4), on the template editor. */
export function TemplatePrecheckPanel({
  rules,
  ai,
  checkedAt,
  runAiCheck,
}: {
  rules: TemplateAiCheck;
  ai: TemplateAiCheck | null;
  checkedAt: Date | null;
  runAiCheck?: () => Promise<{ error?: string } | void>;
}) {
  const list = (c: TemplateAiCheck) => (
    <ul className="space-y-1.5 text-sm">
      {c.risks.map((r) => (
        <li key={r.reason} className="flex gap-2">
          {r.likelihood === 'low' ? (
            <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-muted" />
          ) : (
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          )}
          <span>
            {r.reason}{' '}
            <span className="text-fg-muted">
              ({r.likelihood} risk) {r.suggestion}
            </span>
          </span>
        </li>
      ))}
      {c.spammyWords.length ? (
        <li className="flex gap-2">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          Spammy wording: {c.spammyWords.join(', ')}.
        </li>
      ) : null}
      {c.missingOptOut ? (
        <li className="flex gap-2">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          No opt-out wording. Add a footer such as “Reply STOP to unsubscribe”.
        </li>
      ) : null}
      {!c.risks.length && !c.spammyWords.length && !c.missingOptOut ? (
        <li className="flex gap-2">
          <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          Nothing Meta is likely to object to.
        </li>
      ) : null}
    </ul>
  );
  return (
    <section
      aria-labelledby="precheck-title"
      className="space-y-3 rounded-lg border border-border bg-surface p-5"
      data-testid="template-precheck"
    >
      <h2 id="precheck-title" className="font-semibold">
        Pre-check
      </h2>
      <p className="text-sm text-fg-muted">
        Quick checks of the saved version before you submit or send it.
      </p>
      {list(rules)}
      <div className="border-t border-border pt-3">
        <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
          <Sparkles aria-hidden className="size-4" /> AI check
        </h3>
        {ai ? (
          <>
            <p className="mb-2 text-sm">
              {ai.summary} Tone: {ai.tone}.
              {checkedAt ? (
                <span className="text-fg-muted"> Checked {timeFmt.format(checkedAt)}.</span>
              ) : null}
            </p>
            {list(ai)}
          </>
        ) : (
          <p className="text-sm text-fg-muted">
            Not run on this version yet. It looks for likely Meta rejection reasons, spammy words,
            missing opt-out wording and tone (one AI action).
          </p>
        )}
        {runAiCheck ? (
          <div className="mt-3">
            <AsyncButton action={runAiCheck}>
              <Sparkles aria-hidden className="size-4" /> {ai ? 'Check again' : 'Check with AI'}
            </AsyncButton>
          </div>
        ) : null}
      </div>
    </section>
  );
}
