import type { Metadata } from 'next';
import Link from 'next/link';
import {
  ArrowLeft,
  Bot,
  CalendarClock,
  CircleAlert,
  Clock3,
  ExternalLink,
  IndianRupee,
  Lightbulb,
  Megaphone,
  Route,
  Send,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  UserRound,
  Users,
} from 'lucide-react';
import { TRIGGER_LABELS, can } from '@nudgely/core';
import {
  planToTemplateDraft,
  type MarketingPlan,
  type PlanMessage,
} from '@nudgely/core/marketing-plan';
import type { TemplateDraft } from '@nudgely/core/templates';
import { aiPlanner } from '@nudgely/adapters';
import {
  aiPlannerUsage,
  getAiPlan,
  listAiPlans,
  type AiPlanSummary,
  type AiPlanView,
} from '@nudgely/db';
import { AiPlanActions, AiPlanGoalForm, AiPlanRefine } from '@/components/ai-plan-forms';
import { TopBar } from '@/components/top-bar';
import { WaBubble, WaDayChip, WaTemplateBubble } from '@/components/wa-chat';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'AI marketing agent' };
export const dynamic = 'force-dynamic';
/** Drafting with Claude can take up to ~40 s (plus one fix-up round). */
export const maxDuration = 120;

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dayFmt = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const n = (v: number) => v.toLocaleString('en-IN');
const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateFmt.format(d);
};

const STATUS_STYLE: Record<AiPlanView['status'], { label: string; cls: string }> = {
  draft: { label: 'Draft plan', cls: 'bg-info-bg text-info' },
  applied: { label: 'Drafts created', cls: 'bg-success-bg text-success' },
  discarded: { label: 'Discarded', cls: 'bg-surface-2 text-fg-muted' },
};

function StatusPill({ status, testId }: { status: AiPlanView['status']; testId?: string }) {
  const s = STATUS_STYLE[status];
  return (
    <span
      data-testid={testId}
      data-status={status}
      className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${s.cls}`}
    >
      {s.label}
    </span>
  );
}

function waitLabel(hours: number): string {
  if (hours % 24 === 0 && hours >= 24) {
    const d = hours / 24;
    return `Wait ${d} ${d === 1 ? 'day' : 'days'}`;
  }
  return `Wait ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

function timingLabel(t: NonNullable<MarketingPlan['timing']>): string {
  if (t.sendAt === 'now' || !t.localDate) return 'As soon as you schedule it';
  const [y, m, d] = t.localDate.split('-').map(Number);
  const day =
    y && m && d ? dayFmt.format(new Date(Date.UTC(y, m - 1, d))) : (t.localDate ?? 'Later');
  if (!t.localTime) return day;
  const [hh, mm] = t.localTime.split(':').map(Number);
  const clock =
    hh === undefined || Number.isNaN(hh)
      ? t.localTime
      : `${((hh + 11) % 12) + 1}:${String(mm ?? 0).padStart(2, '0')} ${hh < 12 ? 'am' : 'pm'}`;
  return `${day} at ${clock}`;
}

function draftFor(m: PlanMessage): TemplateDraft | null {
  try {
    return planToTemplateDraft(m);
  } catch {
    return null;
  }
}

function MessagePreview({
  message,
  label,
  index,
}: {
  message: PlanMessage;
  label: string | null;
  index: number;
}) {
  const draft = draftFor(message);
  return (
    <div data-testid="ai-plan-message" data-index={index} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {label ? (
          <span className="rounded-full bg-primary px-2 py-0.5 font-semibold text-primary-fg">
            {label}
          </span>
        ) : null}
        <code className="rounded bg-surface-2 px-1.5 py-0.5 text-fg-muted">
          {message.templateName}
        </code>
        <span
          className={`rounded-full px-2 py-0.5 font-medium capitalize ${
            message.category === 'marketing'
              ? 'bg-primary/10 text-primary'
              : 'bg-success/10 text-success'
          }`}
        >
          {message.category}
        </span>
        <span className="text-fg-muted">Language: {message.language}</span>
      </div>
      <div className="overflow-hidden rounded-xl border border-border shadow-sm">
        <div className="flex items-center gap-2 bg-wa-header px-3 py-2 text-sm text-wa-header-fg">
          <ShoppingBag aria-hidden className="size-4" />
          <span className="font-medium">Your brand</span>
          <span className="ml-auto text-xs opacity-80">WhatsApp preview</span>
        </div>
        <div className="wa-wall bg-wa-wall px-3 pb-4 pt-1">
          <WaDayChip>Today</WaDayChip>
          {draft ? (
            <WaTemplateBubble draft={draft} />
          ) : (
            <WaBubble
              side="in"
              time="10:42 am"
              footer={message.footer ?? undefined}
              buttons={message.buttons.map((b) => ({
                text: b.text,
                kind: b.type === 'url' ? 'url' : 'reply',
              }))}
            >
              {message.header ? <p className="mb-1 font-semibold">{message.header}</p> : null}
              <p className="whitespace-pre-wrap">{message.body}</p>
            </WaBubble>
          )}
        </div>
      </div>
      {message.variables.length ? (
        <p className="text-xs text-fg-muted">
          Personalised:{' '}
          {message.variables
            .map(
              (v) =>
                `${v.slot} = ${
                  v.meaning === 'first_name'
                    ? 'first name'
                    : v.meaning === 'coupon_code'
                      ? 'coupon code'
                      : v.meaning === 'store_name'
                        ? 'store name'
                        : 'fixed text'
                } (“${v.sample}”)`,
            )
            .join(' · ')}
        </p>
      ) : null}
    </div>
  );
}

function Panel({
  icon: Icon,
  title,
  testId,
  children,
}: {
  icon: typeof Users;
  title: string;
  testId?: string;
  children: React.ReactNode;
}) {
  return (
    <section data-testid={testId} className="rounded-lg border border-border bg-bg p-4">
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <Icon aria-hidden className="size-4 text-primary" />
        {title}
      </h3>
      {children}
    </section>
  );
}

function PlanCard({
  slug,
  view,
  canWrite,
  canApply,
}: {
  slug: string;
  view: AiPlanView;
  canWrite: boolean;
  canApply: boolean;
}) {
  const p = view.plan;
  const isDraft = view.status === 'draft';
  const KindIcon = p.kind === 'journey' ? Route : Megaphone;
  return (
    <article
      data-testid="ai-plan-card"
      aria-labelledby="ai-plan-title"
      className="overflow-hidden rounded-xl border border-border bg-surface shadow-sm"
    >
      <header className="space-y-3 border-b border-border bg-gradient-to-br from-primary/10 to-transparent p-5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 font-medium">
            <KindIcon aria-hidden className="size-3.5" />
            {p.kind === 'journey' ? 'Journey plan' : 'Campaign plan'}
          </span>
          <StatusPill status={view.status} testId="ai-plan-status" />
          {p.abTest ? (
            <span className="rounded-full bg-warning-bg px-2 py-0.5 font-medium text-warning">
              A/B test
            </span>
          ) : null}
          <span className="text-fg-muted">
            Drafted {fmtDate(view.createdAt)}
            {view.model === 'demo' ? ' · demo planner' : ''}
          </span>
        </div>
        <h2 id="ai-plan-title" data-testid="ai-plan-title" className="text-xl font-semibold">
          {p.title}
        </h2>
        <p className="text-sm">{p.summary}</p>
        <p className="text-xs text-fg-muted">
          Your goal: <span className="italic">“{view.goal}”</span>
        </p>
        <p className="flex items-center gap-1.5 text-sm font-medium text-success">
          <ShieldCheck aria-hidden className="size-4" />
          Nothing is sent until you review and schedule it.
        </p>
      </header>

      <div className="space-y-5 p-5">
        {view.issues.length ? (
          <section
            data-testid="ai-plan-issues"
            role="note"
            className="rounded-lg border border-warning/40 bg-warning-bg p-4 text-sm text-warning"
          >
            <h3 className="mb-1 flex items-center gap-1.5 font-semibold">
              <CircleAlert aria-hidden className="size-4" />
              {view.issues.length === 1
                ? '1 thing to check'
                : `${view.issues.length} things to check`}
            </h3>
            <ul className="list-disc space-y-0.5 pl-5">
              {view.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="grid gap-5 lg:grid-cols-[1fr_minmax(0,22rem)]">
          <div className="space-y-4">
            {p.audience ? (
              <Panel icon={Users} title="Who gets it" testId="ai-plan-audience">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="font-medium">{p.audience.name}</p>
                  <p
                    data-testid="ai-plan-audience-count"
                    className="text-sm font-semibold tabular-nums"
                  >
                    {view.audienceCount === null
                      ? 'Count not available'
                      : `${n(view.audienceCount)} ${view.audienceCount === 1 ? 'person' : 'people'}`}
                  </p>
                </div>
                <p className="mt-1 text-sm text-fg-muted">{p.audience.why}</p>
                {view.segmentPreview.length ? (
                  <ul className="mt-3 space-y-1 text-sm">
                    {view.segmentPreview.map((line, i) => (
                      <li key={i} className="flex items-start gap-2">
                        <span className="mt-2 size-1.5 shrink-0 rounded-full bg-primary" />
                        {line}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="mt-3 text-xs text-fg-subtle">
                  Only people who agreed to WhatsApp marketing are included. Opt-outs, quiet hours
                  and the frequency cap are checked again at send time.
                </p>
              </Panel>
            ) : null}

            {p.timing ? (
              <Panel icon={CalendarClock} title="When" testId="ai-plan-timing">
                <p className="font-medium">{timingLabel(p.timing)}</p>
                {p.timing.why ? <p className="text-sm text-fg-muted">{p.timing.why}</p> : null}
              </Panel>
            ) : null}

            {p.journey ? (
              <Panel icon={Route} title="How the journey runs" testId="ai-plan-journey">
                <ol className="relative space-y-3 border-l-2 border-primary/30 pl-5 text-sm">
                  <li className="relative">
                    <span className="absolute -left-[1.85rem] grid size-6 place-items-center rounded-full bg-primary text-primary-fg">
                      <Sparkles aria-hidden className="size-3.5" />
                    </span>
                    <span className="font-medium">
                      Starts when: {TRIGGER_LABELS[p.journey.trigger] ?? p.journey.trigger}
                    </span>
                  </li>
                  {p.journey.steps.map((s, i) => (
                    <li key={i} className="relative">
                      <span className="absolute -left-[1.85rem] grid size-6 place-items-center rounded-full bg-surface-2 text-fg-muted">
                        {s.kind === 'wait' ? (
                          <Clock3 aria-hidden className="size-3.5" />
                        ) : (
                          <Send aria-hidden className="size-3.5" />
                        )}
                      </span>
                      {s.kind === 'wait' ? (
                        <span>{waitLabel(s.waitHours ?? 0)}</span>
                      ) : (
                        <span>
                          Send WhatsApp message {(s.messageIndex ?? 0) + 1}
                          {s.messageIndex !== null && p.messages[s.messageIndex] ? (
                            <code className="ml-1 rounded bg-surface-2 px-1 text-xs text-fg-muted">
                              {p.messages[s.messageIndex]?.templateName}
                            </code>
                          ) : null}
                        </span>
                      )}
                    </li>
                  ))}
                  <li className="relative text-fg-muted">
                    <span className="absolute -left-[1.85rem] grid size-6 place-items-center rounded-full bg-surface-2">
                      <ShieldCheck aria-hidden className="size-3.5" />
                    </span>
                    {p.journey.stopWhenOrdered
                      ? 'Stops as soon as the customer places an order'
                      : 'Ends after the last step'}
                  </li>
                </ol>
              </Panel>
            ) : null}

            {p.kind === 'campaign' ? (
              <Panel icon={IndianRupee} title="Estimated cost" testId="ai-plan-cost">
                {view.estimatedCostInr === null ? (
                  <p className="text-sm text-fg-muted">
                    The cost appears once the audience can be counted.
                  </p>
                ) : (
                  <p className="text-sm">
                    About{' '}
                    <span className="font-semibold">
                      ₹
                      {view.estimatedCostInr.toLocaleString('en-IN', {
                        maximumFractionDigits: 0,
                      })}
                    </span>{' '}
                    in WhatsApp marketing message fees
                    {view.audienceCount !== null ? ` for ${n(view.audienceCount)} people` : ''}.
                  </p>
                )}
              </Panel>
            ) : null}

            {p.tips.length ? (
              <Panel icon={Lightbulb} title="Tips" testId="ai-plan-tips">
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {p.tips.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              </Panel>
            ) : null}
          </div>

          <div className="space-y-4">
            <h3 className="text-sm font-semibold">
              {p.messages.length === 1 ? 'The message' : `${p.messages.length} messages`}
            </h3>
            {p.messages.map((m, i) => (
              <MessagePreview
                key={i}
                index={i}
                message={m}
                label={
                  p.abTest
                    ? i === 0
                      ? 'Version A'
                      : 'Version B'
                    : p.kind === 'journey'
                      ? `Message ${i + 1}`
                      : null
                }
              />
            ))}
          </div>
        </div>

        <section
          aria-labelledby="ai-plan-chat"
          className="rounded-lg border border-border bg-bg p-4"
        >
          <h3 id="ai-plan-chat" className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Bot aria-hidden className="size-4 text-primary" />
            Conversation
          </h3>
          <ol data-testid="ai-plan-history" className="mb-4 space-y-2">
            {view.turns.map((t, i) => (
              <li
                key={i}
                className={`flex gap-2 ${t.from === 'marketer' ? 'flex-row-reverse text-right' : ''}`}
              >
                <span
                  className={`grid size-7 shrink-0 place-items-center rounded-full ${
                    t.from === 'marketer' ? 'bg-surface-2' : 'bg-primary text-primary-fg'
                  }`}
                >
                  {t.from === 'marketer' ? (
                    <UserRound aria-hidden className="size-4" />
                  ) : (
                    <Sparkles aria-hidden className="size-4" />
                  )}
                </span>
                <div
                  className={`max-w-[80%] rounded-lg px-3 py-2 text-left text-sm ${
                    t.from === 'marketer' ? 'bg-primary/10' : 'bg-surface-2'
                  }`}
                >
                  <span className="sr-only">{t.from === 'marketer' ? 'You: ' : 'Agent: '}</span>
                  <p className="whitespace-pre-wrap">{t.text}</p>
                  <p className="mt-0.5 text-[0.6875rem] text-fg-subtle">{fmtDate(t.at)}</p>
                </div>
              </li>
            ))}
          </ol>
          {isDraft && canWrite ? (
            <AiPlanRefine slug={slug} id={view.id} kind={p.kind} disabled={false} />
          ) : (
            <p className="text-sm text-fg-muted">
              {view.status === 'draft'
                ? 'Your role can view this plan but not change it.'
                : 'This plan is closed. Start a new one above to try something else.'}
            </p>
          )}
        </section>

        {view.applied && (view.status === 'applied' || view.status === 'draft') ? (
          <section
            data-testid="ai-plan-applied"
            className="rounded-lg border border-success/40 bg-success-bg p-4 text-sm"
          >
            <p className="mb-2 font-semibold text-success">
              {view.status === 'applied'
                ? 'Drafts created. Review them, then submit the template(s) and schedule when you are ready.'
                : 'Some drafts were created before something went wrong. Press Apply again to finish them.'}
            </p>
            <div className="flex flex-wrap gap-2">
              {view.applied.campaignId ? (
                <AppliedLink href={`/w/${slug}/campaigns/${view.applied.campaignId}`} primary>
                  Open campaign draft
                </AppliedLink>
              ) : null}
              {view.applied.journeyId ? (
                <AppliedLink href={`/w/${slug}/journeys/${view.applied.journeyId}`} primary>
                  Open journey
                </AppliedLink>
              ) : null}
              {view.applied.segmentId ? (
                <AppliedLink href={`/w/${slug}/audience/segments/${view.applied.segmentId}`}>
                  Segment
                </AppliedLink>
              ) : null}
              {view.applied.templateIds.map((tid, i) => (
                <AppliedLink key={tid} href={`/w/${slug}/templates/${tid}`}>
                  {view.applied!.templateIds.length > 1 ? `Template ${i + 1}` : 'Template'}
                </AppliedLink>
              ))}
            </div>
          </section>
        ) : null}

        {isDraft && (canApply || canWrite) ? (
          <AiPlanActions
            slug={slug}
            id={view.id}
            kind={p.kind}
            canApply={canApply}
            canDiscard={canWrite}
            hasIssues={view.issues.length > 0}
          />
        ) : null}
      </div>
    </article>
  );
}

function AppliedLink({
  href,
  primary,
  children,
}: {
  href: string;
  primary?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`inline-flex min-h-10 items-center gap-1.5 rounded-md px-3 font-medium ${
        primary
          ? 'bg-primary text-primary-fg hover:bg-primary-hover'
          : 'border border-border-input bg-surface hover:bg-surface-2'
      }`}
    >
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
    </Link>
  );
}

function PastPlans({
  slug,
  plans,
  current,
}: {
  slug: string;
  plans: AiPlanSummary[];
  current: string | null;
}) {
  return (
    <section
      aria-labelledby="ai-plan-past"
      data-testid="ai-plan-list"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="ai-plan-past" className="mb-3 font-semibold">
        Recent plans
      </h2>
      {plans.length === 0 ? (
        <p className="text-sm text-fg-muted">
          No plans yet. Describe a goal above and the agent drafts the audience, message and timing
          for you.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {plans.map((s) => {
            const Icon = s.kind === 'journey' ? Route : Megaphone;
            return (
              <li key={s.id}>
                <Link
                  href={`/w/${slug}/campaigns/ai?plan=${s.id}`}
                  aria-current={s.id === current ? 'page' : undefined}
                  className={`-mx-2 flex items-start gap-3 rounded-md px-2 py-2.5 hover:bg-surface-2 ${
                    s.id === current ? 'bg-surface-2' : ''
                  }`}
                >
                  <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{s.title}</span>
                    <span className="block truncate text-xs text-fg-muted">{s.goal}</span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <StatusPill status={s.status} />
                    <span className="text-xs text-fg-subtle">{fmtDate(s.createdAt)}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default async function AiPlanPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ plan?: string; kind?: string }>;
}) {
  const { slug } = await params;
  const { plan: planId, kind } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'campaigns.read'))
    return (
      <>
        <TopBar title="AI marketing agent" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see campaigns.</p>
        </main>
      </>
    );
  const role = membership.role;
  const canWrite = can(role, 'campaigns.write');
  const canJourney = canWrite && can(role, 'journeys.write');
  const id = typeof planId === 'string' && planId.length <= 200 ? planId : null;
  const [usage, plans, view] = await Promise.all([
    aiPlannerUsage(appPool(), actor),
    listAiPlans(appPool(), actor, { limit: 20 }),
    id ? getAiPlan(appPool(), actor, id) : Promise.resolve(null),
  ]);
  const canEditPlan = canWrite && (view?.kind !== 'journey' || can(role, 'journeys.write'));
  const canApply = canEditPlan && can(role, 'segments.write') && can(role, 'templates.write');
  const liveAi = aiPlanner().name !== 'demo';
  const demo = !liveAi || view?.model === 'demo';

  return (
    <>
      <TopBar title="AI marketing agent" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/campaigns`}
          className="inline-flex items-center gap-1 text-sm text-fg-muted hover:text-fg"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Campaigns
        </Link>

        <section className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-surface p-5">
          <span className="grid size-12 place-items-center rounded-full bg-primary text-primary-fg">
            <Sparkles aria-hidden className="size-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold">Plan a campaign or journey with AI</h2>
            <p className="text-sm text-fg-muted">
              Tell the agent your goal. It looks at your audience, cohorts, products and past
              results, then drafts who to message, what to say and when. It checks its own work and
              you can ask for changes in plain words. Nothing is sent until you review and schedule
              it.
            </p>
          </div>
        </section>

        {demo ? (
          <p
            role="note"
            data-testid="ai-plan-demo-note"
            className="rounded-md bg-info-bg p-3 text-sm text-info"
          >
            <Sparkles aria-hidden className="mr-1 inline size-4" />
            {liveAi ? (
              <>
                This plan was drafted by the demo planner, a simple rule-based stand-in for Claude.
                New plans use Claude with your real data.
              </>
            ) : (
              <>
                Demo mode: no <code>ANTHROPIC_API_KEY</code> is set on the server, so a simple
                rule-based planner drafts plans from keywords in your goal. Add the key to have
                Claude plan with your real data.
              </>
            )}
          </p>
        ) : null}

        {id && !view ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            That plan could not be found. It may belong to another workspace.
          </p>
        ) : null}
        {view ? (
          <PlanCard slug={slug} view={view} canWrite={canEditPlan} canApply={canApply} />
        ) : null}

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <section
            aria-labelledby="ai-plan-new"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="ai-plan-new" className="mb-3 font-semibold">
              New plan
            </h2>
            <AiPlanGoalForm
              slug={slug}
              initialKind={kind === 'journey' ? 'journey' : 'campaign'}
              canJourney={canJourney}
              canWrite={canWrite}
              usage={usage}
            />
          </section>
          <PastPlans slug={slug} plans={plans} current={view?.id ?? null} />
        </div>
      </main>
    </>
  );
}
