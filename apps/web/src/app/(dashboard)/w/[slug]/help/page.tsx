import type { Metadata } from 'next';
import Link from 'next/link';
import { ExternalLink, LifeBuoy, MessageCircle, Radio } from 'lucide-react';
import {
  TICKET_CATEGORIES,
  TICKET_CATEGORY_LABELS,
  TICKET_STATUS_LABELS,
  firstReplyTargetLabel,
  supportWhatsappLink,
} from '@nudgely/core';
import { billingOverview, listMyTickets } from '@nudgely/db';
import { openTicketAction } from '@/app/support-actions';
import { NewTicketForm } from '@/components/support-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { SlaBadge, StatusBadge, when } from './help-ui';

export const metadata: Metadata = { title: 'Help' };
export const dynamic = 'force-dynamic';

/** F4: ask Nudgely for help (tickets with a first-reply target), WhatsApp us, or check status. */
export default async function HelpPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const m = { workspaceId: membership.workspaceId, userId: user.id };
  const tickets = await listMyTickets(appPool(), m);
  const plan = await billingOverview(appPool(), { ...m, role: membership.role })
    .then((o) => (o.status === 'trialing' ? 'trial' : o.plan.code))
    .catch(() => 'trial');
  const target = firstReplyTargetLabel(plan);
  const wa = supportWhatsappLink(
    process.env.SUPPORT_WHATSAPP_NUMBER,
    `Hi Nudgely, I need help with ${membership.name}.`,
  );

  return (
    <>
      <TopBar title="Help" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <div className="grid gap-4 sm:grid-cols-3">
          <a
            href="#new-ticket"
            className="rounded-lg border border-border bg-surface p-4 hover:border-primary"
          >
            <LifeBuoy aria-hidden className="mb-2 size-5 text-primary" />
            <p className="font-semibold">Open a ticket</p>
            <p className="text-sm text-fg-muted">We aim to reply within {target}.</p>
          </a>
          {wa ? (
            <a
              href={wa}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-border bg-surface p-4 hover:border-primary"
              data-testid="support-whatsapp"
            >
              <MessageCircle aria-hidden className="mb-2 size-5 text-success" />
              <p className="flex items-center gap-1 font-semibold">
                WhatsApp us <ExternalLink aria-hidden className="size-3.5" />
              </p>
              <p className="text-sm text-fg-muted">For quick questions, Mon–Sat 10:00–19:00 IST.</p>
            </a>
          ) : null}
          <Link
            href="/status"
            className="rounded-lg border border-border bg-surface p-4 hover:border-primary"
          >
            <Radio aria-hidden className="mb-2 size-5 text-info" />
            <p className="font-semibold">Nudgely status</p>
            <p className="text-sm text-fg-muted">Is sending working right now?</p>
          </Link>
        </div>

        <section
          aria-labelledby="tickets-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="tickets-title" className="mb-3 text-h3 font-semibold">
            Your tickets
          </h2>
          {tickets.length ? (
            <ul className="divide-y divide-border text-sm" data-testid="ticket-list">
              {tickets.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <span className="min-w-0">
                    <Link
                      href={`/w/${slug}/help/tickets/${t.id}`}
                      className="font-medium text-primary underline"
                    >
                      #{t.number} {t.subject}
                    </Link>
                    <span className="block text-fg-muted">
                      {TICKET_CATEGORY_LABELS[t.category]} · last update {when(t.lastMessageAt)}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <SlaBadge sla={t.sla} />
                    <StatusBadge status={t.status} label={TICKET_STATUS_LABELS[t.status]} />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No tickets yet.</p>
          )}
        </section>

        <section
          id="new-ticket"
          aria-labelledby="new-ticket-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="new-ticket-title" className="text-h3 font-semibold">
            Open a ticket
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            Our support hours are Monday to Saturday, 10:00 to 19:00 India time. On paid plans we
            reply within 4 business hours; on the trial within 1 business day. You get an email when
            we reply.
          </p>
          <NewTicketForm
            action={openTicketAction.bind(null, slug)}
            categories={TICKET_CATEGORIES.map((c) => ({
              value: c,
              label: TICKET_CATEGORY_LABELS[c],
            }))}
            target={target}
          />
        </section>
      </main>
    </>
  );
}
