import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can, shortUrl } from '@nudgely/core';
import { getPosterKit, getShortLink, listShortLinks, shortLinkStats } from '@nudgely/db';
import {
  deleteShortLinkAction,
  pauseShortLinkAction,
  updateShortLinkAction,
} from '@/app/short-link-actions';
import { CopyField } from '@/components/channel-forms';
import {
  DeleteLinkForm,
  PauseButton,
  PosterBuilder,
  ShortLinkForm,
} from '@/components/short-link-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Short link' };
export const dynamic = 'force-dynamic';

const istDate = (d: Date) => new Date(d.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export default async function ShortLinkPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [link, stats, page, kit] = await Promise.all([
    getShortLink(appPool(), actor, id),
    shortLinkStats(appPool(), actor, id, 30),
    listShortLinks(appPool(), actor),
    getPosterKit(appPool(), actor),
  ]);
  if (!link || !stats) notFound();
  const url = shortUrl(linkBase(), link.slug);
  const peak = Math.max(1, ...stats.byDay.map((d) => d.clicks));
  return (
    <>
      <TopBar title={link.name} />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/settings/grow/links`}
          className="text-sm text-primary hover:underline"
        >
          ← Short links
        </Link>
        <section className="space-y-3">
          <CopyField label="Short link" value={url} testId="short-link-url" />
          <p className="break-all text-sm text-fg-muted">Opens {link.destination}</p>
          {link.paused ? (
            <p className="text-sm text-warning">Paused: the link shows “no longer available”.</p>
          ) : null}
          {link.expired ? <p className="text-sm text-warning">Expired.</p> : null}
          {link.expiresAt && !link.expired ? (
            <p className="text-sm text-fg-muted">Stops working after {istDate(link.expiresAt)}.</p>
          ) : null}
        </section>

        <section aria-labelledby="stats" className="space-y-3">
          <h2 id="stats" className="text-lg font-semibold">
            Clicks and scans
          </h2>
          <dl className="flex flex-wrap gap-3 text-sm" data-testid="short-link-stats">
            {(
              [
                ['Clicks', stats.total],
                ['Unique visitors', stats.unique],
                ['Bots and previews (not counted)', stats.bots],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-lg border border-border bg-surface px-4 py-2">
                <dt className="text-xs text-fg-muted">{k}</dt>
                <dd className="text-xl font-semibold">{v}</dd>
              </div>
            ))}
          </dl>
          <div>
            <h3 className="text-sm font-medium">Last 30 days</h3>
            <ol className="mt-2 flex h-24 items-end gap-0.5" aria-label="Clicks per day">
              {stats.byDay.map((d) => (
                <li
                  key={d.day}
                  title={`${d.day}: ${d.clicks} clicks, ${d.unique} unique`}
                  className="flex-1 rounded-t bg-primary/70"
                  style={{ height: `${Math.max(2, (d.clicks / peak) * 100)}%` }}
                >
                  <span className="sr-only">
                    {d.day}: {d.clicks} clicks
                  </span>
                </li>
              ))}
            </ol>
          </div>
          {stats.bySource.length ? (
            <table className="text-sm">
              <thead>
                <tr className="text-left text-fg-muted">
                  <th className="pr-6 font-medium">Where from</th>
                  <th className="font-medium">Clicks</th>
                </tr>
              </thead>
              <tbody>
                {stats.bySource.map((s) => (
                  <tr key={s.source ?? '-'}>
                    <td className="pr-6">{s.source ? `?src=${s.source}` : 'The plain link'}</td>
                    <td>{s.clicks}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>

        <section aria-labelledby="poster" className="space-y-3">
          <h2 id="poster" className="text-lg font-semibold">
            QR poster
          </h2>
          {!kit.hasLogo ? (
            <p className="text-sm text-fg-muted">
              Add your logo and colour under{' '}
              <Link
                href={`/w/${slug}/settings/grow/links#kit`}
                className="text-primary hover:underline"
              >
                Poster look
              </Link>
              .
            </p>
          ) : null}
          <PosterBuilder
            base={`/w/${slug}/links/${link.id}/poster`}
            headline={kit.headline}
            subtext={kit.subtext}
          />
        </section>

        {page.canEdit ? (
          <>
            <section aria-labelledby="edit" className="space-y-3">
              <h2 id="edit" className="text-lg font-semibold">
                Edit
              </h2>
              <ShortLinkForm
                action={updateShortLinkAction.bind(null, slug, link.id)}
                numbers={page.numbers}
                optins={page.optins}
                initial={{
                  name: link.name,
                  kind: link.kind,
                  targetUrl: link.targetUrl,
                  waText: link.waText,
                  channelAccountId: link.channelAccountId,
                  entryPointId: link.entryPointId,
                  utm: link.utm,
                  expiresOn: link.expiresAt ? istDate(link.expiresAt) : '',
                }}
                submitLabel="Save"
              />
              <PauseButton
                action={pauseShortLinkAction.bind(null, slug, link.id, !link.paused)}
                paused={link.paused}
              />
            </section>
            <section aria-labelledby="delete" className="space-y-3">
              <h2 id="delete" className="text-lg font-semibold">
                Delete
              </h2>
              <p className="max-w-2xl text-sm text-fg-muted">
                The link stops working at once. Its ending stays reserved for you, so a printed
                poster never opens someone else’s page.
              </p>
              <DeleteLinkForm action={deleteShortLinkAction.bind(null, slug, link.id)} />
            </section>
          </>
        ) : null}
      </main>
    </>
  );
}
