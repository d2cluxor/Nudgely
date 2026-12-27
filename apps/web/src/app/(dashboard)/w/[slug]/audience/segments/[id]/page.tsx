import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { can, describeRule, isGroup, type SegmentGroup } from '@nudgely/core';
import { exportAccess, getSegment, listSegmentExports } from '@nudgely/db';
import {
  archiveSegmentAction,
  previewSegmentAction,
  refreshSegmentAction,
  saveSegmentAction,
} from '@/app/segment-actions';
import { exportSegmentAction } from '@/app/export-import-actions';
import { ActionButton } from '@/components/forms';
import { ReachPanel } from '@/components/reach-panel';
import { SegmentBuilder } from '@/components/segment-builder';
import { SegmentExportPanel } from '@/components/segment-export-panel';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Segment' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

function Rules({ group }: { group: SegmentGroup }) {
  return (
    <ul className="space-y-1">
      {group.rules.map((r, i) => (
        <li key={i} className="text-sm">
          {i > 0 ? (
            <span className="mr-1 text-xs font-semibold uppercase text-fg-subtle">
              {group.match === 'all' ? 'and' : 'or'}
            </span>
          ) : null}
          {isGroup(r) ? (
            <div className="ml-4 mt-1 rounded-md border border-dashed border-border-input p-2">
              <Rules group={r} />
            </div>
          ) : (
            describeRule(r)
          )}
        </li>
      ))}
    </ul>
  );
}

export default async function SegmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ edit?: string; page?: string }>;
}) {
  const { slug, id } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const page = Math.max(0, Number(sp.page) || 0);
  const s = await getSegment(
    appPool(),
    { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
    id,
    { page },
  );
  if (!s) notFound();
  const canWrite = can(membership.role, 'segments.write');
  const access = exportAccess(membership.role);
  const exports = access.allowed
    ? await listSegmentExports(
        appPool(),
        { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
        { segmentId: s.id, limit: 10 },
      )
    : [];
  const base = `/w/${slug}/audience/segments/${s.id}`;

  if (sp.edit === '1' && canWrite) {
    return (
      <>
        <TopBar title={`Edit ${s.name}`} />
        <main className="max-w-7xl space-y-6 p-4 lg:p-6">
          <Link
            href={base}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> Back to segment
          </Link>
          <SegmentBuilder
            mode="edit"
            initial={{
              name: s.name,
              description: s.description ?? '',
              kind: s.kind === 'static' ? 'static' : 'dynamic',
              definition: s.definition,
            }}
            initialCounts={s.counts}
            preview={previewSegmentAction.bind(null, slug)}
            save={saveSegmentAction.bind(null, slug, s.id)}
          />
        </main>
      </>
    );
  }

  return (
    <>
      <TopBar title={s.name} />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/audience/segments`}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> Segments
          </Link>
          <span className="flex-1" />
          {canWrite ? (
            <>
              {s.kind === 'dynamic' ? (
                <ActionButton
                  action={refreshSegmentAction.bind(null, slug, s.id)}
                  label="Refresh now"
                />
              ) : null}
              <Link
                href={`${base}?edit=1`}
                className="inline-flex min-h-9 items-center rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
              >
                Edit
              </Link>
              <ActionButton
                action={archiveSegmentAction.bind(null, slug, s.id)}
                label="Delete"
                tone="danger"
                confirmText={`Delete the segment “${s.name}”? Contacts are not deleted.`}
              />
            </>
          ) : null}
        </div>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="space-y-6">
            <section
              aria-labelledby="rules-title"
              className="rounded-lg border border-border bg-surface p-4"
            >
              <h2 id="rules-title" className="font-semibold">
                Rules{' '}
                <span className="ml-1 text-sm font-normal capitalize text-fg-muted">
                  · {s.kind}
                </span>
              </h2>
              {s.description ? <p className="mt-1 text-sm text-fg-muted">{s.description}</p> : null}
              <div className="mt-2">
                <Rules group={s.definition} />
              </div>
              <p className="mt-3 text-xs text-fg-subtle">
                {s.kind === 'static' ? 'Snapshot taken ' : 'Members last worked out '}
                {s.lastComputedAt ? timeFmt.format(s.lastComputedAt) : 'never'}.
                {s.kind === 'dynamic'
                  ? ` Refreshed automatically about every ${s.refreshMinutes} minutes.`
                  : ''}
              </p>
            </section>

            <section aria-labelledby="members-title">
              <h2 id="members-title" className="font-semibold">
                Members
              </h2>
              {s.members.length === 0 ? (
                <p className="mt-2 text-sm text-fg-muted">No one matches right now.</p>
              ) : (
                <table className="mt-2 w-full text-left text-sm">
                  <thead className="text-fg-muted">
                    <tr>
                      <th scope="col" className="py-1 pr-4 font-medium">
                        Name
                      </th>
                      <th scope="col" className="py-1 pr-4 font-medium">
                        Mobile
                      </th>
                      <th scope="col" className="py-1 font-medium">
                        Email
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {s.members.map((m) => (
                      <tr key={m.id}>
                        <td className="py-1.5 pr-4">
                          <Link
                            href={`/w/${slug}/audience/${m.id}`}
                            className="text-primary hover:underline"
                          >
                            {m.name ?? 'Unnamed contact'}
                          </Link>
                        </td>
                        <td className="py-1.5 pr-4 font-mono text-xs">{m.phone ?? '—'}</td>
                        <td className="py-1.5">{m.email ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <nav aria-label="Member pages" className="mt-2 flex gap-4 text-sm">
                {page > 0 ? (
                  <Link
                    href={page === 1 ? base : `${base}?page=${page - 1}`}
                    className="text-primary hover:underline"
                  >
                    Previous
                  </Link>
                ) : null}
                {s.members.length === 50 && (page + 1) * 50 < s.memberCount ? (
                  <Link href={`${base}?page=${page + 1}`} className="text-primary hover:underline">
                    Next
                  </Link>
                ) : null}
              </nav>
            </section>
          </div>

          <aside className="space-y-4">
            <ReachPanel counts={s.counts} />
            {access.allowed ? (
              <SegmentExportPanel
                memberCount={s.counts.total}
                masked={access.masked}
                run={exportSegmentAction.bind(null, slug, s.id)}
              />
            ) : null}
            {exports.length ? (
              <section
                aria-labelledby="exports-title"
                className="rounded-lg border border-border bg-surface p-4"
              >
                <h2 id="exports-title" className="text-sm font-medium text-fg-muted">
                  Exports
                </h2>
                <ul className="mt-1 space-y-2 text-sm">
                  {exports.map((e) => (
                    <li key={e.id}>
                      <div>
                        {timeFmt.format(e.createdAt)} · {e.rows?.toLocaleString('en-IN') ?? '—'}{' '}
                        rows{e.masked ? ' · masked' : ''}
                      </div>
                      <div className="text-xs text-fg-muted">
                        {e.by ?? '—'} ·{' '}
                        {e.status === 'done' && e.delivery === 'direct'
                          ? 'downloaded'
                          : e.status === 'done'
                            ? e.downloadable
                              ? 'ready'
                              : 'link expired'
                            : e.status === 'failed'
                              ? `failed: ${e.error ?? 'unknown'}`
                              : e.status === 'deleted'
                                ? 'file deleted'
                                : 'preparing…'}
                      </div>
                      {e.downloadable ? (
                        <a
                          href={`/w/${slug}/audience/exports/${e.id}`}
                          className="text-xs text-primary hover:underline"
                        >
                          Download {e.fileName}
                        </a>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <section
              aria-labelledby="used-title"
              className="rounded-lg border border-border bg-surface p-4"
            >
              <h2 id="used-title" className="text-sm font-medium text-fg-muted">
                Used by
              </h2>
              {s.usedBy.length ? (
                <ul className="mt-1 text-sm">
                  {s.usedBy.map((c) => (
                    <li key={c.id}>
                      {c.name} <span className="capitalize text-fg-muted">· {c.status}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-sm">No campaigns yet.</p>
              )}
            </section>
          </aside>
        </div>
      </main>
    </>
  );
}
