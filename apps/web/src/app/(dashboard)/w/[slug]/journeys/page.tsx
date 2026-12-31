import type { Metadata } from 'next';
import Link from 'next/link';
import { Sparkles } from 'lucide-react';
import {
  EDITOR_TRIGGERS,
  TRIGGER_LABELS,
  can,
  REORDER_SLOT_SKIP_LABEL,
  reorderSlotNote,
  reorderSlotShortNote,
} from '@nudgely/core';
import { listJourneys, listPlaybooks } from '@nudgely/db';
import { createBlankJourneyAction } from '@/app/journey-editor-actions';
import { BlankJourneyForm } from '@/components/journey-forms';
import { JourneyStatusBadge } from '@/components/journey-status';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Journeys' };

const n = (v: number) => v.toLocaleString('en-IN');

export default async function JourneysPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'journeys.read'))
    return (
      <>
        <TopBar title="Journeys" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see journeys.</p>
        </main>
      </>
    );
  const canInstall = can(membership.role, 'playbooks.install');
  const [journeys, playbooks] = await Promise.all([
    listJourneys(appPool(), actor),
    listPlaybooks(appPool(), actor),
  ]);
  // The custom-event playbook can be set up once per event name, so it stays on offer.
  const available = playbooks.filter((p) => !p.journeyId || p.key === 'api_event');

  return (
    <>
      <TopBar title="Journeys" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Automated WhatsApp flows started by what happens in your store. Every message is checked
          for consent, opt-outs and quiet hours when it is sent.
          {journeys.some((j) => j.playbookKey === 'cod_confirmation') &&
          can(membership.role, 'cod.read') ? (
            <>
              {' '}
              <Link href={`/w/${slug}/cod`} className="text-primary hover:underline">
                COD orders that need a person
              </Link>
            </>
          ) : null}
        </p>

        {journeys.length ? (
          <section aria-labelledby="yours-title">
            <h2 id="yours-title" className="mb-2 font-semibold">
              Your journeys
            </h2>
            <table className="w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Journey
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">
                    In progress
                  </th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">
                    Started
                  </th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">
                    Messages sent
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Goal reached
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {journeys.map((j) => (
                  <tr key={j.id}>
                    <td className="py-2 pr-4">
                      <Link
                        href={`/w/${slug}/journeys/${j.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {j.name}
                      </Link>
                      <p className="text-xs text-fg-muted">When: {j.trigger}</p>
                      {reorderSlotShortNote(j.playbookKey, j.triggerType) ? (
                        <p className="text-xs text-fg-muted" data-testid="reorder-slot-note">
                          {reorderSlotShortNote(j.playbookKey, j.triggerType)}
                        </p>
                      ) : null}
                      {j.updateAvailable ? (
                        <p className="mt-1 text-xs font-medium text-info">
                          Playbook update available
                        </p>
                      ) : null}
                    </td>
                    <td className="py-2 pr-4">
                      <JourneyStatusBadge status={j.status} />
                    </td>
                    <td className="py-2 pr-4 text-right tabular-nums">{n(j.inProgress)}</td>
                    <td className="py-2 pr-4 text-right tabular-nums">
                      {n(j.entered)}
                      {j.skippedReorderSlot ? (
                        <span
                          className="block text-xs text-fg-muted"
                          data-testid="journey-skipped-slot"
                        >
                          {REORDER_SLOT_SKIP_LABEL}: {n(j.skippedReorderSlot)}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-4 text-right tabular-nums">{n(j.sent)}</td>
                    <td className="py-2 text-right tabular-nums">{n(j.goalMet)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}

        {can(membership.role, 'journeys.write') ? (
          <section
            aria-labelledby="blank-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 id="blank-title" className="font-semibold">
                  Build your own
                </h2>
                <p className="mt-1 text-sm text-fg-muted">
                  Start from an empty canvas: pick what starts the journey, then add messages, waits
                  and checks.
                </p>
              </div>
              {can(membership.role, 'campaigns.write') ? (
                <Link
                  href={`/w/${slug}/campaigns/ai?kind=journey`}
                  data-testid="journeys-ai-link"
                  className="inline-flex min-h-11 items-center gap-2 rounded-md border border-primary/40 bg-primary/5 px-4 text-sm font-semibold text-primary hover:bg-primary/10"
                >
                  <Sparkles aria-hidden className="size-4" />
                  Draft a journey with AI
                </Link>
              ) : null}
            </div>
            <BlankJourneyForm
              action={createBlankJourneyAction.bind(null, slug)}
              triggers={EDITOR_TRIGGERS.map((value) => ({
                value,
                label: TRIGGER_LABELS[value] ?? value,
              }))}
            />
          </section>
        ) : null}

        {available.length ? (
          <section aria-labelledby="playbooks-title">
            <h2 id="playbooks-title" className="mb-2 font-semibold">
              {journeys.length ? 'Add another journey' : 'Start with a ready-made journey'}
            </h2>
            <ul className="grid gap-4 md:grid-cols-2">
              {available.map((p) => (
                <li key={p.key} className="rounded-lg border border-border bg-surface p-5">
                  <h3 className="font-semibold">{p.name}</h3>
                  <p className="mt-1 text-sm text-fg-muted">{p.description}</p>
                  <p className="mt-2 text-xs text-fg-muted">Starts when: {p.trigger}</p>
                  {reorderSlotNote(p.key) ? (
                    <p
                      className="mt-2 rounded-md bg-info/10 p-2 text-xs text-fg-muted"
                      data-testid="reorder-slot-note"
                    >
                      {reorderSlotNote(p.key)}
                    </p>
                  ) : null}
                  {canInstall ? (
                    <Link
                      href={`/w/${slug}/journeys/new?playbook=${p.key}`}
                      className="mt-3 inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover"
                      aria-label={`Set up ${p.name}`}
                    >
                      Set up
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </main>
    </>
  );
}
