import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { listAuditLogs } from '@nudgely/db';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Audit log' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const UUID_RE = /^[0-9a-f-]{36}$/i;

function parseCursor(raw: string | undefined): { occurredAt: Date; id: string } | undefined {
  if (!raw) return undefined;
  const [ts, id] = raw.split('_');
  const d = new Date(Number(ts));
  return id && UUID_RE.test(id) && !Number.isNaN(d.getTime()) ? { occurredAt: d, id } : undefined;
}

export default async function AuditPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ before?: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'audit.read') && !can(membership.role, 'audit.read_developer'))
    notFound();

  const before = parseCursor((await searchParams).before);
  const { entries, next } = await listAuditLogs(
    appPool(),
    { userId: user.id, workspaceId: membership.workspaceId, role: membership.role },
    { before },
  );

  return (
    <>
      <TopBar title="Audit log" />
      <main className="max-w-4xl p-4 lg:p-6">
        <p className="mb-4 text-fg-muted">
          Every change to members, invitations, credentials and billing, newest first. Entries
          can&apos;t be edited or deleted.
          {!can(membership.role, 'audit.read')
            ? ' As a developer you see API key and webhook events only.'
            : ''}
        </p>
        {entries.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface p-6 text-center text-fg-muted">
            Nothing recorded yet.
          </p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-fg-muted">
              <tr>
                <th scope="col" className="py-2 font-medium">
                  When (IST)
                </th>
                <th scope="col" className="py-2 font-medium">
                  Who
                </th>
                <th scope="col" className="py-2 font-medium">
                  What
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {entries.map((e) => (
                <tr key={e.id} className="align-top">
                  <td className="whitespace-nowrap py-2 pr-4 tabular-nums text-fg-muted">
                    {timeFmt.format(e.occurredAt)}
                  </td>
                  <td className="py-2 pr-4">
                    {e.actorEmail ?? (e.actorType === 'user' ? 'Former member' : e.actorType)}
                  </td>
                  <td className="py-2">{e.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <nav aria-label="Audit log pages" className="mt-4 flex gap-4 text-sm">
          {before ? (
            <Link
              href={`/w/${slug}/settings/audit`}
              className="font-medium text-primary underline underline-offset-2"
            >
              Newest
            </Link>
          ) : null}
          {next ? (
            <Link
              href={`/w/${slug}/settings/audit?before=${next.occurredAt.getTime()}_${next.id}`}
              className="font-medium text-primary underline underline-offset-2"
            >
              Older
            </Link>
          ) : null}
        </nav>
      </main>
    </>
  );
}
