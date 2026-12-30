import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, BookPlus, Trash2 } from 'lucide-react';
import { can } from '@nudgely/core';
import { HANDLED_BY, HANDLED_BY_LABELS } from '@nudgely/core/conversation-insights';
import { conversationInsights, listInsightTopics } from '@nudgely/db';
import {
  addInsightTopicAction,
  addQuestionToKnowledgeAction,
  deleteInsightTopicAction,
} from '@/app/copilot-actions';
import { RunButton } from '@/components/ai-forms';
import { AsyncButton, InsightTopicForm } from '@/components/copilot';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Conversation analytics' };
export const dynamic = 'force-dynamic';

const RANGES = [7, 30, 90] as const;
const num = (n: number) => n.toLocaleString('en-IN');
const pct = (n: number | null) => (n == null ? '–' : `${n}%`);
const weekFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const week = (iso: string) => weekFmt.format(new Date(`${iso}T00:00:00Z`));

/** A single-series horizontal bar list (magnitude): one hue, value labelled in text ink. */
function BarList({
  rows,
  testId,
}: {
  rows: Array<{ label: string; count: number }>;
  testId: string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <ul className="space-y-2" data-testid={testId}>
      {rows.map((r) => (
        <li
          key={r.label}
          className="grid grid-cols-[10rem_1fr_3rem] items-center gap-3 text-sm"
          title={`${r.label}: ${num(r.count)}`}
        >
          <span className="truncate">{r.label}</span>
          <span className="h-2.5 rounded-r bg-surface-2">
            <span
              className="block h-full rounded-r bg-primary"
              style={{ width: `${(r.count / max) * 100}%` }}
            />
          </span>
          <span className="text-right tabular-nums">{num(r.count)}</span>
        </li>
      ))}
    </ul>
  );
}

export default async function ConversationInsightsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ days?: string }>;
}) {
  const { slug } = await params;
  const q = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'analytics.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const days = RANGES.find((d) => String(d) === q.days) ?? 30;
  const [report, topics] = await Promise.all([
    conversationInsights(appPool(), actor, { days }),
    listInsightTopics(appPool(), actor),
  ]);
  const canManage = can(membership.role, 'ai.manage');
  const topicLabel = (k: string) => topics.find((t) => t.key === k)?.label ?? k;
  const weekTopics = [...new Set(report.topicsByWeek.flatMap((w) => Object.keys(w.counts)))];

  const tiles = [
    { label: 'Conversations tagged', value: num(report.total), note: `Last ${days} days` },
    {
      label: 'AI resolution rate',
      value: pct(report.aiResolutionRate),
      note: 'Chats the AI resolved without the team',
    },
    { label: 'Resolved overall', value: pct(report.resolvedRate), note: 'AI and team together' },
    {
      label: 'Handed over',
      value: num(report.byHandled.handover),
      note: 'Chats the AI passed to the team',
    },
  ];

  return (
    <>
      <TopBar title="Conversation analytics" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/ai`}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> AI assistant
          </Link>
          <span className="flex-1" />
          <nav aria-label="Date range" className="flex gap-2">
            {RANGES.map((d) => (
              <Link
                key={d}
                href={`/w/${slug}/ai/insights?days=${d}`}
                aria-current={d === days ? 'page' : undefined}
                className={`rounded-full px-3 py-1 text-sm ${d === days ? 'bg-primary text-primary-fg' : 'border border-border hover:bg-surface-2'}`}
              >
                Last {d} days
              </Link>
            ))}
          </nav>
        </div>

        {!report.enabled ? (
          <p role="note" className="rounded-md bg-info-bg p-3 text-sm text-info">
            Conversation analytics is switched off. Turn it on under AI assistant → Copilot and
            conversation analytics.
          </p>
        ) : (
          <p className="text-sm text-fg-muted" data-testid="insights-usage">
            Chats are tagged when they are closed and every night. Today {num(report.usedToday)} of{' '}
            {num(report.dailyCap)} tagged; {num(report.pending)} waiting.
          </p>
        )}

        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="insights-totals">
          {tiles.map((t) => (
            <div key={t.label} className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">{t.label}</dt>
              <dd className="text-2xl font-semibold tabular-nums">{t.value}</dd>
              <dd className="text-xs text-fg-muted">{t.note}</dd>
            </div>
          ))}
        </dl>

        <div className="grid gap-6 lg:grid-cols-2">
          <section
            aria-labelledby="who-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="who-title" className="mb-3 font-semibold">
              Who handled them
            </h2>
            <BarList
              testId="insights-handled"
              rows={HANDLED_BY.map((h) => ({
                label: HANDLED_BY_LABELS[h],
                count: report.byHandled[h],
              }))}
            />
          </section>
          <section
            aria-labelledby="reasons-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="reasons-title" className="mb-3 font-semibold">
              Why the AI handed over
            </h2>
            {report.handoverReasons.length ? (
              <BarList
                testId="insights-reasons"
                rows={report.handoverReasons.map((r) => ({ label: r.reason, count: r.count }))}
              />
            ) : (
              <p className="text-sm text-fg-muted">No hand-overs in this period.</p>
            )}
          </section>
          <section
            aria-labelledby="topics-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="topics-title" className="mb-3 font-semibold">
              Topics
            </h2>
            {report.topics.length ? (
              <BarList
                testId="insights-topics"
                rows={report.topics.map((t) => ({ label: t.label, count: t.count }))}
              />
            ) : (
              <p className="text-sm text-fg-muted">Nothing tagged yet.</p>
            )}
          </section>
          <section
            aria-labelledby="sentiment-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="sentiment-title" className="mb-3 font-semibold">
              Sentiment by week
            </h2>
            {report.sentimentByWeek.length ? (
              <table className="w-full text-sm" data-testid="insights-sentiment">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="py-1 font-normal">Week of</th>
                    <th className="py-1 text-right font-normal">Positive</th>
                    <th className="py-1 text-right font-normal">Neutral</th>
                    <th className="py-1 text-right font-normal">Negative</th>
                    <th className="py-1 text-right font-normal">Negative share</th>
                  </tr>
                </thead>
                <tbody>
                  {report.sentimentByWeek.map((w) => {
                    const total = w.positive + w.neutral + w.negative;
                    return (
                      <tr key={w.week} className="border-t border-border">
                        <td className="py-1">{week(w.week)}</td>
                        <td className="py-1 text-right tabular-nums">{num(w.positive)}</td>
                        <td className="py-1 text-right tabular-nums">{num(w.neutral)}</td>
                        <td className="py-1 text-right tabular-nums">{num(w.negative)}</td>
                        <td className="py-1 text-right tabular-nums">
                          {total ? `${Math.round((w.negative / total) * 100)}%` : '–'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p className="text-sm text-fg-muted">Nothing tagged yet.</p>
            )}
          </section>
        </div>

        {report.topicsByWeek.length ? (
          <section
            aria-labelledby="trend-title"
            className="overflow-x-auto rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="trend-title" className="mb-3 font-semibold">
              Topics over time
            </h2>
            <table className="w-full text-sm" data-testid="insights-topic-trend">
              <thead className="text-left text-fg-muted">
                <tr>
                  <th className="py-1 font-normal">Week of</th>
                  {weekTopics.map((k) => (
                    <th key={k} className="py-1 text-right font-normal">
                      {topicLabel(k)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {report.topicsByWeek.map((w) => (
                  <tr key={w.week} className="border-t border-border">
                    <td className="py-1">{week(w.week)}</td>
                    {weekTopics.map((k) => (
                      <td key={k} className="py-1 text-right tabular-nums">
                        {num(w.counts[k] ?? 0)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}

        <section
          aria-labelledby="questions-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="questions-title" className="mb-1 font-semibold">
            Top unanswered questions
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            Questions the AI could not answer or handed over. Add one to the knowledge base in one
            click: it is added switched off, so write the answer on the AI assistant page and switch
            it on.
          </p>
          {report.questions.length ? (
            <ul className="divide-y divide-border" data-testid="insights-questions">
              {report.questions.map((g) => (
                <li key={g.question} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1">
                    {g.question} <span className="text-fg-muted">· asked {num(g.count)}×</span>
                    {g.coveredBy ? (
                      <span className="block text-xs text-fg-muted">
                        Your knowledge base may already cover this: “{g.coveredBy}”
                      </span>
                    ) : null}
                  </span>
                  {canManage ? (
                    <AsyncButton action={addQuestionToKnowledgeAction.bind(null, slug, g.question)}>
                      <BookPlus aria-hidden className="size-4" /> Add to knowledge base
                    </AsyncButton>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No unanswered questions in this period.</p>
          )}
        </section>

        <section
          aria-labelledby="agents-title"
          className="overflow-x-auto rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="agents-title" className="mb-3 font-semibold">
            By team member
          </h2>
          {report.agents.length ? (
            <table className="w-full text-sm" data-testid="insights-agents">
              <thead className="text-left text-fg-muted">
                <tr>
                  <th className="py-1 font-normal">Name</th>
                  <th className="py-1 text-right font-normal">Conversations</th>
                  <th className="py-1 text-right font-normal">Resolved</th>
                  <th className="py-1 text-right font-normal">Negative</th>
                  <th className="py-1 text-right font-normal">Median first reply</th>
                </tr>
              </thead>
              <tbody>
                {report.agents.map((a) => (
                  <tr key={a.userId} className="border-t border-border">
                    <td className="py-1">{a.name}</td>
                    <td className="py-1 text-right tabular-nums">{num(a.chats)}</td>
                    <td className="py-1 text-right tabular-nums">{pct(a.resolvedRate)}</td>
                    <td className="py-1 text-right tabular-nums">{pct(a.negativeRate)}</td>
                    <td className="py-1 text-right tabular-nums">
                      {a.medianFirstReplyMinutes == null ? '–' : `${a.medianFirstReplyMinutes} min`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-fg-muted">No team replies tagged in this period.</p>
          )}
        </section>

        <section
          aria-labelledby="topic-list-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="topic-list-title" className="mb-1 font-semibold">
            Topic list
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            Each conversation gets one topic from this list. A fixed list keeps the charts
            comparable over time.
          </p>
          <ul className="mb-4 flex flex-wrap gap-2" data-testid="insights-topic-list">
            {topics.map((t) => (
              <li
                key={t.key}
                className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-sm"
              >
                {t.label}
                {!t.builtIn && canManage ? (
                  <RunButton
                    action={deleteInsightTopicAction.bind(null, slug, t.key)}
                    confirm={`Remove the topic “${t.label}”? Past tags keep it.`}
                    className="grid size-6 place-items-center rounded-full text-fg-subtle hover:text-danger"
                  >
                    <Trash2 aria-hidden className="size-3.5" />
                    <span className="sr-only">Remove {t.label}</span>
                  </RunButton>
                ) : null}
              </li>
            ))}
          </ul>
          {canManage ? <InsightTopicForm action={addInsightTopicAction.bind(null, slug)} /> : null}
        </section>
      </main>
    </>
  );
}
