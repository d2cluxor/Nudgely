import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { WEBHOOK_EVENT_TYPES, can } from '@nudgely/core';
import { getWebhookEndpoint, type DeliveryRow } from '@nudgely/db';
import {
  replayWebhookAction,
  rotateWebhookSecretAction,
  sendWebhookTestAction,
  webhookStatusAction,
} from '@/app/webhook-actions';
import { ActionButton } from '@/components/forms';
import { RotateSecretForm } from '@/components/webhook-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { endpointState } from '@/lib/webhooks';

export const metadata: Metadata = { title: 'Webhook endpoint' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'medium',
  timeZone: 'Asia/Kolkata',
});
const fmt = (d: Date | null) => (d ? timeFmt.format(d) : '—');

const DELIVERY_LABEL: Record<DeliveryRow['status'], { label: string; tone: string }> = {
  pending: { label: 'Waiting', tone: 'text-fg-muted' },
  in_flight: { label: 'Sending', tone: 'text-info' },
  succeeded: { label: 'Delivered', tone: 'text-success' },
  retrying: { label: 'Retrying', tone: 'text-warning' },
  dead_lettered: { label: 'Failed', tone: 'text-danger' },
  cancelled: { label: 'Cancelled', tone: 'text-fg-muted' },
};

function outcome(d: DeliveryRow): string {
  const parts: string[] = [];
  if (d.lastResponseStatus != null) parts.push(`HTTP ${d.lastResponseStatus}`);
  else if (d.lastError) parts.push(d.lastError);
  if (d.lastDurationMs != null) parts.push(`${d.lastDurationMs} ms`);
  if (d.nextAttemptAt && d.status === 'retrying') parts.push(`next try ${fmt(d.nextAttemptAt)}`);
  return parts.join(' · ') || '—';
}

export default async function WebhookEndpointPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'webhooks.manage')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const ep = await getWebhookEndpoint(appPool(), actor, id);
  if (!ep) notFound();
  const st = endpointState(ep);
  const labels = new Map<string, string>(WEBHOOK_EVENT_TYPES.map((e) => [e.type, e.label]));
  const canReplay = can(membership.role, 'webhook_deliveries.manage');
  const paused = ep.status === 'paused_auto' || ep.status === 'paused_manual';

  return (
    <>
      <TopBar title="Webhook endpoint" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/webhooks`}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-4" /> All endpoints
        </Link>
        <section
          aria-labelledby="ep-title"
          className="space-y-4 rounded-lg border border-border bg-surface p-5"
        >
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 id="ep-title" className="break-all text-h3 font-semibold">
                {ep.url}
              </h2>
              {ep.description ? <p className="text-fg-muted">{ep.description}</p> : null}
            </div>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.tone}`}>
              {st.label}
            </span>
          </div>
          {ep.status === 'paused_auto' ? (
            <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
              Paused because no delivery has succeeded for 3 days. New events are kept while it is
              paused. Fix your server, then resume: everything waiting is sent, oldest first.
            </p>
          ) : ep.status === 'paused_manual' ? (
            <p className="rounded-md bg-warning-bg p-3 text-sm text-warning">
              Paused. New events are kept and sent when you resume.
            </p>
          ) : ep.consecutiveFailures > 0 ? (
            <p className="rounded-md bg-warning-bg p-3 text-sm text-warning">
              The last {ep.consecutiveFailures}{' '}
              {ep.consecutiveFailures === 1 ? 'attempt' : 'attempts'} failed
              {ep.failingSince ? ` (failing since ${fmt(ep.failingSince)})` : ''}. Deliveries are
              retried automatically.
            </p>
          ) : null}
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-fg-muted">Events</dt>
              <dd>{ep.eventTypes.map((t) => labels.get(t) ?? t).join(', ')}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Personal data</dt>
              <dd>
                {ep.includePii
                  ? 'Included (phone, email, message text)'
                  : 'Not included (contact ids only)'}
              </dd>
            </div>
            <div>
              <dt className="text-fg-muted">Last successful delivery</dt>
              <dd>{fmt(ep.lastSuccessAt)}</dd>
            </div>
            <div>
              <dt className="text-fg-muted">Signing secret</dt>
              <dd>
                {ep.secretRotatingUntil
                  ? `Rotated: the previous secret also signs until ${fmt(ep.secretRotatingUntil)}`
                  : 'Shown once when created; rotate to get a new one'}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <ActionButton
              action={sendWebhookTestAction.bind(null, slug, ep.id)}
              label="Send test event"
            />
            <RotateSecretForm action={rotateWebhookSecretAction.bind(null, slug, ep.id)} />
            {paused ? (
              <ActionButton
                action={webhookStatusAction.bind(null, slug, ep.id, 'resume')}
                label="Resume"
              />
            ) : (
              <ActionButton
                action={webhookStatusAction.bind(null, slug, ep.id, 'pause')}
                label="Pause"
              />
            )}
            <ActionButton
              action={webhookStatusAction.bind(null, slug, ep.id, 'remove')}
              label="Remove endpoint"
              tone="danger"
              confirmText="Remove this endpoint? Waiting events are dropped and its secret stops working."
            />
          </div>
        </section>

        <section aria-labelledby="dl-title" className="rounded-lg border border-border bg-surface">
          <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
            <h2 id="dl-title" className="flex-1 text-h3 font-semibold">
              Recent deliveries
            </h2>
            {canReplay && ep.counts.deadLetters > 1 ? (
              <ActionButton
                action={replayWebhookAction.bind(null, slug, ep.id, null)}
                label={`Replay all ${ep.counts.deadLetters} failed`}
                confirmText={`Send all ${ep.counts.deadLetters} failed events again?`}
              />
            ) : null}
          </div>
          {ep.deliveries.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="px-5 py-2 font-medium">Event</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Attempts</th>
                    <th className="px-3 py-2 font-medium">Last result</th>
                    <th className="px-3 py-2 font-medium">Created</th>
                    <th className="px-3 py-2">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {ep.deliveries.map((d) => (
                    <tr key={d.id}>
                      <td className="px-5 py-2">
                        <code className="text-xs">{d.eventType}</code>
                        {d.isReplay ? (
                          <span className="ml-2 text-xs text-fg-subtle">replay</span>
                        ) : null}
                        <span className="block font-mono text-xs text-fg-subtle">{d.eventId}</span>
                      </td>
                      <td className={`px-3 py-2 font-medium ${DELIVERY_LABEL[d.status].tone}`}>
                        {DELIVERY_LABEL[d.status].label}
                      </td>
                      <td className="px-3 py-2">{d.attemptCount}</td>
                      <td className="px-3 py-2">{outcome(d)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{fmt(d.createdAt)}</td>
                      <td className="px-3 py-2 text-right">
                        {canReplay && d.canReplay ? (
                          <ActionButton
                            action={replayWebhookAction.bind(null, slug, ep.id, d.id)}
                            label="Replay"
                          />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-5 py-4 text-fg-muted">
              Nothing sent yet. Send a test event to check your server.
            </p>
          )}
        </section>
      </main>
    </>
  );
}
