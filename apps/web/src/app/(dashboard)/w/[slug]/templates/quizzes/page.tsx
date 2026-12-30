import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@nudgely/core';
import { QUIZ_STARTER_LIST, listQuizzes } from '@nudgely/db';
import { createQuizAction } from '@/app/popup-actions';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Product quizzes' };
export const dynamic = 'force-dynamic';

const STATUS: Record<string, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'bg-surface-2 text-fg-muted' },
  live: { label: 'Live', className: 'bg-success-bg text-success' },
  archived: { label: 'Archived', className: 'bg-surface-2 text-fg-muted' },
};

export default async function QuizzesPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const quizzes = await listQuizzes(appPool(), actor);
  const canWrite = can(membership.role, 'templates.write');
  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-8 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="forms" />
        <Link href={`/w/${slug}/templates/forms`} className="text-sm text-primary hover:underline">
          ← Forms
        </Link>
        <p className="max-w-3xl text-sm text-fg-muted">
          A product-finder quiz opens inside WhatsApp: a few taps, then a message with the products
          that fit, from your Shopify catalogue. Answers are saved on the contact for later
          campaigns. Start it with a keyword (also from a link or QR code), after a pop-up sign-up,
          or with an “Open a form” template button in a journey.
        </p>

        {canWrite ? (
          <section aria-labelledby="new" className="space-y-3">
            <h2 id="new" className="text-lg font-semibold">
              New quiz
            </h2>
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ...QUIZ_STARTER_LIST,
                { key: '', name: 'Blank quiz', description: 'Start from scratch.', keyword: '' },
              ].map((s) => (
                <li key={s.key || 'blank'}>
                  <form
                    action={createQuizAction.bind(null, slug)}
                    className="flex h-full flex-col gap-2 rounded-lg border border-border bg-surface p-4"
                  >
                    <input type="hidden" name="starterKey" value={s.key} />
                    <p className="font-medium">{s.name}</p>
                    <p className="flex-1 text-sm text-fg-muted">{s.description}</p>
                    <button className="min-h-10 self-start rounded-md border border-border px-3 text-sm">
                      Use this
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="list" className="space-y-3">
          <h2 id="list" className="text-lg font-semibold">
            Your quizzes
          </h2>
          {quizzes.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
              {quizzes.map((q) => {
                const st = STATUS[q.status] ?? STATUS.draft!;
                return (
                  <li key={q.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <Link
                        href={`/w/${slug}/templates/quizzes/${q.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {q.name}
                      </Link>
                      <p className="text-xs text-fg-muted">
                        {q.startKeyword ? `Keyword: ${q.startKeyword}` : 'No keyword'}
                      </p>
                    </div>
                    <span className="text-sm text-fg-muted">{q.completions} completed</span>
                    <span className={`rounded-full px-2 py-0.5 text-xs ${st.className}`}>
                      {st.label}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">None yet.</p>
          )}
        </section>
      </main>
    </>
  );
}
