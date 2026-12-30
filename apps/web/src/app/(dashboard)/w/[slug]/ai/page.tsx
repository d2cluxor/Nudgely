import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BarChart3, Bot, BookOpen, Brain, Hand, Sparkles } from 'lucide-react';
import { can, estimateAiCostUsd } from '@nudgely/core';
import {
  aiStats,
  copilotUsage,
  getAiSettings,
  getCopilotSettings,
  listKnowledge,
} from '@nudgely/db';
import {
  addStarterKnowledgeAction,
  deleteKnowledgeAction,
  previewAiAction,
  saveAiSettingsAction,
  saveKnowledgeAction,
} from '@/app/ai-actions';
import { AiSettingsForm, RunButton, KnowledgeForm, TryItForm } from '@/components/ai-forms';
import { saveCopilotSettingsAction } from '@/app/copilot-actions';
import { CopilotSettingsForm } from '@/components/copilot';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'AI assistant' };
export const dynamic = 'force-dynamic';

const KIND_BADGE = { faq: 'FAQ', policy: 'Policy', doc: 'Info' } as const;

export default async function AiAssistantPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [settings, knowledge, stats, copilot, usage] = await Promise.all([
    getAiSettings(appPool(), actor),
    listKnowledge(appPool(), actor),
    aiStats(appPool(), actor, 30),
    getCopilotSettings(appPool(), actor),
    can(membership.role, 'timeline.read') ? copilotUsage(appPool(), actor) : Promise.resolve(null),
  ]);
  const canEdit = can(membership.role, 'ai.manage');
  const liveAi = Boolean(process.env.ANTHROPIC_API_KEY);
  const answered = stats.replied + stats.handoffs;
  const cost = estimateAiCostUsd({
    input: stats.inputTokens,
    output: stats.outputTokens,
    cached: stats.cachedTokens,
  });

  return (
    <>
      <TopBar title="AI assistant" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <section className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-surface p-5">
          <span className="grid size-12 place-items-center rounded-full bg-wa-accent text-white">
            <Bot aria-hidden className="size-6" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold">
              {settings.assistantName}{' '}
              <span
                className={`ml-1 rounded-full px-2 py-0.5 align-middle text-xs font-medium ${
                  settings.enabled ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'
                }`}
              >
                {settings.enabled ? 'Answering chats' : 'Off'}
              </span>
            </h2>
            <p className="text-sm text-fg-muted">
              Auto-replies on WhatsApp around the clock, remembers each customer, knows their
              orders, and hands over to your team in the inbox when needed.
            </p>
          </div>
          <dl className="grid grid-cols-3 gap-4 text-center text-sm">
            <div>
              <dt className="text-fg-muted">Answered (30 d)</dt>
              <dd className="text-xl font-semibold">{stats.replied}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Handed over</dt>
              <dd className="text-xl font-semibold">{stats.handoffs}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Resolved by AI</dt>
              <dd className="text-xl font-semibold">
                {answered ? `${Math.round((stats.replied / answered) * 100)}%` : '–'}
              </dd>
            </div>
          </dl>
        </section>

        {!liveAi && (
          <p role="note" className="rounded-md bg-info-bg p-3 text-sm text-info">
            <Sparkles aria-hidden className="mr-1 inline size-4" />
            Demo mode: no <code>ANTHROPIC_API_KEY</code> is set on the server, so a simple
            rule-based assistant answers from your FAQ and orders. Add the key to use Claude for
            real conversations in English, Hindi and Hinglish.
          </p>
        )}

        <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
          <section
            aria-labelledby="ai-settings"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="ai-settings" className="mb-4 font-semibold">
              Settings
            </h2>
            <AiSettingsForm
              action={saveAiSettingsAction.bind(null, slug)}
              current={settings}
              canEdit={canEdit}
            />
          </section>
          <section
            aria-labelledby="ai-try"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="ai-try" className="mb-1 font-semibold">
              Try it
            </h2>
            <p className="mb-3 text-sm text-fg-muted">
              Uses your current settings and knowledge base.
            </p>
            {canEdit ? (
              <TryItForm
                action={previewAiAction.bind(null, slug)}
                assistantName={settings.assistantName}
              />
            ) : (
              <p className="text-sm text-fg-muted">
                Your role can view the assistant but not test it.
              </p>
            )}
          </section>
        </div>

        <section
          aria-labelledby="ai-copilot"
          className="rounded-lg border border-border bg-surface p-5"
          data-testid="copilot-settings"
        >
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <h2 id="ai-copilot" className="flex-1 font-semibold">
              <Sparkles aria-hidden className="mr-2 inline size-5" />
              Copilot and conversation analytics
            </h2>
            {can(membership.role, 'analytics.read') ? (
              <Link
                href={`/w/${slug}/ai/insights`}
                className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
              >
                <BarChart3 aria-hidden className="size-4" /> Conversation analytics
              </Link>
            ) : null}
          </div>
          {usage ? (
            <p className="mb-4 text-sm text-fg-muted" data-testid="copilot-usage-summary">
              Today: {usage.usedToday.toLocaleString('en-IN')} of{' '}
              {usage.dailyCap.toLocaleString('en-IN')} copilot actions used. Last 30 days:{' '}
              {usage.byAction.draft ?? 0} drafts, {usage.byAction.summarise ?? 0} summaries,{' '}
              {(usage.byAction.translate_in ?? 0) + (usage.byAction.translate_out ?? 0)}{' '}
              translations, {usage.byAction.improve ?? 0} edits,{' '}
              {usage.byAction.template_check ?? 0} template checks
              {usage.tokens30d.input + usage.tokens30d.output > 0
                ? ` (about $${estimateAiCostUsd({ ...usage.tokens30d, cached: 0 }).toFixed(2)})`
                : ''}
              .
            </p>
          ) : null}
          <CopilotSettingsForm
            action={saveCopilotSettingsAction.bind(null, slug)}
            current={copilot}
            canEdit={canEdit}
          />
        </section>

        <section aria-labelledby="ai-kb" className="rounded-lg border border-border bg-surface p-5">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <h2 id="ai-kb" className="flex-1 font-semibold">
              <BookOpen aria-hidden className="mr-2 inline size-5" />
              Knowledge base <span className="font-normal text-fg-muted">({knowledge.length})</span>
            </h2>
            {canEdit && (
              <RunButton action={addStarterKnowledgeAction.bind(null, slug)}>
                <Sparkles aria-hidden className="size-4" />
                Add starter answers
              </RunButton>
            )}
          </div>
          <p className="mb-4 text-sm text-fg-muted">
            The assistant only answers from what is here, your store details and the customer&apos;s
            orders. Write FAQs as <code>Q:</code> / <code>A:</code> pairs. Edit the starter answers
            to match your store before switching the assistant on.
          </p>
          {knowledge.length > 0 && (
            <ul className="mb-6 divide-y divide-border rounded-md border border-border">
              {knowledge.map((k) => (
                <li key={k.id}>
                  <details className="group p-3">
                    <summary className="flex cursor-pointer list-none items-center gap-2">
                      <span className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-fg-muted">
                        {KIND_BADGE[k.kind]}
                      </span>
                      <span
                        className={`flex-1 font-medium ${k.enabled ? '' : 'text-fg-muted line-through'}`}
                      >
                        {k.title}
                      </span>
                      <span className="text-xs text-fg-muted">
                        {k.content.length.toLocaleString('en-IN')} chars
                      </span>
                    </summary>
                    <div className="mt-3 space-y-3">
                      <KnowledgeForm
                        action={saveKnowledgeAction.bind(null, slug)}
                        entry={k}
                        canEdit={canEdit}
                      />
                      {canEdit && (
                        <RunButton
                          action={deleteKnowledgeAction.bind(null, slug, k.id)}
                          confirm={`Delete “${k.title}”?`}
                        >
                          Delete
                        </RunButton>
                      )}
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          )}
          {canEdit && (
            <>
              <h3 className="mb-2 text-sm font-semibold">Add an entry</h3>
              <KnowledgeForm action={saveKnowledgeAction.bind(null, slug)} canEdit={canEdit} />
            </>
          )}
        </section>

        <section aria-labelledby="ai-how" className="grid gap-4 sm:grid-cols-3">
          <h2 id="ai-how" className="sr-only">
            How it works
          </h2>
          <div className="rounded-lg border border-border bg-surface p-4">
            <Brain aria-hidden className="mb-2 size-5 text-primary" />
            <h3 className="font-medium">Memory</h3>
            <p className="text-sm text-fg-muted">
              Notes lasting details customers share (language, size, preferences) and uses them next
              time. You can see and edit memories on each chat. Phone numbers, addresses and payment
              details are never stored as memories.
            </p>
          </div>
          <div className="rounded-lg border border-border bg-surface p-4">
            <Hand aria-hidden className="mb-2 size-5 text-primary" />
            <h3 className="font-medium">Handover</h3>
            <p className="text-sm text-fg-muted">
              Asking for a person (also &ldquo;agent se baat karni hai&rdquo;), refunds, complaints
              or anything it cannot answer go to your team. The AI pauses in that chat for 24 hours,
              and stays quiet for 30 minutes after an agent replies.
            </p>
          </div>
          <div className="rounded-lg border border-border bg-surface p-4">
            <Bot aria-hidden className="mb-2 size-5 text-primary" />
            <h3 className="font-medium">Usage</h3>
            <p className="text-sm text-fg-muted">
              {stats.inputTokens + stats.outputTokens > 0
                ? `About $${cost.toFixed(2)} of AI usage in the last 30 days (${(stats.inputTokens + stats.outputTokens).toLocaleString('en-IN')} tokens). `
                : 'No AI usage yet. '}
              WhatsApp replies inside the 24-hour window are service messages: each number gets
              1,000 free a month, then Meta charges for them.
            </p>
          </div>
        </section>
      </main>
    </>
  );
}
