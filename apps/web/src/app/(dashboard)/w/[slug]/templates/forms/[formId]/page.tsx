import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getForm, listChannelAccounts } from '@nudgely/db';
import { archiveFormAction, publishFormAction, saveFormAction } from '@/app/form-actions';
import { FormBuilder } from '@/components/form-builder';
import { ActionButton } from '@/components/forms';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { flowEndpointSetup } from '@/lib/whatsapp';

export const metadata: Metadata = { title: 'Form' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

export default async function FormPage({
  params,
}: {
  params: Promise<{ slug: string; formId: string }>;
}) {
  const { slug, formId } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [form, accounts] = await Promise.all([
    getForm(appPool(), actor, formId),
    listChannelAccounts(appPool(), actor),
  ]);
  if (!form) notFound();
  const canWrite = can(membership.role, 'templates.write') && !form.archived;
  const canSeeAnswers = can(membership.role, 'contacts.read_pii');
  const numbers = accounts
    .filter((a) => a.channel === 'whatsapp' && a.status !== 'disconnected')
    .map((a) => ({
      id: a.id,
      label: `${a.displayName}${a.phone ? ` (${a.phone})` : ''}${a.sandbox ? ' · test' : ''}`,
    }));

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="forms" />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-sm">
              <Link href={`/w/${slug}/templates/forms`} className="text-primary underline">
                ← All forms
              </Link>
            </p>
            <h1 className="mt-1 text-h2 font-semibold">{form.name}</h1>
            <p className="mt-1 text-sm text-fg-muted" data-testid="form-state">
              {form.archived
                ? 'Archived'
                : form.status === 'published'
                  ? `Live on WhatsApp${form.number ? ` (${form.number})` : ''}${form.edited ? ' · you have unpublished changes' : ''}`
                  : form.status === 'draft'
                    ? 'Draft: not on WhatsApp yet'
                    : form.status === 'blocked'
                      ? 'Blocked by WhatsApp'
                      : form.status === 'throttled'
                        ? 'Slowed down by WhatsApp'
                        : 'Retired'}
              {form.publishedAt ? ` · published ${dateFmt.format(form.publishedAt)}` : ''}
              {` · ${form.sends.toLocaleString('en-IN')} sent from the inbox`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canSeeAnswers ? (
              <Link
                href={`/w/${slug}/templates/forms/${form.id}/responses`}
                data-testid="responses-link"
                className="inline-flex min-h-11 items-center rounded-md border border-border px-4 font-medium hover:bg-surface-2"
              >
                Responses ({form.responses.toLocaleString('en-IN')})
              </Link>
            ) : null}
            {canWrite ? (
              <ActionButton
                action={archiveFormAction.bind(null, slug, form.id)}
                label="Archive"
                tone="danger"
                confirmText="Archive this form? It stops opening from new messages; answers are kept."
              />
            ) : null}
          </div>
        </div>

        {form.lastError ? (
          <div
            role="alert"
            className="rounded-md bg-danger-bg p-3 text-sm text-danger"
            data-testid="form-error"
          >
            {form.lastError}
            {form.validationErrors.length ? (
              <ul className="mt-1 list-disc pl-5">
                {form.validationErrors.slice(0, 8).map((e, i) => (
                  <li key={i}>
                    {e.message}
                    {e.path ? <span className="font-mono text-xs"> ({e.path})</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <FormBuilder
          initial={{
            name: form.name,
            category: form.category,
            definition: form.definition,
            messageBody: form.messageBody,
            messageCta: form.messageCta,
            addTag: form.addTag ?? '',
            thankYou: form.thankYou ?? '',
          }}
          editable={canWrite}
          businessName={membership.name}
          numbers={numbers}
          currentNumber={form.channelAccountId}
          published={form.status === 'published'}
          liveReady={flowEndpointSetup() !== null}
          save={saveFormAction.bind(null, slug, form.id)}
          publish={publishFormAction.bind(null, slug, form.id)}
        />

        <section className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
          <h2 className="font-semibold text-fg">Sending it</h2>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            <li>
              In the inbox, open a chat and use the form button next to the message box (inside the
              24-hour window).
            </li>
            <li>
              For campaigns and journeys, add an “Open a form” button to a WhatsApp template:{' '}
              <Link href={`/w/${slug}/templates`} className="text-primary underline">
                Templates
              </Link>
              .
            </li>
            <li>
              Changing a live form publishes a new version on WhatsApp. Messages already sent keep
              opening the old one, and their answers still arrive here.
            </li>
          </ul>
        </section>
      </main>
    </>
  );
}
