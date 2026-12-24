import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { can } from '@nudgely/core';
import { emailEditorContext, getEmailTemplate } from '@nudgely/db';
import {
  archiveEmailTemplateAction,
  saveEmailTemplateAction,
  sendTestEmailAction,
} from '@/app/email-actions';
import { EmailEditor, TestEmailForm } from '@/components/email-forms';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Email' };

const BLANK = {
  name: '',
  purpose: 'marketing' as const,
  subject: '',
  preheader: '',
  blocks: [
    { type: 'heading' as const, text: 'Something new at {{shop_name}}' },
    { type: 'text' as const, text: 'Hi {{first_name}},\n\nTell your customers what is new.' },
    { type: 'button' as const, text: 'Shop now', url: '{{shop_url}}' },
  ],
};

export default async function EmailTemplatePage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const isNew = id === 'new';
  const [t, ctx] = await Promise.all([
    isNew ? null : getEmailTemplate(appPool(), actor, id),
    emailEditorContext(appPool(), actor),
  ]);
  if (!isNew && !t) notFound();
  const canWrite = can(membership.role, 'templates.write');

  return (
    <>
      <TopBar title={t?.name ?? 'New email'} />
      <main className="max-w-7xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/templates/email`}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> All emails
          </Link>
          <span className="flex-1" />
          {t && canWrite ? (
            <ActionButton
              action={archiveEmailTemplateAction.bind(null, slug, t.id)}
              label="Delete"
              tone="danger"
              confirmText="Delete this email? Campaigns and journeys that use it will need another."
            />
          ) : null}
        </div>
        <EmailEditor
          action={saveEmailTemplateAction.bind(null, slug, t?.id ?? null)}
          initial={
            t
              ? {
                  name: t.name,
                  purpose: t.purpose,
                  subject: t.subject,
                  preheader: t.preheader,
                  blocks: t.blocks,
                }
              : BLANK
          }
          brand={ctx.brand}
          footerAddress={ctx.footerAddress}
          canWrite={canWrite}
        />
        {t && canWrite ? (
          <section aria-label="Test" className="rounded-lg border border-border bg-surface p-4">
            {ctx.hasSender ? (
              <TestEmailForm
                action={sendTestEmailAction.bind(null, slug, t.id)}
                defaultTo={user.email}
              />
            ) : (
              <p className="text-sm text-fg-muted">
                <Link href={`/w/${slug}/settings/channels`} className="text-primary underline">
                  Add a sending domain
                </Link>{' '}
                to send yourself a test.
              </p>
            )}
          </section>
        ) : null}
      </main>
    </>
  );
}
