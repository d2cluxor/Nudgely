import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can, widgetSnippet } from '@nudgely/core';
import { getWidget, listEntryPoints } from '@nudgely/db';
import {
  createEntryPointAction,
  saveWidgetAction,
  updateEntryPointAction,
} from '@/app/grow-actions';
import { EntryPointCard, NewEntryPointForm, WidgetForm } from '@/components/grow-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { storefrontBaseUrl } from '@/lib/shopify';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Get WhatsApp subscribers' };
export const dynamic = 'force-dynamic';

export default async function GrowPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [page, widget] = await Promise.all([
    listEntryPoints(appPool(), actor),
    getWidget(appPool(), actor),
  ]);
  const ingress = storefrontBaseUrl();
  const totals = page.items.reduce(
    (t, e) => ({
      chats: t.chats + e.stats.chats,
      optIns: t.optIns + e.stats.optIns,
      newContacts: t.newContacts + e.stats.newContacts,
    }),
    { chats: 0, optIns: 0, newContacts: 0 },
  );
  return (
    <>
      <TopBar title="Get WhatsApp subscribers" />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section className="space-y-2">
          <p className="max-w-2xl text-fg-muted">
            Links and QR codes that open a WhatsApp chat with your brand, with a message ready to
            send. Put them in your Instagram bio, ads, order inserts and packaging. New customers
            are added to your audience, tagged by where they came from, and (if you choose)
            subscribed to offers, with their own message as proof of consent.
          </p>
          <p className="text-sm">
            <Link href={`/w/${slug}/settings/grow/links`} className="text-primary hover:underline">
              Short links and printable QR posters with your logo →
            </Link>
          </p>
          <p className="text-sm">
            <Link href={`/w/${slug}/settings/grow/popups`} className="text-primary hover:underline">
              Sign-up pop-ups for your website (spin to win, exit intent, back in stock) →
            </Link>
          </p>
          <dl className="flex flex-wrap gap-3 text-sm" data-testid="grow-totals">
            {[
              ['Chats started', totals.chats],
              ['New contacts', totals.newContacts],
              ['Subscribed', totals.optIns],
            ].map(([k, v]) => (
              <div key={k} className="rounded-lg border border-border bg-surface px-4 py-2">
                <dt className="text-xs text-fg-muted">{k}</dt>
                <dd className="text-xl font-semibold">{v}</dd>
              </div>
            ))}
          </dl>
        </section>

        {page.canEdit ? (
          <section aria-labelledby="new-ep" className="space-y-3">
            <h2 id="new-ep" className="text-lg font-semibold">
              New link or QR code
            </h2>
            <NewEntryPointForm
              action={createEntryPointAction.bind(null, slug)}
              brand={page.brand}
              numbers={page.numbers}
            />
          </section>
        ) : null}

        <section aria-labelledby="eps" className="space-y-3">
          <h2 id="eps" className="text-lg font-semibold">
            Your links and QR codes
          </h2>
          {page.items.length ? (
            <ul className="space-y-3">
              {page.items.map((e) => (
                <EntryPointCard
                  key={e.id}
                  entry={e}
                  qrBase={`/w/${slug}/grow/${e.id}/qr`}
                  action={updateEntryPointAction.bind(null, slug, e.id)}
                  canEdit={page.canEdit}
                />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">None yet.</p>
          )}
        </section>

        <section aria-labelledby="widget" className="space-y-3">
          <h2 id="widget" className="text-lg font-semibold">
            Website chat button and pop-up
          </h2>
          <WidgetForm
            action={saveWidgetAction.bind(null, slug)}
            initial={widget}
            snippet={widget.token && ingress ? widgetSnippet(ingress, widget.token) : null}
            brand={page.brand}
            canEdit={page.canEdit}
          />
          {widget.token && !ingress ? (
            <p className="text-sm text-warning">
              Set INGRESS_PUBLIC_URL to get the website snippet.
            </p>
          ) : null}
        </section>
      </main>
    </>
  );
}
