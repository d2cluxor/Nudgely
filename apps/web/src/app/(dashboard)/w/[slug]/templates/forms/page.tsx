import type { Metadata } from 'next';
import Link from 'next/link';
import { ClipboardList } from 'lucide-react';
import { FLOW_CATEGORY_LABELS, FORM_STARTERS, can } from '@nudgely/core';
import { listForms } from '@nudgely/db';
import { createFormAction } from '@/app/form-actions';
import { ActionButton } from '@/components/forms';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Forms' };

const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });

const STATUS: Record<string, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'bg-surface-2 text-fg-muted' },
  published: { label: 'Live', className: 'bg-success-bg text-success' },
  deprecated: { label: 'Retired', className: 'bg-surface-2 text-fg-muted' },
  blocked: { label: 'Blocked by WhatsApp', className: 'bg-danger-bg text-danger' },
  throttled: { label: 'Slowed by WhatsApp', className: 'bg-warning-bg text-warning' },
};

export default async function FormsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ archived?: string }>;
}) {
  const { slug } = await params;
  const { archived } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const showArchived = archived === '1';
  const forms = await listForms(appPool(), actor, { archived: showArchived });
  const canWrite = can(membership.role, 'templates.write');

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-8 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="forms" />
        <div className="flex flex-wrap items-start gap-4">
          <p className="max-w-3xl flex-1 text-sm text-fg-muted">
            Forms open inside WhatsApp, so customers sign up, give feedback, book a callback or ask
            for a return without leaving the chat. Answers can fill in the contact (name, email,
            birthday, your own fields), add a tag and record a marketing opt-in. Send a form from
            the inbox, or add an “Open a form” button to a template for campaigns and journeys.{' '}
            <Link href={`/w/${slug}/templates/quizzes`} className="text-primary hover:underline">
              Product-finder quizzes →
            </Link>
          </p>
          {canWrite ? (
            <ActionButton action={createFormAction.bind(null, slug, null)} label="New blank form" />
          ) : null}
        </div>

        {forms.length ? (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Your forms">
            {forms.map((f) => {
              const st = STATUS[f.status] ?? STATUS.draft!;
              return (
                <li key={f.id}>
                  <Link
                    href={`/w/${slug}/templates/forms/${f.id}`}
                    data-testid="form-card"
                    className="block h-full rounded-lg border border-border bg-surface p-4 hover:border-primary"
                  >
                    <p className="flex items-center gap-2 font-semibold">
                      <ClipboardList aria-hidden className="size-4 text-primary" /> {f.name}
                    </p>
                    <p className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded-full px-2 py-0.5 font-medium ${st.className}`}>
                        {f.archived ? 'Archived' : st.label}
                      </span>
                      {f.edited ? (
                        <span className="rounded-full bg-info-bg px-2 py-0.5 font-medium text-info">
                          Unpublished changes
                        </span>
                      ) : null}
                      <span className="text-fg-muted">{FLOW_CATEGORY_LABELS[f.category]}</span>
                    </p>
                    <p className="mt-2 text-xs text-fg-muted">
                      {f.responses.toLocaleString('en-IN')}{' '}
                      {f.responses === 1 ? 'response' : 'responses'}
                      {f.lastResponseAt ? ` · last ${dateFmt.format(f.lastResponseAt)}` : ''}
                      {f.number ? ` · ${f.number}` : ''}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="rounded-md border border-dashed border-border p-4 text-sm text-fg-muted">
            {showArchived
              ? 'No archived forms.'
              : 'No forms yet. Start from a ready-made one below.'}
          </p>
        )}
        <p className="text-sm">
          <Link
            href={`/w/${slug}/templates/forms${showArchived ? '' : '?archived=1'}`}
            className="text-primary underline"
          >
            {showArchived ? 'Back to current forms' : 'Show archived forms'}
          </Link>
        </p>

        <section aria-labelledby="starters-title">
          <h2 id="starters-title" className="text-h3 font-semibold">
            Start from a ready-made form
          </h2>
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {FORM_STARTERS.map((s) => (
              <li
                key={s.key}
                data-testid={`starter-${s.key}`}
                className="flex flex-col rounded-lg border border-border bg-surface p-4"
              >
                <p className="font-semibold">{s.name}</p>
                <p className="mt-1 flex-1 text-sm text-fg-muted">{s.description}</p>
                <p className="mt-2 text-xs text-fg-muted">
                  {FLOW_CATEGORY_LABELS[s.category]} ·{' '}
                  {s.definition.pages.reduce((n, p) => n + p.fields.length, 0)} questions
                </p>
                {canWrite ? (
                  <div className="mt-2">
                    <ActionButton
                      action={createFormAction.bind(null, slug, s.key)}
                      label="Use this"
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      </main>
    </>
  );
}
