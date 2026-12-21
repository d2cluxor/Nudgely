import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Search } from 'lucide-react';
import { can } from '@nudgely/core';
import {
  LIBRARY_GROUPS,
  TEMPLATE_LIBRARY,
  libraryDraft,
  type LibraryUse,
} from '@nudgely/core/template-library';
import { TEMPLATE_LANGUAGES } from '@nudgely/core/templates';
import { listTemplates } from '@nudgely/db';
import { createTemplateAction } from '@/app/template-actions';
import { StarterButton } from '@/components/template-forms';
import { TopBar } from '@/components/top-bar';
import { WaTemplateBubble } from '@/components/wa-chat';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Template library' };

const USE_LABEL: Record<LibraryUse, string> = {
  campaign: 'For campaigns',
  journey: 'For journeys',
  reply: 'For replies',
};
const langLabel = (code: string) => TEMPLATE_LANGUAGES.find((l) => l.code === code)?.label ?? code;

export default async function TemplateLibraryPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ group?: string; q?: string }>;
}) {
  const { slug } = await params;
  const { group = 'all', q = '' } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const existing = new Set(
    (await listTemplates(appPool(), actor)).map((t) => `${t.name}|${t.language}`),
  );
  const canWrite = can(membership.role, 'templates.write');
  const action = createTemplateAction.bind(null, slug);
  const needle = q.trim().toLowerCase();
  const items = TEMPLATE_LIBRARY.filter(
    (t) =>
      (group === 'all' || t.group === group) &&
      (!needle || `${t.title} ${t.description} ${t.draft.body}`.toLowerCase().includes(needle)),
  );
  const base = `/w/${slug}/templates/library`;
  const href = (g: string) => `${base}?group=${g}${q ? `&q=${encodeURIComponent(q)}` : ''}`;

  return (
    <>
      <TopBar title="Template library" />
      <main className="max-w-7xl space-y-6 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/templates`}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-4" /> Templates
        </Link>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="text-h2 font-semibold">
              {TEMPLATE_LIBRARY.length} ready-made templates
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-fg-muted">
              Written for Indian D2C brands and checked against WhatsApp&rsquo;s rules. Pick one,
              change the wording to your brand&rsquo;s voice, then submit it to Meta for approval.
            </p>
          </div>
          <form action={base} className="relative w-full max-w-xs">
            <input type="hidden" name="group" value={group} />
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fg-subtle"
            />
            <label htmlFor="lib-q" className="sr-only">
              Search templates
            </label>
            <input
              id="lib-q"
              name="q"
              defaultValue={q}
              placeholder="Search, e.g. Diwali, refund"
              className="min-h-11 w-full rounded-full border border-border-input bg-surface pr-4 pl-9 text-sm"
            />
          </form>
        </div>

        <nav aria-label="Template groups" className="flex gap-2 overflow-x-auto pb-1">
          {[{ key: 'all', title: 'All' }, ...LIBRARY_GROUPS].map((g) => {
            const active = g.key === group;
            const count =
              g.key === 'all'
                ? TEMPLATE_LIBRARY.length
                : TEMPLATE_LIBRARY.filter((t) => t.group === g.key).length;
            return (
              <Link
                key={g.key}
                href={href(g.key)}
                aria-current={active ? 'page' : undefined}
                className={`inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium ${
                  active ? 'bg-primary text-primary-fg' : 'bg-surface-2 text-fg-muted hover:text-fg'
                }`}
              >
                {g.title}
                <span className={active ? 'opacity-80' : 'text-fg-subtle'}>{count}</span>
              </Link>
            );
          })}
        </nav>

        {items.length ? (
          <ul className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((t) => {
              const draft = libraryDraft(t.key, linkBase())!;
              const added = existing.has(`${draft.name}|${draft.language}`);
              return (
                <li
                  key={t.key}
                  className="flex flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-sm"
                >
                  <div className="wa-wall flex-1 bg-wa-wall px-3 pt-2 pb-4">
                    <WaTemplateBubble draft={draft} />
                  </div>
                  <div className="space-y-2 border-t border-border p-4">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-semibold">{t.title}</h3>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
                          draft.category === 'marketing'
                            ? 'bg-primary/10 text-primary'
                            : draft.category === 'utility'
                              ? 'bg-success/10 text-success'
                              : 'bg-warning/15 text-warning'
                        }`}
                      >
                        {draft.category}
                      </span>
                    </div>
                    <p className="text-sm text-fg-muted">{t.description}</p>
                    <p className="text-xs text-fg-subtle">
                      {USE_LABEL[t.use]} · {langLabel(draft.language)} ·{' '}
                      <span className="font-mono">{draft.name}</span>
                    </p>
                    {canWrite ? (
                      added ? (
                        <p className="text-sm text-fg-muted">Already in your templates</p>
                      ) : (
                        <StarterButton action={action} starter={t.key} label="Use this template" />
                      )
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-fg-muted">No templates match. Try another word or group.</p>
        )}
      </main>
    </>
  );
}
