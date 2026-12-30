import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  DELIVERY_KIND_LABELS,
  HELPDESK_APPS,
  HELPDESK_INFO,
  INTEGRATION_APPS,
  INTEGRATION_APP_INFO,
  can,
  helpdeskWebhookBody,
  type DeliveryKind,
  type IntegrationApp,
} from '@nudgely/core';
import {
  helpdeskConfigs,
  listIntegrations,
  listPlaybooks,
  recentIntegrationEvents,
} from '@nudgely/db';
import { connectHelpdeskAction, disconnectHelpdeskAction } from '@/app/helpdesk-actions';
import { connectIntegrationAction, disconnectIntegrationAction } from '@/app/integration-actions';
import { ActionButton } from '@/components/forms';
import { HelpdeskConnect } from '@/components/helpdesk-connect';
import { IntegrationConnect } from '@/components/integration-connect';
import { JudgeMeTokenSection } from '@/components/judgeme-token-section';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Integrations' };

const when = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

const STATUS: Record<string, { label: string; tone: string }> = {
  applied: { label: 'Used', tone: 'text-success' },
  no_match: { label: 'No match', tone: 'text-warning' },
  ignored: { label: 'Not used', tone: 'text-fg-muted' },
  duplicate: { label: 'Duplicate', tone: 'text-fg-muted' },
  rejected: { label: 'Wrong token', tone: 'text-danger' },
};
const REASONS: Record<string, string> = {
  test_webhook: 'Shiprocket’s test message (sent when the address is saved)',
  no_order_with_this_awb_or_number: 'no order here with this tracking or order number',
  missing_awb: 'no tracking number in the update',
  token_missing_or_wrong: 'the security token is missing or wrong',
  connect_your_shopify_store_first: 'connect your Shopify store first',
  no_phone_or_email: 'no phone or email in the cart',
  phone_and_email_not_usable: 'the phone and email could not be read',
  missing_checkout_id: 'no cart id in the message',
  not_an_abandoned_cart: 'not an abandoned cart (for example an order)',
  reviewer_is_not_a_contact: 'the reviewer is not a contact here',
  missing_rating: 'no star rating in the message',
  missing_review_id: 'no review id in the message',
  customer_is_not_a_contact: 'Customer is not a contact here',
  missing_ticket_id: 'No ticket id in the body',
  not_an_object: 'The body is not JSON (paste the body exactly as shown)',
};

const TICKET_KIND: Record<string, string> = {
  created: 'Ticket opened',
  resolved: 'Ticket resolved',
  updated: 'Ticket updated',
};

/** Playbooks each app feeds. */
const APP_PLAYBOOKS: Record<IntegrationApp, string[]> = {
  shiprocket: ['ndr_delivery_failed', 'order_status_updates'],
  gokwik: ['abandoned_cart_3_step'],
  shopflo: ['abandoned_cart_3_step'],
  judgeme: ['review_thank_you', 'review_low_rating'],
  gorgias: ['ticket_opened', 'ticket_resolved_csat'],
  freshdesk: ['ticket_opened', 'ticket_resolved_csat'],
};

const SETUP: Record<IntegrationApp, ReactNode> = {
  shiprocket: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>Click Connect Shiprocket above and keep this page open.</li>
      <li>In Shiprocket, open Settings → API → Webhooks and paste the webhook address.</li>
      <li>Auth token type: x-api-key. Security token: the token shown here.</li>
      <li>
        Save. Shiprocket sends a test message (it shows as “Not used” below) and switches the
        webhook on.
      </li>
    </ol>
  ),
  gokwik: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>Click Connect GoKwik above and copy the address.</li>
      <li>
        In the GoKwik dashboard, open Kwik Checkout → Settings → Integrations → Webhooks, turn on
        Abandoned Cart Webhooks, paste the address and choose the cart stage (GoKwik suggests
        “Address Added”). If you do not see it, send the address to your GoKwik contact.
      </li>
      <li>GoKwik says it can take 24–48 hours to start. Carts then show up below.</li>
    </ol>
  ),
  shopflo: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>Click Connect Shopflo above and copy the address.</li>
      <li>
        In the Shopflo dashboard, open Settings → Integrations → Abandoned Webhook and add it under
        Add Webhook Configuration.
      </li>
      <li>
        Turn on Webhooks Tracking and click Verify Webhook Configuration, then check Recent events
        below.
      </li>
    </ol>
  ),
  judgeme: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>Click Connect Judge.me above and copy the address.</li>
      <li>
        Create a Judge.me webhook for the <span className="font-mono">review/created</span> event
        with this address (Judge.me webhooks are added through its API with your private API token;
        your developer or Judge.me support can do it).
      </li>
      <li>
        Reviews from people who are contacts here (matched by email, then phone) start the review
        journeys.
      </li>
    </ol>
  ),
  freshdesk: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>
        Find your API key in Freshdesk: click your profile picture → Profile settings → View API
        key. Type your subdomain and paste the key above, then click Connect Freshdesk.
      </li>
      <li>
        In Freshdesk, open Admin → Workflows → Automations → Ticket creation and add a new rule.
        Condition: any ticket. Action: Trigger webhook.
      </li>
      <li>
        Request type: POST. URL: the webhook address shown here. Add a custom header{' '}
        <span className="font-mono">X-Nudgely-Secret</span> with the token as its value.
      </li>
      <li>Content: JSON, choose Advanced, and paste the “ticket created” body. Save the rule.</li>
      <li>
        Add a second rule under Ticket updates: when Status is changed to Resolved or Closed →
        Trigger webhook with the same address and header, and paste the “ticket resolved” body.
      </li>
      <li>Open a test ticket from a customer’s email: it shows up in Recent events below.</li>
    </ol>
  ),
  gorgias: (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-fg-muted">
      <li>
        Find your API key in Gorgias: Settings → REST API. The username shown there is the email to
        type above. Type your subdomain, the email and the key, then click Connect Gorgias.
      </li>
      <li>
        In Gorgias, open Settings → Integrations → HTTP → Add HTTP integration. Trigger: Ticket
        created. URL: the webhook address shown here. Method: POST. Content type: application/json.
      </li>
      <li>
        Add a header <span className="font-mono">X-Nudgely-Secret</span> with the token as its
        value, paste the “ticket created” body and save.
      </li>
      <li>
        Add a second HTTP integration with the trigger Ticket updated, the same address and header,
        and the “ticket resolved” body. We only act on it when the ticket is closed.
      </li>
      <li>Open a test ticket from a customer’s email: it shows up in Recent events below.</li>
    </ol>
  ),
};

function summaryText(app: IntegrationApp, kind: string | null, s: Record<string, unknown>): string {
  if (app === 'shiprocket') {
    const label =
      kind && kind in DELIVERY_KIND_LABELS ? DELIVERY_KIND_LABELS[kind as DeliveryKind] : 'Update';
    return [
      label,
      s.order ? `order ${String(s.order)}` : null,
      s.awb ? `AWB ${String(s.awb)}` : null,
      s.reason ? `“${String(s.reason)}”` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (app === 'judgeme')
    return typeof s.rating === 'number'
      ? `${'★'.repeat(s.rating)}${s.product ? ` · ${String(s.product)}` : ''}`
      : 'Review';
  if (app === 'gorgias' || app === 'freshdesk')
    return [
      (kind && TICKET_KIND[kind]) ?? 'Ticket',
      s.ticket ? `#${String(s.ticket)}` : null,
      s.subject ? `“${String(s.subject)}”` : null,
      s.status ? String(s.status) : null,
    ]
      .filter(Boolean)
      .join(' · ');
  if (kind === 'abandoned_cart')
    return `Abandoned cart${typeof s.total === 'number' ? ` · ₹${s.total.toLocaleString('en-IN')}` : ''}${s.has_link === false ? ' · no checkout link' : ''}`;
  return kind ?? 'Event';
}

export default async function IntegrationsSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canRead = can(membership.role, 'channels.read');
  const canManage = can(membership.role, 'channels.manage');
  const [conns, events, playbooks, helpdesks] = canRead
    ? await Promise.all([
        listIntegrations(appPool(), actor),
        recentIntegrationEvents(appPool(), actor, 40),
        can(membership.role, 'journeys.read')
          ? listPlaybooks(appPool(), actor)
          : Promise.resolve([]),
        helpdeskConfigs(appPool(), actor),
      ])
    : [[], [], [], []];
  const journeysFor = (app: IntegrationApp) =>
    APP_PLAYBOOKS[app].map((k) => playbooks.find((p) => p.key === k)).filter((p) => !!p);
  const journeyList = (app: IntegrationApp) => {
    const pbs = journeysFor(app);
    return pbs.length ? (
      <ul
        className="divide-y divide-border border-t border-border"
        data-testid={`integration-journeys-${app}`}
      >
        {pbs.map((p) => (
          <li key={p.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <p className="text-sm font-medium">{p.name}</p>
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
    ) : null;
  };
  const ingressBase =
    (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(/\/+$/, '') || null;

  return (
    <>
      <TopBar title="Integrations" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Connect the apps around your store. Shiprocket tells customers when a delivery attempt
          fails so the parcel is not returned; GoKwik and Shopflo send carts abandoned in their
          checkout to your cart recovery journey; Judge.me reviews start a thank-you or a follow-up;
          Gorgias and Freshdesk turn chats into tickets.
        </p>
        {!canRead ? (
          <p className="rounded-md border border-border bg-surface p-4 text-sm">
            You do not have access to this page.
          </p>
        ) : (
          <>
            {INTEGRATION_APPS.filter((a) => INTEGRATION_APP_INFO[a].kind !== 'helpdesk').map(
              (app) => {
                const info = INTEGRATION_APP_INFO[app];
                const conn = conns.find((c) => c.app === app);
                const active = conn?.status === 'active';
                return (
                  <section
                    key={app}
                    aria-labelledby={`${app}-title`}
                    className="space-y-4 rounded-lg border border-border bg-bg p-5"
                    data-testid={`integration-${app}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h2 id={`${app}-title`} className="text-h4 font-semibold">
                          {info.name}
                        </h2>
                        <p className="text-sm text-fg-muted">{info.summary}</p>
                        <p className="mt-1 text-sm" data-testid={`integration-status-${app}`}>
                          {active
                            ? conn.lastEventAt
                              ? `Connected · ${conn.eventsReceived} events received · last ${when.format(conn.lastEventAt)}`
                              : `Connected · waiting for the first event from ${info.name}`
                            : conn
                              ? 'Disconnected'
                              : 'Not connected'}
                        </p>
                      </div>
                      {active && canManage ? (
                        <ActionButton
                          action={disconnectIntegrationAction.bind(null, slug, app)}
                          label="Disconnect"
                          tone="danger"
                          confirmText={`Disconnect ${info.name}? Events it sends after this are dropped.`}
                        />
                      ) : null}
                    </div>
                    {canManage ? (
                      <IntegrationConnect
                        app={app}
                        appName={info.name}
                        action={connectIntegrationAction.bind(null, slug, app)}
                        ingressBase={ingressBase}
                        reconnect={!!active}
                      />
                    ) : (
                      <p className="text-sm text-fg-muted">
                        Only the owner or an admin can connect apps.
                      </p>
                    )}
                    {active && ingressBase ? (
                      <p className="text-xs text-fg-muted">
                        Address in use:{' '}
                        <span className="font-mono">{`${ingressBase}/webhooks/apps/${conn.webhookKey.slice(0, 6)}…`}</span>
                      </p>
                    ) : null}
                    <details className="text-sm">
                      <summary className="cursor-pointer font-medium text-primary">
                        How to set it up in {info.name}
                      </summary>
                      {SETUP[app]}
                    </details>
                    {journeyList(app)}
                  </section>
                );
              },
            )}

            <div className="space-y-4" data-testid="helpdesk-group">
              <div>
                <h2 className="text-h3 font-semibold">Helpdesk</h2>
                <p className="text-sm text-fg-muted">
                  Send a WhatsApp chat to your support team as a ticket in one click, and message
                  customers when their ticket opens or is resolved. Connect one helpdesk.
                </p>
              </div>
              {HELPDESK_APPS.map((app) => {
                const info = HELPDESK_INFO[app];
                const cfg = helpdesks.find((h) => h.app === app);
                const active = cfg?.status === 'active';
                const conn = conns.find((c) => c.app === app);
                return (
                  <section
                    key={app}
                    aria-labelledby={`${app}-title`}
                    className="space-y-4 rounded-lg border border-border bg-bg p-5"
                    data-testid={`integration-${app}`}
                  >
                    <div>
                      <h3 id={`${app}-title`} className="text-h4 font-semibold">
                        {info.name}
                      </h3>
                      <p className="text-sm text-fg-muted">{info.summary}</p>
                      <p className="mt-1 text-sm" data-testid={`integration-status-${app}`}>
                        {active
                          ? conn?.lastEventAt
                            ? `Connected · ${conn.eventsReceived} ticket updates received · last ${when.format(conn.lastEventAt)}`
                            : `Connected · waiting for the first ticket update from ${info.name}`
                          : cfg
                            ? 'Disconnected'
                            : 'Not connected'}
                      </p>
                    </div>
                    {canManage ? (
                      <HelpdeskConnect
                        app={app}
                        appName={info.name}
                        needsEmail={info.needsEmail}
                        keyLabel={info.keyLabel}
                        connectAction={connectHelpdeskAction.bind(null, slug, app)}
                        disconnectAction={disconnectHelpdeskAction.bind(null, slug, app)}
                        ingressBase={ingressBase}
                        connected={active ? { subdomain: cfg.subdomain, email: cfg.email } : null}
                        bodies={{
                          created: helpdeskWebhookBody(app, 'created'),
                          resolved: helpdeskWebhookBody(app, 'resolved'),
                        }}
                      />
                    ) : active ? (
                      <p className="text-sm">
                        Connected to{' '}
                        <span className="font-mono">
                          {cfg.subdomain ? `${cfg.subdomain}.${app}.com` : info.name}
                        </span>
                        . Only the owner or an admin can change it.
                      </p>
                    ) : (
                      <p className="text-sm text-fg-muted">
                        Only the owner or an admin can connect apps.
                      </p>
                    )}
                    {active && conn && ingressBase ? (
                      <p className="text-xs text-fg-muted">
                        Address in use:{' '}
                        <span className="font-mono">{`${ingressBase}/webhooks/apps/${conn.webhookKey.slice(0, 6)}…`}</span>
                      </p>
                    ) : null}
                    <details className="text-sm">
                      <summary className="cursor-pointer font-medium text-primary">
                        How to set it up in {info.name}
                      </summary>
                      {SETUP[app]}
                    </details>
                    {journeyList(app)}
                  </section>
                );
              })}
            </div>

            <section
              aria-labelledby="events-title"
              className="rounded-lg border border-border bg-bg p-5"
            >
              <h2 id="events-title" className="text-h4 font-semibold">
                Recent events
              </h2>
              {events.length ? (
                <ul
                  className="mt-3 divide-y divide-border text-sm"
                  data-testid="integration-events"
                >
                  {events.map((e) => {
                    const st = STATUS[e.status] ?? { label: e.status, tone: '' };
                    return (
                      <li
                        key={e.id}
                        className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                      >
                        <div>
                          <span className="font-medium">{INTEGRATION_APP_INFO[e.app].name}</span>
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
                          <span className="text-fg-muted">
                            {' '}
                            {summaryText(e.app, e.kind, e.summary)}
                          </span>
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
                  Nothing yet. Events from connected apps show up here within a minute.
                </p>
              )}
            </section>
          </>
        )}
        <JudgeMeTokenSection slug={slug} />
      </main>
    </>
  );
}
