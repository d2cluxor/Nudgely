import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { JourneyError, listChannelAccounts, playbookSetup } from '@nudgely/db';
import { installPlaybookAction, prepareTemplatesAction } from '@/app/journey-actions';
import { PlaybookSetupForm, PrepareTemplatesForm } from '@/components/journey-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Set up journey' };

export default async function NewJourneyPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ playbook?: string }>;
}) {
  const { slug } = await params;
  const { playbook } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'playbooks.install')) notFound();
  let setup;
  try {
    setup = await playbookSetup(appPool(), actor, String(playbook ?? ''));
  } catch (err) {
    if (err instanceof JourneyError) notFound();
    throw err;
  }
  const accounts = await listChannelAccounts(appPool(), actor);
  const hasNumber = accounts.some((a) => a.channel === 'whatsapp' && a.status === 'active');
  const templateSlots = setup.slots.filter((s) => s.kind === 'template');
  const missing = templateSlots.filter((s) => !s.suggestedTemplateId).length;

  return (
    <>
      <TopBar title={`Set up: ${setup.name}`} />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <p className="text-sm">
          <Link href={`/w/${slug}/journeys`} className="text-primary hover:underline">
            ← Journeys
          </Link>
        </p>
        <section className="rounded-lg border border-border bg-surface p-5">
          <p className="text-sm">{setup.description}</p>
          <p className="mt-1 text-sm text-fg-muted">Starts when: {setup.trigger}</p>
          {setup.notes.length ? (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-fg-muted">
              {setup.notes.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          ) : null}
        </section>

        <section
          aria-labelledby="tpl-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="tpl-title" className="font-semibold">
            1. Templates
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Each message is one of your WhatsApp templates and must be approved before the journey
            can be turned on.{' '}
            {missing
              ? `${missing} of ${templateSlots.length} templates do not exist yet. We can create them from starter text that you can edit later.`
              : 'Templates with matching names were found and are chosen below.'}
          </p>
          {hasNumber ? (
            <div className="mt-3">
              <PrepareTemplatesForm action={prepareTemplatesAction.bind(null, slug, setup.key)} />
            </div>
          ) : (
            <p className="mt-3 text-sm">
              <Link href={`/w/${slug}/settings/channels`} className="text-primary hover:underline">
                Connect a WhatsApp number
              </Link>{' '}
              first.
            </p>
          )}
        </section>

        <section
          aria-labelledby="map-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="map-title" className="mb-3 font-semibold">
            2. Choose the messages
          </h2>
          <PlaybookSetupForm
            key={setup.templates.map((t) => `${t.id}:${t.status}`).join(',')}
            action={installPlaybookAction.bind(null, slug, setup.key)}
            defaultName={setup.name}
            asksEventName={setup.asksEventName}
            slots={setup.slots}
            templates={setup.templates}
            asksAboutImports={setup.asksAboutImports}
            welcome={setup.welcome}
            prepaid={setup.prepaid}
            prepaidTiming={setup.prepaidTiming}
          />
          <p className="mt-3 text-xs text-fg-muted">
            Saving does not turn the journey on. You can review the steps first.
          </p>
        </section>
      </main>
    </>
  );
}
