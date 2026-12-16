import type { Metadata } from 'next';
import Link from 'next/link';
import { Filter } from 'lucide-react';
import { can } from '@nudgely/core';
import { listSegments } from '@nudgely/db';
import { AudienceTabs } from '@/components/audience-tabs';
import { EmptyState } from '@/components/empty-state';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Segments' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

export default async function SegmentsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const segments = await listSegments(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const canWrite = can(membership.role, 'segments.write');
  const base = `/w/${slug}/audience/segments`;

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <AudienceTabs
          slug={slug}
          current="segments"
          canImport={can(membership.role, 'contacts.import')}
        />
        <div className="flex items-center gap-3">
          <p className="flex-1 text-sm text-fg-muted">
            Groups of contacts defined by rules. Use them for campaigns and reports.
          </p>
          {canWrite ? (
            <Link
              href={`${base}/new`}
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
            >
              New segment
            </Link>
          ) : null}
        </div>
        {segments.length === 0 ? (
          <EmptyState
            icon={Filter}
            title="No segments yet"
            body="For example: everyone who ordered twice and opted in to WhatsApp, or COD buyers who cancelled before."
          />
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-fg-muted">
              <tr>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Segment
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Type
                </th>
                <th scope="col" className="py-2 pr-4 text-right font-medium">
                  Contacts
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Updated
                </th>
                <th scope="col" className="py-2 font-medium">
                  Campaigns
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {segments.map((s) => (
                <tr key={s.id}>
                  <td className="py-2 pr-4">
                    <Link
                      href={`${base}/${s.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {s.name}
                    </Link>
                    {s.description ? (
                      <p className="text-xs text-fg-muted">{s.description}</p>
                    ) : null}
                  </td>
                  <td className="py-2 pr-4 capitalize">{s.kind}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">
                    {s.memberCount.toLocaleString('en-IN')}
                  </td>
                  <td className="py-2 pr-4 text-fg-muted">
                    {s.lastComputedAt ? timeFmt.format(s.lastComputedAt) : '—'}
                  </td>
                  <td className="py-2 text-fg-muted">{s.campaigns || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </main>
    </>
  );
}
