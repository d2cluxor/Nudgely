import type { Metadata } from 'next';
import Link from 'next/link';
import { Mail } from 'lucide-react';
import { can, STARTER_EMAILS } from '@nudgely/core';
import { emailEditorContext, listEmailTemplates } from '@nudgely/db';
import { createStarterEmailAction } from '@/app/email-actions';
import { ActionButton } from '@/components/forms';
import { TemplateTabs } from '@/components/template-tabs';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Email templates' };

const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });

export default async function EmailTemplatesPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [templates, ctx] = await Promise.all([
    listEmailTemplates(appPool(), actor),
    emailEditorContext(appPool(), actor),
  ]);
  const canWrite = can(membership.role, 'templates.write');
  const have = new Set(templates.map((t) => t.starterKey).filter(Boolean));

  return (
    <>
      <TopBar title="Templates" />
      <main className="max-w-6xl space-y-8 p-4 lg:p-6">
        <TemplateTabs slug={slug} current="email" />
        <div className="flex flex-wrap items-start gap-4">
          <p className="max-w-3xl flex-1 text-sm text-fg-muted">
            Design emails from simple blocks. Use them in email campaigns and journeys. Every
            marketing email gets your address and a one-click unsubscribe link, as Gmail and Yahoo
            require.
          </p>
          {canWrite ? (
            <Link
              href={`/w/${slug}/templates/email/new`}
              data-testid="new-email"
              className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
            >
              New email
            </Link>
          ) : null}
        </div>
        {!ctx.hasSender ? (
          <p className="rounded-md bg-info-bg p-3 text-sm text-info">
            You can design emails now. To send them,{' '}
            <Link href={`/w/${slug}/settings/channels`} className="font-medium underline">
              add a sending domain
            </Link>
            .
          </p>
        ) : null}

        {templates.length ? (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Your emails">
            {templates.map((t) => (
              <li key={t.id}>
                <Link
                  href={`/w/${slug}/templates/email/${t.id}`}
                  className="block h-full rounded-lg border border-border bg-surface p-4 hover:border-primary"
                >
                  <p className="flex items-center gap-2 font-semibold">
                    <Mail aria-hidden className="size-4 text-primary" /> {t.name}
                  </p>
                  <p className="mt-1 truncate text-sm">{t.subject}</p>
                  <p className="mt-2 text-xs text-fg-muted">
                    {t.purpose === 'marketing' ? 'Marketing' : 'Order update'} ·{' '}
                    {t.sentCount.toLocaleString('en-IN')} sent · updated{' '}
                    {dateFmt.format(t.updatedAt)}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}

        <section aria-labelledby="starters-title">
          <h2 id="starters-title" className="text-h3 font-semibold">
            Start from a ready-made email
          </h2>
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {STARTER_EMAILS.map((s) => (
              <li
                key={s.key}
                className="flex flex-col rounded-lg border border-border bg-surface p-4"
              >
                <p className="font-semibold">{s.name}</p>
                <p className="mt-1 flex-1 text-sm text-fg-muted">{s.pitch}</p>
                <p className="mt-2 text-xs text-fg-muted">
                  {s.purpose === 'marketing' ? 'Marketing' : 'Order update'}
                </p>
                {canWrite ? (
                  <div className="mt-2">
                    <ActionButton
                      action={createStarterEmailAction.bind(null, slug, s.key)}
                      label={have.has(s.key) ? 'Open' : 'Use this'}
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
