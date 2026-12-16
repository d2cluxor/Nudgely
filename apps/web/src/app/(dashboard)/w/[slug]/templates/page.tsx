import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@nudgely/core';
import { TEMPLATE_LANGUAGES } from '@nudgely/core/templates';
import { listTemplates } from '@nudgely/db';
import { createTemplateAction } from '@/app/template-actions';
import { NewTemplateForm, StarterButton } from '@/components/template-forms';
import { TemplateStatusBadge } from '@/components/template-status';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { TEMPLATE_STARTERS } from '@/lib/template-starters';

export const metadata: Metadata = { title: 'Templates' };

const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });
const langLabel = (code: string) => TEMPLATE_LANGUAGES.find((l) => l.code === code)?.label ?? code;

export default async function TemplatesPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const templates = await listTemplates(appPool(), actor);
  const canWrite = can(membership.role, 'templates.write');
  const action = createTemplateAction.bind(null, slug);
  const existing = new Set(templates.map((t) => `${t.name}|${t.language}`));

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-8 p-4 lg:p-6">
        <p className="max-w-3xl text-sm text-fg-muted">
          WhatsApp only sends business-started messages from templates Meta has approved. Write them
          here; you can submit them once WhatsApp is connected.
        </p>

        {templates.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Template
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Category
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Language
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Updated
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {templates.map((t) => (
                  <tr key={t.id}>
                    <td className="max-w-md py-2 pr-4">
                      <Link
                        href={`/w/${slug}/templates/${t.id}`}
                        className="font-mono text-sm font-medium text-primary hover:underline"
                      >
                        {t.name}
                      </Link>
                      <p className="truncate text-xs text-fg-muted">
                        {t.bodyPreview || 'No text yet'}
                      </p>
                    </td>
                    <td className="py-2 pr-4">
                      <TemplateStatusBadge status={t.status} />
                    </td>
                    <td className="py-2 pr-4 capitalize">{t.category}</td>
                    <td className="py-2 pr-4">{langLabel(t.language)}</td>
                    <td className="py-2 text-fg-muted">
                      {dateFmt.format(t.updatedAt)} · v{t.version}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {canWrite ? (
          <>
            <section aria-labelledby="starters-title">
              <h2 id="starters-title" className="text-h3 font-semibold">
                {templates.length ? 'Ready-made templates' : 'Start from a ready template'}
              </h2>
              <ul className="mt-3 grid gap-4 md:grid-cols-3">
                {TEMPLATE_STARTERS.map((s) => {
                  const added = existing.has(`${s.draft.name}|${s.draft.language}`);
                  return (
                    <li
                      key={s.key}
                      className="flex flex-col rounded-lg border border-border bg-surface p-4"
                    >
                      <h3 className="font-semibold">{s.title}</h3>
                      <p className="mt-1 flex-1 text-sm text-fg-muted">{s.description}</p>
                      <p className="mt-2 text-xs capitalize text-fg-subtle">
                        {s.draft.category} · English
                      </p>
                      <div className="mt-3">
                        {added ? (
                          <span className="text-sm text-fg-muted">Already added</span>
                        ) : (
                          <StarterButton action={action} starter={s.key} label={`Use ${s.title}`} />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section
              aria-labelledby="new-title"
              className="max-w-3xl rounded-lg border border-border bg-surface p-6"
            >
              <h2 id="new-title" className="text-h3 font-semibold">
                Write your own
              </h2>
              <NewTemplateForm action={action} />
            </section>
          </>
        ) : templates.length === 0 ? (
          <p className="text-fg-muted">
            No templates yet. Owners, admins and marketers can create them.
          </p>
        ) : null}
      </main>
    </>
  );
}
