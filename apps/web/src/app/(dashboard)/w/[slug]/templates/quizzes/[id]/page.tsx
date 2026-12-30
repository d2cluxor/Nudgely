import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getQuiz, quizReport } from '@nudgely/db';
import { saveQuizAction, setQuizStatusAction } from '@/app/popup-actions';
import { CopyField } from '@/components/channel-forms';
import { QuizBuilder, QuizStatusForm } from '@/components/popup-builder';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Product quiz' };
export const dynamic = 'force-dynamic';

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

export default async function QuizPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const quiz = await getQuiz(appPool(), actor, id);
  if (!quiz) notFound();
  const report = await quizReport(appPool(), actor, id);
  const canWrite = can(membership.role, 'templates.write');
  return (
    <>
      <TopBar title={quiz.name} />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/templates/quizzes`}
          className="text-sm text-primary hover:underline"
        >
          ← Quizzes
        </Link>
        <section className="space-y-2 rounded-lg border border-border bg-surface p-4 text-sm">
          <p>
            Status: <strong>{quiz.status}</strong>. The quiz runs on the WhatsApp form{' '}
            <Link
              href={`/w/${slug}/templates/forms/${quiz.formId}`}
              className="text-primary hover:underline"
            >
              behind it
            </Link>{' '}
            ({quiz.formStatus}
            {quiz.formNeedsPublish ? ', has changes to publish' : ''}).
          </p>
          {quiz.formNeedsPublish ? (
            <p className="text-warning">
              Publish the form after saving changes, so WhatsApp shows the new questions.
            </p>
          ) : null}
          {quiz.startLink ? (
            <CopyField label="Start link (for bios, ads and QR codes)" value={quiz.startLink} />
          ) : null}
          {canWrite ? (
            <QuizStatusForm
              action={setQuizStatusAction.bind(null, slug, id)}
              status={quiz.status}
            />
          ) : null}
        </section>

        <QuizBuilder
          key={quiz.updatedAt.toISOString()}
          name={quiz.name}
          definition={quiz.definition}
          startKeyword={quiz.startKeyword}
          messageBody={quiz.messageBody}
          saveAction={saveQuizAction.bind(null, slug, id)}
          canEdit={canWrite}
        />

        {report ? (
          <section aria-labelledby="report" className="space-y-3">
            <h2 id="report" className="text-lg font-semibold">
              Results
            </h2>
            <p className="text-sm">
              {report.completions} completed · {report.orders} orders within 30 days ·{' '}
              {inr.format(report.revenue)}
            </p>
            {report.results.length ? (
              <ul className="text-sm">
                {report.results.map((r) => (
                  <li key={r.target}>
                    {r.title}: {r.count}
                  </li>
                ))}
              </ul>
            ) : null}
            {report.answers.map((a) => (
              <div key={a.question} className="text-sm">
                <p className="font-medium">{a.question}</p>
                <ul className="text-fg-muted">
                  {a.options.map((o) => (
                    <li key={o.label}>
                      {o.label}: {o.count}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        ) : null}
      </main>
    </>
  );
}
