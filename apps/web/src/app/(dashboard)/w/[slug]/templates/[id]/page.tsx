import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { MARKETING_TTL_OPTIONS, can } from '@nudgely/core';
import { TEMPLATE_LANGUAGES } from '@nudgely/core/templates';
import { getTemplate, listChannelAccounts, publishedForms, templatePrecheck } from '@nudgely/db';
import {
  addLanguageAction,
  deleteTemplateAction,
  saveTemplateAction,
  uploadTemplateMediaAction,
  setTemplateTtlAction,
  submitTemplateAction,
} from '@/app/template-actions';
import { ActionButton } from '@/components/forms';
import { TemplatePrecheckPanel } from '@/components/campaign-score';
import { runTemplatePrecheckAction } from '@/app/copilot-actions';
import { AddLanguageForm, TemplateTtlSelect } from '@/components/template-forms';
import { TemplateBuilder } from '@/components/template-builder';
import { TemplateStatusBadge } from '@/components/template-status';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { LinkOpensPanel } from '@/components/campaign-cost-links';
import { linkBase } from '@/lib/links';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Edit template' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

export default async function TemplatePage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const t = await getTemplate(appPool(), actor, id);
  if (!t) notFound();
  const canWrite = can(membership.role, 'templates.write');
  const canSubmit = canWrite && t.currentIsDraft && can(membership.role, 'channels.read');
  const account = canSubmit
    ? (await listChannelAccounts(appPool(), actor)).find(
        (a) => a.channel === 'whatsapp' && a.status === 'active',
      )
    : undefined;
  const forms = canWrite ? await publishedForms(appPool(), actor) : [];
  // Rule checks and the AI check of the saved version (A4).
  const precheck = await templatePrecheck(appPool(), actor, id).catch(() => null);
  const otherLanguages = TEMPLATE_LANGUAGES.filter((l) => l.code !== t.draft.language);

  return (
    <>
      <TopBar title={t.draft.name || 'Template'} />
      <main className="max-w-7xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/templates`}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> Templates
          </Link>
          <span className="flex-1" />
          <TemplateStatusBadge status={t.status} />
          <span className="text-sm text-fg-muted">Version {t.version}</span>
        </div>

        {t.status === 'rejected' && t.rejectionReason ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            Meta rejected this template: {t.rejectionReason}. Edit it and submit again.
          </p>
        ) : null}

        {canSubmit ? (
          <section
            aria-labelledby="submit-title"
            className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-4"
          >
            <div className="flex-1">
              <h2 id="submit-title" className="font-semibold">
                Submit to WhatsApp
              </h2>
              <p className="text-sm text-fg-muted">
                {account
                  ? `Save your changes first. Meta reviews templates, usually within minutes. Sends from ${account.displayName}${account.sandbox ? ' (test number: approved instantly)' : ''}.`
                  : 'Connect a WhatsApp number before submitting.'}
              </p>
            </div>
            {account ? (
              <ActionButton
                action={submitTemplateAction.bind(null, slug, t.id)}
                label="Submit for approval"
                confirmText="Submit this version? It can't be edited after submission (editing starts a new version)."
              />
            ) : (
              <Link
                href={`/w/${slug}/settings/channels`}
                className="text-sm text-primary hover:underline"
              >
                Settings → Channels
              </Link>
            )}
          </section>
        ) : null}

        {t.draft.category === 'marketing' && canWrite ? (
          <section
            aria-labelledby="ttl-title"
            className="rounded-lg border border-border bg-surface p-4"
          >
            <h2 id="ttl-title" className="font-semibold">
              Delivery window
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              For flash sales and limited offers: if a customer’s phone is off, Meta stops trying
              after this time, so nobody gets an expired offer. Applies through the Marketing
              Messages API, and is sent to Meta with your next submission.
            </p>
            <div className="mt-3">
              <TemplateTtlSelect
                action={setTemplateTtlAction.bind(null, slug, t.id)}
                current={t.messageTtlSeconds}
                options={MARKETING_TTL_OPTIONS}
              />
            </div>
          </section>
        ) : null}

        <TemplateBuilder
          initial={t.draft}
          editable={canWrite}
          locked={t.everSubmitted}
          newVersionNotice={!t.currentIsDraft}
          linkBase={linkBase()}
          businessName={membership.name}
          save={saveTemplateAction.bind(null, slug, t.id)}
          uploadMedia={uploadTemplateMediaAction.bind(null, slug)}
          mediaBase={`/w/${slug}/media`}
          forms={forms.map((f) => ({
            id: f.id,
            name: f.name,
            flowId: f.flowId,
            cta: f.cta,
            live: f.live,
          }))}
          formsHref={`/w/${slug}/templates/forms`}
        />

        {precheck ? (
          <TemplatePrecheckPanel
            rules={precheck.rules}
            ai={precheck.ai}
            checkedAt={precheck.checkedAt}
            runAiCheck={
              canWrite
                ? runTemplatePrecheckAction.bind(
                    null,
                    slug,
                    t.id,
                    false,
                    `/w/${slug}/templates/${t.id}`,
                  )
                : undefined
            }
          />
        ) : null}

        <div className="grid gap-6 md:grid-cols-2">
          <section
            aria-labelledby="versions-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="versions-title" className="font-semibold">
              Versions
            </h2>
            <ol className="mt-2 divide-y divide-border text-sm">
              {t.versions.map((v) => (
                <li key={v.version} className="flex gap-3 py-2">
                  <span className="font-medium">v{v.version}</span>
                  <span className="capitalize">{v.status}</span>
                  <span className="flex-1 text-right text-fg-muted">
                    {timeFmt.format(v.createdAt)}
                    {v.by ? ` · ${v.by}` : ''}
                  </span>
                </li>
              ))}
            </ol>
            <p className="mt-2 text-xs text-fg-subtle">
              Submitted versions never change. Editing one starts a new version.
            </p>
          </section>

          {canWrite ? (
            <section
              aria-labelledby="more-title"
              className="space-y-4 rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="more-title" className="font-semibold">
                More
              </h2>
              {otherLanguages.length ? (
                <AddLanguageForm
                  action={addLanguageAction.bind(null, slug, t.id)}
                  name={t.draft.name}
                  category={t.draft.category}
                  languages={otherLanguages.map((l) => ({ code: l.code, label: l.label }))}
                />
              ) : null}
              {!t.everSubmitted ? (
                <ActionButton
                  action={deleteTemplateAction.bind(null, slug, t.id)}
                  label="Delete this draft"
                  tone="danger"
                  confirmText={`Delete ${t.draft.name}? This cannot be undone.`}
                />
              ) : (
                <p className="text-sm text-fg-muted">
                  Submitted templates are kept for your records and cannot be deleted.
                </p>
              )}
            </section>
          ) : null}
        </div>
        <LinkOpensPanel actor={actor} by={{ templateId: t.id, days: 30 }} />
      </main>
    </>
  );
}
