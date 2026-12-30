import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { POPUP_KINDS, POPUP_KIND_LABELS, can, popupSnippet } from '@nudgely/core';
import { getPopupSite, listPopups } from '@nudgely/db';
import { createPopupAction, savePopupSiteAction } from '@/app/popup-actions';
import { PopupSiteForm } from '@/components/popup-builder';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { storefrontBaseUrl } from '@/lib/shopify';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Pop-ups' };
export const dynamic = 'force-dynamic';

const STATUS: Record<string, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'bg-surface-2 text-fg-muted' },
  live: { label: 'Live', className: 'bg-success-bg text-success' },
  paused: { label: 'Paused', className: 'bg-warning-bg text-warning' },
  archived: { label: 'Archived', className: 'bg-surface-2 text-fg-muted' },
};

const KIND_HELP: Record<string, string> = {
  classic: 'Phone number and optional email, with a welcome offer.',
  spin: 'A prize wheel. We pick the prize on our server.',
  exit_intent: 'Opens when a shopper is about to leave.',
  timed: 'Opens after some seconds or some scrolling.',
  back_in_stock: '“Notify me” on sold-out product pages.',
};

export default async function PopupsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [site, popups] = await Promise.all([
    getPopupSite(appPool(), actor),
    listPopups(appPool(), actor),
  ]);
  const ingress = storefrontBaseUrl();
  return (
    <>
      <TopBar title="Pop-ups" />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings/grow`} className="text-sm text-primary hover:underline">
          ← Get subscribers
        </Link>
        <p className="max-w-2xl text-fg-muted">
          Sign-up pop-ups for your website. Visitors leave their WhatsApp number (and email if you
          ask), tick a box to agree to offers, and become subscribers with that exact wording saved
          as proof. Test up to three versions and see which brings more sign-ups and sales.
        </p>

        <section aria-labelledby="site" className="space-y-3">
          <h2 id="site" className="text-lg font-semibold">
            Your website
          </h2>
          <PopupSiteForm
            action={savePopupSiteAction.bind(null, slug)}
            initial={site}
            snippet={ingress ? popupSnippet(ingress, site.token) : null}
            numbers={site.numbers}
            templates={site.templates}
            canEdit={site.canEdit}
          />
        </section>

        {site.canEdit ? (
          <section aria-labelledby="new" className="space-y-3">
            <h2 id="new" className="text-lg font-semibold">
              New pop-up
            </h2>
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {POPUP_KINDS.map((k) => (
                <li key={k}>
                  <form
                    action={createPopupAction.bind(null, slug)}
                    className="flex h-full flex-col gap-2 rounded-lg border border-border bg-surface p-4"
                  >
                    <input type="hidden" name="kind" value={k} />
                    <p className="font-medium">{POPUP_KIND_LABELS[k]}</p>
                    <p className="flex-1 text-sm text-fg-muted">{KIND_HELP[k]}</p>
                    <button className="min-h-10 self-start rounded-md border border-border px-3 text-sm">
                      Create
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="list" className="space-y-3">
          <h2 id="list" className="text-lg font-semibold">
            Your pop-ups
          </h2>
          {popups.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {popups.map((p) => {
                const st = STATUS[p.status] ?? STATUS.draft!;
                return (
                  <li key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <Link
                        href={`/w/${slug}/settings/grow/popups/${p.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {p.name}
                      </Link>
                      <p className="text-xs text-fg-muted">{p.kindLabel}</p>
                    </div>
                    <span className="text-sm text-fg-muted">
                      {p.views30d} views · {p.signups30d} sign-ups (30 days)
                    </span>
                    <span className={`rounded-full px-2 py-0.5 text-xs ${st.className}`}>
                      {st.label}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">None yet.</p>
          )}
        </section>
      </main>
    </>
  );
}
