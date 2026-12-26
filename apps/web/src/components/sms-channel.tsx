import { MessageSquareText } from 'lucide-react';
import type { SmsSender } from '@nudgely/db';
import { failureInfo } from '@nudgely/core';
import {
  addTestSmsAction,
  connectSmsAction,
  removeSmsSenderAction,
  updateSmsSenderAction,
} from '@/app/sms-actions';
import { CopyField } from './channel-forms';
import { ActionButton } from './forms';
import { SmsSenderForm } from './sms-forms';

type Recent = {
  id: string;
  to: string;
  text: string;
  status: string;
  error: string | null;
  fallback: 'whatsapp' | 'rcs' | null;
  at: Date;
  test: boolean;
};

const STATUS_CLS: Record<string, string> = {
  delivered: 'bg-success-bg text-success',
  sent: 'bg-info-bg text-info',
  queued: 'bg-surface-2 text-fg-muted',
  sending: 'bg-surface-2 text-fg-muted',
  failed: 'bg-danger-bg text-danger',
};
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

function SenderCard({
  s,
  slug,
  canManage,
  ingressBase,
}: {
  s: SmsSender;
  slug: string;
  canManage: boolean;
  ingressBase: string | null;
}) {
  const sandbox = s.provider === 'sms_sandbox';
  const hook =
    ingressBase && s.webhookKey
      ? `${ingressBase}/webhooks/sms/${sandbox ? 'sandbox' : 'msg91'}/${s.webhookKey}`
      : null;
  return (
    <li className="rounded-lg border border-border bg-bg p-4" data-testid="sms-sender">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid size-11 place-items-center rounded-full bg-primary/10 text-primary">
          <MessageSquareText aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {sandbox ? 'Test SMS sender' : 'MSG91'} · {s.header}
            {s.promoHeader ? ` / ${s.promoHeader}` : ''}
            {sandbox ? (
              <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                Test sender
              </span>
            ) : null}
          </p>
          <p className="text-sm text-fg-muted">
            {sandbox
              ? 'Nothing is sent. Numbers ending 1111 act as DND, 0000 as invalid; others are delivered.'
              : `DLT entity ${s.dltEntityId ?? '—'}${s.promoHeader ? '' : ' · no promotional header: only order updates go out'}`}
          </p>
        </div>
        <span className="rounded-full bg-success-bg px-2 py-0.5 text-sm font-medium text-success">
          Ready
        </span>
      </div>
      <dl className="mt-4 grid gap-3 sm:grid-cols-4">
        {(
          [
            ['Sent (7 days)', s.stats.sent7d],
            ['Delivered', s.stats.delivered7d],
            ['Failed', s.stats.failed7d],
            ['SMS parts billed', s.stats.segments7d],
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
            label="Delivery report URL (MSG91 → Settings → Webhook)"
            value={hook}
            testId="sms-webhook-url"
          />
          <p className="mt-1 text-xs text-fg-muted">
            Keep it private: anyone with this link can post reports for your sender.
          </p>
        </div>
      ) : null}
      {canManage ? (
        <div className="mt-4 space-y-3 border-t border-border pt-4">
          <details>
            <summary className="cursor-pointer text-sm font-medium">Edit DLT details</summary>
            <div className="mt-3">
              <SmsSenderForm
                action={updateSmsSenderAction.bind(null, slug, s.id)}
                initial={{
                  dltEntityId: s.dltEntityId ?? '',
                  header: s.header ?? '',
                  promoHeader: s.promoHeader ?? '',
                }}
                submitLabel="Save"
              />
            </div>
          </details>
          <ActionButton
            action={removeSmsSenderAction.bind(null, slug, s.id)}
            label="Remove"
            tone="danger"
            confirmText="Remove this SMS sender? SMS steps and fallbacks stop until you add another."
          />
        </div>
      ) : null}
    </li>
  );
}

export function SmsChannelSection({
  slug,
  senders,
  recent,
  canManage,
  sandboxEnabled,
  ingressBase,
}: {
  slug: string;
  senders: SmsSender[];
  recent: Recent[];
  canManage: boolean;
  sandboxEnabled: boolean;
  ingressBase: string | null;
}) {
  const live = senders.filter((s) => s.status === 'active');
  return (
    <section
      aria-labelledby="sms-title"
      className="rounded-xl border border-border bg-surface p-5 shadow-sm"
      data-testid="sms-channel"
    >
      <div className="flex items-center gap-2">
        <MessageSquareText aria-hidden className="size-5 text-primary" />
        <h2 id="sms-title" className="text-h3 font-semibold">
          SMS
        </h2>
      </div>
      <p className="mt-2 text-sm text-fg-muted">
        Reach customers who are not on WhatsApp, or when a WhatsApp message fails. India requires
        DLT: register your business, headers and each template on a DLT portal, then add the ids
        here.
      </p>
      {live.length ? (
        <ul className="mt-4 space-y-3">
          {live.map((s) => (
            <SenderCard
              key={s.id}
              s={s}
              slug={slug}
              canManage={canManage}
              ingressBase={ingressBase}
            />
          ))}
        </ul>
      ) : null}
      {canManage && !live.some((s) => s.provider !== 'sms_sandbox') ? (
        <div className="mt-4 rounded-lg border border-dashed border-border p-4">
          <h3 className="mb-3 font-semibold">Connect MSG91</h3>
          <SmsSenderForm action={connectSmsAction.bind(null, slug)} withKey submitLabel="Connect" />
          {sandboxEnabled && !live.length ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
              <span>No DLT registration yet?</span>
              <ActionButton
                action={addTestSmsAction.bind(null, slug)}
                label="Add test SMS sender"
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {recent.length ? (
        <div className="mt-5">
          <h3 className="mb-2 font-semibold">Recent SMS</h3>
          <ul
            className="divide-y divide-border rounded-lg border border-border"
            data-testid="sms-recent"
          >
            {recent.map((r) => (
              <li key={r.id} className="flex flex-wrap items-start gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="truncate">{r.text}</p>
                  <p className="text-xs text-fg-muted">
                    {r.to} · {timeFmt.format(r.at)}
                    {r.test ? ' · test' : ''}
                    {r.fallback
                      ? ` · instead of ${r.fallback === 'rcs' ? 'an RCS card' : 'WhatsApp'}`
                      : ''}
                    {r.error ? ` · ${failureInfo(r.error).label}` : ''}
                  </p>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLS[r.status] ?? STATUS_CLS.queued}`}
                >
                  {r.status}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
