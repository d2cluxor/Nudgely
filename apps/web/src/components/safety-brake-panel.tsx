import { BRAKE_REASON_LABELS } from '@nudgely/core';
import { campaignBrake } from '@nudgely/db';
import type { WorkspaceRole } from '@nudgely/core';
import { resumeBrakedCampaignAction } from '@/app/health-alert-actions';
import { BrakeResumeForm } from '@/components/health-alert-forms';
import { appPool } from '@/lib/db';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

/** F3: why the safety brake paused this campaign, and resume (owners and admins) after confirming. */
export async function SafetyBrakePanel({
  slug,
  actor,
  campaignId,
  remaining,
}: {
  slug: string;
  actor: { workspaceId: string; userId: string; role: WorkspaceRole };
  campaignId: string;
  remaining: number;
}) {
  const b = await campaignBrake(appPool(), actor, campaignId);
  if (!b) return null;
  if (!b.active)
    return b.resumedAt ? (
      <p className="text-sm text-fg-muted" data-testid="brake-history">
        The safety brake paused this campaign on {timeFmt.format(new Date(b.trippedAt))} (
        {BRAKE_REASON_LABELS[b.reason] ?? b.reason}); {b.resumedBy ?? 'an owner or admin'} resumed
        it on {timeFmt.format(new Date(b.resumedAt))}.
      </p>
    ) : null;
  return (
    <section
      aria-labelledby="brake-title"
      className="space-y-3 rounded-lg border border-danger bg-surface p-5"
      data-testid="brake-panel"
    >
      <h2 id="brake-title" className="font-semibold text-danger">
        Paused by the safety brake: {BRAKE_REASON_LABELS[b.reason] ?? b.reason}
      </h2>
      <p className="text-sm">{b.text}</p>
      <p className="text-sm text-fg-muted">
        Paused {timeFmt.format(new Date(b.trippedAt))}. It will not restart by itself. Check the
        failure reasons below and your list before you resume, or cancel it.
      </p>
      {b.canResume ? (
        <BrakeResumeForm
          action={resumeBrakedCampaignAction.bind(null, slug, campaignId)}
          recipientsLeft={remaining}
        />
      ) : (
        <p className="text-sm text-fg-muted">An owner or admin can resume or cancel it.</p>
      )}
    </section>
  );
}
