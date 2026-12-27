import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can, shortUrl } from '@nudgely/core';
import { getPosterKit, listShortLinks } from '@nudgely/db';
import {
  createShortLinkAction,
  posterLogoAction,
  savePosterKitAction,
} from '@/app/short-link-actions';
import { PosterKitForm, ShortLinkForm } from '@/components/short-link-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Short links and QR posters' };
export const dynamic = 'force-dynamic';

export default async function ShortLinksPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [page, kit] = await Promise.all([
    listShortLinks(appPool(), actor),
    getPosterKit(appPool(), actor),
  ]);
  const base = linkBase();
  return (
    <>
      <TopBar title="Short links and QR posters" />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings/grow`} className="text-sm text-primary hover:underline">
          ← Get subscribers
        </Link>
        <p className="max-w-2xl text-fg-muted">
          Your own short links, like {base.replace(/^https?:\/\//, '')}/diwali, for print, ads and
          bios. Each one counts clicks (link previews and bots are left out). Print a QR poster with
          your logo for any link: every scan is a click too.
        </p>

        {page.canEdit ? (
          <section aria-labelledby="new-sl" className="space-y-3">
            <h2 id="new-sl" className="text-lg font-semibold">
              New short link
            </h2>
            <ShortLinkForm
              action={createShortLinkAction.bind(null, slug)}
              numbers={page.numbers}
              optins={page.optins}
              linkBase={base}
              submitLabel="Create link"
            />
          </section>
        ) : null}

        <section aria-labelledby="sls" className="space-y-3">
          <h2 id="sls" className="text-lg font-semibold">
            Your short links
          </h2>
          {page.items.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {page.items.map((l) => (
                <li key={l.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/w/${slug}/settings/grow/links/${l.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {l.name}
                    </Link>
                    <p className="truncate font-mono text-sm">
                      {shortUrl(base, l.slug).replace(/^https?:\/\//, '')}
                    </p>
                    <p className="truncate text-xs text-fg-muted">→ {l.destination}</p>
                  </div>
                  {l.paused || l.expired ? (
                    <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs text-fg-muted">
                      {l.paused ? 'Paused' : 'Expired'}
                    </span>
                  ) : null}
                  <span className="text-sm">
                    <strong>{l.clicks}</strong> clicks
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">None yet.</p>
          )}
        </section>

        <section aria-labelledby="kit" className="space-y-3">
          <h2 id="kit" className="text-lg font-semibold">
            Poster look
          </h2>
          <PosterKitForm
            action={savePosterKitAction.bind(null, slug)}
            logoAction={posterLogoAction.bind(null, slug)}
            initial={kit}
            logoUrl={kit.hasLogo ? `/w/${slug}/links/logo?v=${kit.logoSha256?.slice(0, 8)}` : null}
            canEdit={page.canEdit}
          />
        </section>
      </main>
    </>
  );
}
