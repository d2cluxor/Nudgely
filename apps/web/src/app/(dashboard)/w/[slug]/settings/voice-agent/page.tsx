import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PhoneCall } from 'lucide-react';
import {
  DEFAULT_VOICE_INR_PER_MINUTE,
  OUTBOUND_BLOCK_TEXT,
  VOICE_OUTCOME_LABELS,
  VOICE_PURPOSE_INFO,
  VOICE_SAMPLE_SCRIPTS,
  can,
  type OutboundBlock,
} from '@nudgely/core';
import { voiceAgentOverview } from '@nudgely/db';
import { saveVoiceAgentAction } from '@/app/voice-agent-actions';
import { TopBar } from '@/components/top-bar';
import { VoiceAgentForm, VoiceTestCall } from '@/components/voice-agent-forms';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Voice agent' };
export const dynamic = 'force-dynamic';

const inr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(n);
const when = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

export default async function VoiceAgentPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const o = await voiceAgentOverview(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const rate = Number(process.env.VOICE_AGENT_INR_PER_MINUTE) || DEFAULT_VOICE_INR_PER_MINUTE;
  const liveAi = Boolean(process.env.ANTHROPIC_API_KEY);
  const gateway = Boolean(
    process.env.VOICE_GATEWAY_URL &&
    process.env.VOICE_GATEWAY_KEY &&
    process.env.VOICE_GATEWAY_SECRET,
  );
  return (
    <>
      <TopBar title="Voice agent" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <p className="max-w-2xl text-fg-muted">
          An AI assistant that talks to customers on WhatsApp calls in English, Hindi and Hinglish.
          It answers when your team can’t pick up, and calls customers for a few set reasons: to
          confirm a cash-on-delivery order, check an address, or sort out a failed delivery. It
          never takes payment details, and it hands the customer to your team when it should.
        </p>

        {!o.calling.connected ? (
          <p role="note" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            Connect a WhatsApp number first (Settings → Channels).
          </p>
        ) : !o.calling.enabled ? (
          <p role="note" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            WhatsApp calling is off for your number. Turn it on in{' '}
            <Link href={`/w/${slug}/calls`} className="underline">
              Calls
            </Link>{' '}
            before the agent can answer or call.
          </p>
        ) : null}
        {o.calling.connected && !o.calling.sandbox && !gateway ? (
          <p role="note" className="rounded-md bg-info-bg p-3 text-sm text-info">
            The voice service is not set up on the server yet, so the agent does not answer real
            calls. The test call below works now.
          </p>
        ) : null}
        {!liveAi ? (
          <p role="note" className="rounded-md bg-info-bg p-3 text-sm text-info">
            Demo mode: no <code>ANTHROPIC_API_KEY</code> is set, so a simple rule-based agent
            answers. Add the key to use Claude.
          </p>
        ) : null}

        <section className="grid gap-3 sm:grid-cols-4" aria-label="Last 30 days">
          {[
            ['Calls placed (30 days)', String(o.last30.placed)],
            ['Customer calls answered', String(o.last30.answeredCustomer)],
            ['COD confirmed', String(o.last30.confirmed)],
            ['Minutes · cost', `${o.last30.minutes} · ${inr(o.last30.chargeInr)}`],
          ].map(([k, v]) => (
            <div key={k} className="rounded-lg border border-border bg-surface p-3">
              <p className="text-xs text-fg-muted">{k}</p>
              <p className="text-lg font-semibold">{v}</p>
            </div>
          ))}
        </section>
        <p className="text-sm text-fg-muted">
          Billing: {inr(rate)} a minute from your wallet, counted in 6-second steps, only for time
          the agent spent talking. Meta’s own charge for calls you place is shown in Calls. Today:{' '}
          placed {o.today} of {o.settings.dailyCap} calls, answered {o.answeredToday} customer calls
          (answering is never limited). Waiting to be placed: {o.queued}.
        </p>

        <VoiceAgentForm
          action={saveVoiceAgentAction.bind(null, slug)}
          initial={o.settings}
          canEdit={can(membership.role, 'channels.manage')}
        />

        {can(membership.role, 'ai.manage') ? (
          <VoiceTestCall
            slug={slug}
            languages={o.settings.language.allowed}
            defaultLanguage={o.settings.language.default}
            voice={o.settings.voice}
            samples={VOICE_SAMPLE_SCRIPTS.map((s) => ({ id: s.id, label: s.label }))}
          />
        ) : null}

        <section className="space-y-2" aria-labelledby="recent-ai-calls">
          <h2 id="recent-ai-calls" className="flex items-center gap-2 text-lg font-semibold">
            <PhoneCall aria-hidden className="size-5" /> Recent AI calls
          </h2>
          {o.recent.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {o.recent.map((r) => (
                <li key={r.id} className="p-3 text-sm" data-testid="voice-session">
                  <p className="font-medium">
                    {VOICE_PURPOSE_INFO[r.purpose].label} · {r.contactName ?? 'Customer'}
                    {r.orderNumber ? ` · ${r.orderNumber}` : ''}{' '}
                    <span className="text-fg-muted">
                      ·{' '}
                      {r.outcome
                        ? VOICE_OUTCOME_LABELS[r.outcome]
                        : r.status === 'skipped'
                          ? `Not called: ${OUTBOUND_BLOCK_TEXT[r.skipReason as OutboundBlock] ?? r.skipReason ?? ''}`
                          : r.status === 'queued'
                            ? `Waiting until ${when(r.scheduledFor)}`
                            : r.status}
                    </span>
                  </p>
                  {r.summary ? <p className="text-fg-muted">{r.summary}</p> : null}
                  <p className="text-xs text-fg-subtle">
                    {when(r.createdAt)}
                    {r.chargeInr ? ` · ${inr(r.chargeInr)}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No AI calls yet.</p>
          )}
        </section>
      </main>
    </>
  );
}
