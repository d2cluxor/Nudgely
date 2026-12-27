import clsx from 'clsx';
import type { ReleaseNote } from '@nudgely/db';
import type { ReleaseNoteDefaults } from '@/components/release-note-forms';

const STATUS_CLS: Record<ReleaseNote['status'], string> = {
  draft: 'bg-surface-2 text-fg-muted',
  scheduled: 'bg-info-bg text-info',
  published: 'bg-success-bg text-success',
  unpublished: 'bg-warning-bg text-warning',
};
const STATUS_LABEL: Record<ReleaseNote['status'], string> = {
  draft: 'Draft',
  scheduled: 'Scheduled',
  published: 'Published',
  unpublished: 'Taken down',
};

export function NoteStatus({ status }: { status: ReleaseNote['status'] }) {
  return (
    <span
      className={clsx(
        'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
        STATUS_CLS[status],
      )}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

export const PLAN_NAMES: Record<string, string> = {
  trial: 'Free trial',
  starter: 'Starter',
  growth: 'Growth',
  scale: 'Scale',
  enterprise: 'Enterprise',
};

export function audienceLabel(
  n: Pick<ReleaseNote, 'audience' | 'audiencePlans' | 'isPublic'>,
): string {
  if (n.audience === 'plans') return n.audiencePlans.map((p) => PLAN_NAMES[p] ?? p).join(', ');
  return n.isPublic ? 'All brands + public changelog' : 'All brands';
}

/** Today in India time, yyyy-mm-dd. */
export function istToday(): string {
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
}

export const emptyNote = (): ReleaseNoteDefaults => ({
  title: '',
  noteDate: istToday(),
  category: 'new',
  summary: '',
  body: '',
  docsUrl: '',
  audience: 'all',
  audiencePlans: [],
  isPublic: false,
});

export const noteDefaults = (n: ReleaseNote): ReleaseNoteDefaults => ({
  title: n.title,
  noteDate: n.noteDate,
  category: n.category,
  summary: n.summary,
  body: n.body,
  docsUrl: n.docsUrl ?? '',
  audience: n.audience,
  audiencePlans: n.audiencePlans,
  isPublic: n.isPublic,
});
