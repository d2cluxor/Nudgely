import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getForm, listFormResponses } from '@nudgely/db';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Form responses' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

export default async function FormResponsesPage({
  params,
}: {
  params: Promise<{ slug: string; formId: string }>;
}) {
  const { slug, formId } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'contacts.read_pii')) notFound();
  const form = await getForm(appPool(), actor, formId);
  if (!form) notFound();
  const rows = await listFormResponses(appPool(), actor, formId, { limit: 500 });
  const def = form.publishedDefinition ?? form.definition;
  const columns = def.pages.flatMap((p) => p.fields.map((f) => ({ key: f.id, label: f.label })));
  const canExport = can(membership.role, 'contacts.export_pii');

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="forms" />
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-sm">
              <Link
                href={`/w/${slug}/templates/forms/${form.id}`}
                className="text-primary underline"
              >
                ← {form.name}
              </Link>
            </p>
            <h1 className="mt-1 text-h2 font-semibold">Responses</h1>
            <p className="text-sm text-fg-muted">
              {form.responses.toLocaleString('en-IN')} in total
              {rows.length < form.responses ? ` · showing the latest ${rows.length}` : ''}
            </p>
          </div>
          {canExport && rows.length ? (
            <a
              href={`/w/${slug}/templates/forms/${form.id}/responses/csv`}
              data-testid="responses-csv"
              className="inline-flex min-h-11 items-center rounded-md border border-border px-4 font-medium hover:bg-surface-2"
            >
              Download CSV
            </a>
          ) : null}
        </div>

        {rows.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-sm" data-testid="responses-table">
              <thead className="bg-surface-2 text-xs text-fg-muted">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">
                    When
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Customer
                  </th>
                  {columns.map((c) => (
                    <th key={c.key} scope="col" className="px-3 py-2 font-medium">
                      {c.label}
                    </th>
                  ))}
                  <th scope="col" className="px-3 py-2 font-medium">
                    Saved to contact
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-surface">
                {rows.map((r) => {
                  const by = new Map(r.answers.map((a) => [a.key, a.text]));
                  const saved = Object.keys(r.saved);
                  return (
                    <tr key={r.id}>
                      <td className="whitespace-nowrap px-3 py-2">
                        {dateFmt.format(r.submittedAt)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {r.contactId ? (
                          <Link
                            href={`/w/${slug}/audience/${r.contactId}`}
                            className="text-primary underline"
                          >
                            {r.contactName ?? r.phone ?? 'Contact'}
                          </Link>
                        ) : (
                          (r.phone ?? '—')
                        )}
                      </td>
                      {columns.map((c) => (
                        <td key={c.key} className="max-w-xs px-3 py-2 align-top">
                          {by.get(c.key) || <span className="text-fg-subtle">—</span>}
                        </td>
                      ))}
                      <td className="px-3 py-2 text-xs text-fg-muted">
                        {saved.length
                          ? saved
                              .map((k) =>
                                k === 'opt_in'
                                  ? 'opt-in'
                                  : k === 'attributes'
                                    ? 'custom fields'
                                    : k.replace('_', ' '),
                              )
                              .join(', ')
                          : r.answers.length
                            ? 'nothing new'
                            : 'erased'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="rounded-md border border-dashed border-border p-4 text-sm text-fg-muted">
            No responses yet. Send the form from the inbox or a template button.
          </p>
        )}
      </main>
    </>
  );
}
