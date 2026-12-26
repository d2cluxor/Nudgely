import type { Metadata } from 'next';
import Link from 'next/link';
import { can, formatPoints, LOYALTY_KIND_LABELS } from '@nudgely/core';
import { listPlaybooks, loyaltyConnection, recentLoyaltyEvents } from '@nudgely/db';
import { connectNectorAction, disconnectLoyaltyAction } from '@/app/loyalty-actions';
import { ActionButton } from '@/components/forms';
import { LoyaltyConnect } from '@/components/loyalty-connect';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Loyalty' };

const when = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

const STATUS: Record<string, { label: string; tone: string }> = {
  applied: { label: 'Used', tone: 'text-success' },
  no_contact: { label: 'No matching contact', tone: 'text-warning' },
  ignored: { label: 'Not used', tone: 'text-fg-muted' },
  duplicate: { label: 'Duplicate', tone: 'text-fg-muted' },
  rejected: { label: 'Wrong secret', tone: 'text-danger' },
};
const REASONS: Record<string, string> = {
  topic_not_used: 'an event Nudgely does not message about',
  not_an_earning: 'points used or adjusted, not earned',
  no_customer: 'no phone or email in the event',
  no_topic: 'no event name',
  wrong_or_missing_secret_header: 'the x-nudgely-secret header is missing or wrong',
};

function summaryText(kind: string | null, s: Record<string, unknown>): string {
  const pts = typeof s.points === 'number' ? formatPoints(s.points) : null;
  const bal = typeof s.balance === 'number' ? formatPoints(s.balance) : null;
  if (kind === 'points_earned') return `+${pts} points${bal ? ` (balance ${bal})` : ''}`;
  if (kind === 'points_expiring')
    return `${pts} points expire${s.expires_on ? ` on ${String(s.expires_on)}` : ''}`;
  if (kind === 'coupon_issued') return `Coupon ${String(s.coupon_code ?? '')}`;
  if (kind === 'tier_changed')
    return `${s.tier_direction === 'down' ? 'Down' : 'Up'} to ${String(s.tier ?? '')}`;
  if (kind === 'referral_reward')
    return s.coupon_code ? `Reward coupon ${String(s.coupon_code)}` : `+${pts} points`;
  if (kind === 'profile') return bal ? `Balance ${bal}` : 'Profile update';
  return '';
}

export default async function LoyaltySettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canRead = can(membership.role, 'channels.read');
  const canManage = can(membership.role, 'channels.manage');
  const [conn, events, playbooks] = canRead
    ? await Promise.all([
        loyaltyConnection(appPool(), actor),
        recentLoyaltyEvents(appPool(), actor, 30),
        can(membership.role, 'journeys.read')
          ? listPlaybooks(appPool(), actor)
          : Promise.resolve([]),
      ])
    : [null, [], []];
  const loyaltyPlaybooks = playbooks.filter((p) => p.key.startsWith('loyalty_'));
  const ingressBase =
    (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(/\/+$/, '') || null;
  const active = conn?.status === 'active';

  return (
    <>
      <TopBar title="Loyalty" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Run your loyalty program on Nector? Connect it, and Nudgely messages customers on WhatsApp
          when they earn points, when points are about to expire, when they get a coupon, move up a
          tier or earn a referral reward. Their points and tier also show on their contact page.
        </p>
        {!canRead ? (
          <p className="rounded-md border border-border bg-surface p-4 text-sm">
            You do not have access to this page.
          </p>
        ) : (
          <>
            <section
              aria-labelledby="nector-title"
              className="space-y-4 rounded-lg border border-border bg-bg p-5"
              data-testid="loyalty-connection"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 id="nector-title" className="text-h4 font-semibold">
                    Nector
                  </h2>
                  <p className="text-sm text-fg-muted" data-testid="loyalty-status">
                    {active
                      ? conn.lastEventAt
                        ? `Connected · ${conn.eventsReceived} events received · last ${when.format(conn.lastEventAt)}`
                        : 'Connected · waiting for the first event from Nector'
                      : conn
                        ? 'Disconnected'
                        : 'Not connected'}
                  </p>
                </div>
                {active && canManage ? (
                  <ActionButton
                    action={disconnectLoyaltyAction.bind(null, slug)}
                    label="Disconnect"
                    tone="danger"
                    confirmText="Disconnect Nector? Events it sends after this are dropped."
                  />
                ) : null}
              </div>
              {canManage ? (
                <LoyaltyConnect
                  action={connectNectorAction.bind(null, slug)}
                  ingressBase={ingressBase}
                  reconnect={!!active}
                />
              ) : (
                <p className="text-sm text-fg-muted">
                  Only the owner or an admin can connect Nector.
                </p>
              )}
              {active && ingressBase ? (
                <p className="text-xs text-fg-muted">
                  Address in use:{' '}
                  <span className="font-mono">{`${ingressBase}/webhooks/loyalty/nector/${conn.webhookKey.slice(0, 6)}…`}</span>
                </p>
              ) : null}
              <details className="text-sm">
                <summary className="cursor-pointer font-medium text-primary">
                  How to set it up in Nector
                </summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
                  <li>Click Connect Nector above and keep this page open.</li>
                  <li>
                    In Nector, open the webhook settings (Send data to webhook URI) and paste the
                    webhook address.
                  </li>
                  <li>
                    Click Add Header: name <span className="font-mono">x-nudgely-secret</span>,
                    value: the secret shown here.
                  </li>
                  <li>
                    Turn on these events: Wallet points rewarded, Points expiry reminder, Coupon is
                    created, VIP tier change, Referrer reward, and Customer created / updated (keeps
                    balances in step).
                  </li>
                  <li>
                    Use Send Test Webhook in Nector with a customer who is also a contact here, then
                    check Recent events below.
                  </li>
                </ol>
                <p className="mt-2 text-xs text-fg-muted">
                  Customers are matched by phone number, then email. Nudgely never creates contacts
                  from Nector events, and the usual consent, quiet hours and message limits apply to
                  every message.
                </p>
              </details>
            </section>

            <section
              aria-labelledby="journeys-title"
              className="rounded-lg border border-border bg-bg p-5"
            >
              <h2 id="journeys-title" className="text-h4 font-semibold">
                Loyalty journeys
              </h2>
              <ul className="mt-3 divide-y divide-border" data-testid="loyalty-journeys">
                {loyaltyPlaybooks.map((p) => (
                  <li
                    key={p.key}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div>
                      <p className="text-sm font-medium">
                        {p.name.replace(/^Loyalty: (.)/, (_, c: string) => c.toUpperCase())}
                      </p>
                      <p className="text-xs text-fg-muted">{p.description}</p>
                    </div>
                    {p.journeyId ? (
                      <Link
                        href={`/w/${slug}/journeys/${p.journeyId}`}
                        className="text-sm text-primary hover:underline"
                      >
                        {p.journeyStatus === 'active' ? 'Running' : 'Set up'} · open
                      </Link>
                    ) : (
                      <Link
                        href={`/w/${slug}/journeys/new?playbook=${p.key}`}
                        className="min-h-9 rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-surface-2"
                      >
                        Set up
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </section>

            <section
              aria-labelledby="events-title"
              className="rounded-lg border border-border bg-bg p-5"
            >
              <h2 id="events-title" className="text-h4 font-semibold">
                Recent events
              </h2>
              {events.length ? (
                <ul className="mt-3 divide-y divide-border text-sm" data-testid="loyalty-events">
                  {events.map((e) => {
                    const st = STATUS[e.status] ?? { label: e.status, tone: '' };
                    return (
                      <li
                        key={e.id}
                        className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                      >
                        <div>
                          <span className="font-medium">
                            {e.kind ? LOYALTY_KIND_LABELS[e.kind] : (e.topic ?? 'Event')}
                          </span>
                          {e.contactId ? (
                            <>
                              {' · '}
                              <Link
                                href={`/w/${slug}/audience/${e.contactId}`}
                                className="text-primary hover:underline"
                              >
                                {e.contactName ?? 'Contact'}
                              </Link>
                            </>
                          ) : null}
                          <span className="text-fg-muted"> {summaryText(e.kind, e.summary)}</span>
                          {e.reason ? (
                            <p className="text-xs text-fg-muted">{REASONS[e.reason] ?? e.reason}</p>
                          ) : null}
                        </div>
                        <div className="text-xs">
                          <span className={st.tone}>{st.label}</span>
                          <span className="text-fg-subtle"> · {when.format(e.receivedAt)}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-fg-muted">
                  Nothing yet. Events from Nector show up here within a minute.
                </p>
              )}
            </section>
          </>
        )}
      </main>
    </>
  );
}
