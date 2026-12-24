import type { Metadata } from 'next';
import Link from 'next/link';
import { Search, Users } from 'lucide-react';
import { can } from '@nudgely/core';
import { listContacts } from '@nudgely/db';
import { addContactAction } from '@/app/contact-actions';
import { AddContactForm } from '@/components/contact-forms';
import { AudienceTabs } from '@/components/audience-tabs';
import { EmptyState } from '@/components/empty-state';
import { ConsentBadge } from '@/components/status-badge';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Audience' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

function decodeCursor(v: string | undefined): { createdAt: Date; id: string } | undefined {
  if (!v) return undefined;
  const [ts, id] = v.split('_');
  const d = new Date(Number(ts));
  return id && !Number.isNaN(d.getTime()) ? { createdAt: d, id } : undefined;
}

export default async function AudiencePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ q?: string; before?: string; add?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const q = (sp.q ?? '').slice(0, 200);
  const before = decodeCursor(sp.before);
  const { contacts, next } = await listContacts(appPool(), actor, { q, before, limit: 50 });
  const canAdd = can(membership.role, 'contacts.import');
  const showAdd = canAdd && sp.add === '1';
  const base = `/w/${slug}/audience`;
  const nextHref = next
    ? `${base}?${new URLSearchParams({ ...(q ? { q } : {}), before: `${next.createdAt.getTime()}_${next.id}` })}`
    : null;

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <AudienceTabs slug={slug} current="contacts" canImport={canAdd} />
        <div className="flex flex-wrap items-center gap-3">
          <form role="search" action={base} className="flex flex-1 items-center gap-2">
            <label htmlFor="q" className="sr-only">
              Search contacts
            </label>
            <div className="relative flex-1 sm:max-w-md">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fg-subtle"
              />
              <input
                id="q"
                name="q"
                type="search"
                defaultValue={q}
                placeholder="Name, mobile or email"
                className="block min-h-11 w-full rounded-md border border-border-input bg-bg pl-9 pr-3"
              />
            </div>
            <button
              type="submit"
              className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
            >
              Search
            </button>
          </form>
          {canAdd ? (
            <Link
              href={showAdd ? base : `${base}?add=1`}
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
            >
              {showAdd ? 'Close' : 'Add contact'}
            </Link>
          ) : null}
          <Link
            href={`/w/${slug}/settings/grow`}
            className="inline-flex min-h-11 items-center rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
          >
            Get subscribers
          </Link>
        </div>

        {showAdd ? (
          <section
            aria-labelledby="add-title"
            className="rounded-lg border border-border bg-surface p-6"
          >
            <h2 id="add-title" className="mb-4 text-h3 font-semibold">
              Add a contact
            </h2>
            <AddContactForm action={addContactAction.bind(null, slug)} />
          </section>
        ) : null}

        {contacts.length === 0 && !q && !before ? (
          <EmptyState
            icon={Users}
            title="No contacts yet"
            body="Contacts arrive from your Shopify store once it is connected. You can also import a CSV or add people by hand."
          />
        ) : contacts.length === 0 ? (
          <p className="text-fg-muted">No contacts match “{q}”.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Contacts{q ? ` matching ${q}` : ''}</caption>
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Name
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Mobile
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Email
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    WhatsApp marketing
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Email marketing
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Added
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {contacts.map((c) => (
                  <tr key={c.id}>
                    <td className="py-2 pr-4">
                      <Link
                        href={`${base}/${c.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {c.name ?? 'Unnamed contact'}
                      </Link>
                    </td>
                    <td className="py-2 pr-4 font-mono text-xs">{c.phone ?? '—'}</td>
                    <td className="py-2 pr-4">{c.email ?? '—'}</td>
                    <td className="py-2 pr-4">
                      <ConsentBadge state={c.whatsappMarketing} prefix="WhatsApp marketing" />
                    </td>
                    <td className="py-2 pr-4">
                      <ConsentBadge state={c.emailMarketing} prefix="Email marketing" />
                    </td>
                    <td className="py-2 text-fg-muted">{dateFmt.format(c.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <nav aria-label="Pages" className="flex gap-4 text-sm">
          {before ? (
            <Link
              href={q ? `${base}?q=${encodeURIComponent(q)}` : base}
              className="text-primary hover:underline"
            >
              Back to newest
            </Link>
          ) : null}
          {nextHref ? (
            <Link href={nextHref} className="text-primary hover:underline">
              Older contacts
            </Link>
          ) : null}
        </nav>

        {contacts[0]?.masked ? (
          <p className="text-sm text-fg-muted">
            Mobile numbers and emails are partly hidden for your role.
          </p>
        ) : null}
      </main>
    </>
  );
}
