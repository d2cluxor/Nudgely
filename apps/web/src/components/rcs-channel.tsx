import { Sparkles } from 'lucide-react';
import type { RcsAgent } from '@nudgely/db';
import { failureInfo } from '@nudgely/core';
import { addTestRcsAction, connectRcsAction, removeRcsAgentAction } from '@/app/rcs-actions';
import { CopyField } from './channel-forms';
import { ActionButton } from './forms';
import { RcsAgentForm } from './rcs-forms';

type Recent = {
  id: string;
  to: string;
  title: string;
  status: string;
  error: string | null;
  test: boolean;
  at: Date;
};

const STATUS: Record<string, { label: string; cls: string }> = {
  read: { label: 'opened', cls: 'bg-success-bg text-success' },
  delivered: { label: 'delivered', cls: 'bg-success-bg text-success' },
  sent: { label: 'waiting', cls: 'bg-info-bg text-info' },
  queued: { label: 'queued', cls: 'bg-surface-2 text-fg-muted' },
  sending: { label: 'sending', cls: 'bg-surface-2 text-fg-muted' },
  failed: { label: 'SMS sent', cls: 'bg-warning-bg text-warning' },
};
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

function AgentCard({
  a,
  slug,
  canManage,
  ingressBase,
}: {
  a: RcsAgent;
  slug: string;
  canManage: boolean;
  ingressBase: string | null;
}) {
  const sandbox = a.provider === 'rcs_sandbox';
  const hook =
    ingressBase && a.webhookKey
      ? `${ingressBase}/webhooks/rcs/${sandbox ? 'sandbox' : 'google'}/${a.webhookKey}`
      : null;
  return (
    <li className="rounded-lg border border-border bg-bg p-4" data-testid="rcs-agent">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid size-11 place-items-center rounded-full bg-primary/10 text-primary">
          <Sparkles aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {a.displayName}
            {sandbox ? (
              <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                Test agent
              </span>
            ) : null}
          </p>
          <p className="break-all text-sm text-fg-muted">
            {sandbox
              ? 'Nothing is sent. Numbers ending 2222 have no RCS, 3333 never open the card; others get it at once.'
              : a.agentId}
          </p>
        </div>
        <span className="rounded-full bg-success-bg px-2 py-0.5 text-sm font-medium text-success">
          Ready
        </span>
      </div>
      <dl className="mt-4 grid gap-3 sm:grid-cols-4">
        {(
          [
            ['Cards sent (7 days)', a.stats.sent7d],
            ['Delivered', a.stats.delivered7d],
            ['Opened', a.stats.read7d],
            ['Went as SMS', a.stats.toSms7d],
          ] as const
        ).map(([k, v]) => (
          <div key={k} className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs font-medium text-fg-muted">{k}</dt>
            <dd className="mt-1 text-sm font-semibold">{v.toLocaleString('en-IN')}</dd>
          </div>
        ))}
      </dl>
      {canManage && hook && !sandbox ? (
        <div className="mt-4">
          <CopyField
            label="Webhook URL (set it on the agent, with your client token)"
            value={hook}
            testId="rcs-webhook-url"
          />
        </div>
      ) : null}
      {canManage ? (
        <div className="mt-4 border-t border-border pt-4">
          <ActionButton
            action={removeRcsAgentAction.bind(null, slug, a.id)}
            label="Remove"
            tone="danger"
            confirmText="Remove this RCS agent? Templates with a card go out as plain SMS."
          />
        </div>
      ) : null}
    </li>
  );
}

export function RcsChannelSection({
  slug,
  agents,
  recent,
  canManage,
  sandboxEnabled,
  ingressBase,
}: {
  slug: string;
  agents: RcsAgent[];
  recent: Recent[];
  canManage: boolean;
  sandboxEnabled: boolean;
  ingressBase: string | null;
}) {
  const live = agents.filter((a) => a.status === 'active');
  return (
    <section
      aria-labelledby="rcs-title"
      className="rounded-xl border border-border bg-surface p-5 shadow-sm"
      data-testid="rcs-channel"
    >
      <div className="flex items-center gap-2">
        <Sparkles aria-hidden className="size-5 text-primary" />
        <h2 id="rcs-title" className="text-h3 font-semibold">
          RCS
        </h2>
        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
          Upgrade for SMS
        </span>
      </div>
      <p className="mt-2 text-sm text-fg-muted">
        RCS shows your SMS as a branded card — your logo and name, a picture and buttons — in the
        phone&apos;s own messages app. It needs a verified RCS agent from Google&apos;s RBM (through
        an RCS partner such as your SMS provider). Add a card to any SMS template; phones without
        RCS still get the SMS.
      </p>
      {live.length ? (
        <ul className="mt-4 space-y-3">
          {live.map((a) => (
            <AgentCard
              key={a.id}
              a={a}
              slug={slug}
              canManage={canManage}
              ingressBase={ingressBase}
            />
          ))}
        </ul>
      ) : null}
      {canManage && !live.some((a) => a.provider !== 'rcs_sandbox') ? (
        <div className="mt-4 rounded-lg border border-dashed border-border p-4">
          <h3 className="mb-3 font-semibold">Connect an RCS agent</h3>
          <RcsAgentForm action={connectRcsAction.bind(null, slug)} />
          {sandboxEnabled && !live.length ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
              <span>No agent yet?</span>
              <ActionButton action={addTestRcsAction.bind(null, slug)} label="Add test RCS agent" />
            </div>
          ) : null}
        </div>
      ) : null}
      {recent.length ? (
        <div className="mt-5">
          <h3 className="mb-2 font-semibold">Recent cards</h3>
          <ul
            className="divide-y divide-border rounded-lg border border-border"
            data-testid="rcs-recent"
          >
            {recent.map((r) => {
              const st = STATUS[r.status] ?? STATUS.queued!;
              return (
                <li key={r.id} className="flex flex-wrap items-start gap-3 p-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate">{r.title}</p>
                    <p className="text-xs text-fg-muted">
                      {r.to} · {timeFmt.format(r.at)}
                      {r.test ? ' · test' : ''}
                      {r.error ? ` · ${failureInfo(r.error).label}` : ''}
                    </p>
                  </div>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.cls}`}>
                    {r.test && r.status === 'failed' ? 'failed' : st.label}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
