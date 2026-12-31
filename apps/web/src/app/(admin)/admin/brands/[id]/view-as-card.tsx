import Link from 'next/link';
import { staffReadsChats, type StaffLevel, type ViewAsSession } from '@nudgely/db';
import { endViewAsAction } from '@/app/staff-actions';
import type { FormState } from '@/app/actions';
import { Card, fmtTime } from '@/components/admin-ui';
import { ViewAsForm } from '@/components/staff-forms';

const END_LABEL: Record<string, string> = {
  ended: 'ended',
  expired: 'ran out of time',
  ended_by_brand: 'ended by the brand',
  staff_removed: 'ended (access removed)',
};

/** Console brand page: start, follow and review "view as brand" sessions (migration 103). */
export function ViewAsCard({
  workspaceId,
  joined,
  level,
  allowChanges,
  allowInbox = false,
  inboxShowContacts = false,
  sessions,
  mine,
  ended,
  start,
}: {
  workspaceId: string;
  joined: boolean;
  level: StaffLevel;
  allowChanges: boolean;
  /** 109: the brand lets support read its inbox (read only). */
  allowInbox?: boolean;
  /** 109: ...with phone numbers and emails shown. */
  inboxShowContacts?: boolean;
  sessions: ViewAsSession[];
  mine: ViewAsSession | null;
  ended: boolean;
  start: (prev: FormState, form: FormData) => Promise<FormState>;
}) {
  const writeLevel = level === 'owner' || level === 'developer';
  const writeNote = !writeLevel
    ? 'Only owner and developer staff can make changes.'
    : allowChanges
      ? null
      : 'The brand has not allowed Nudgely support to make changes (their owner can turn it on in Settings › Team › Access review).';
  const here = mine && mine.workspaceId === workspaceId ? mine : null;
  // 113: owner, developer and support staff may read chats when the brand allows it; sales never.
  const readsChats = staffReadsChats(level);

  return (
    <Card title="View as brand">
      {ended ? (
        <p role="status" className="mb-3 rounded-md border border-border bg-surface-2 p-3 text-sm">
          Your view-as session ended.
        </p>
      ) : null}
      {here ? (
        <div className="flex flex-wrap items-center gap-3 text-sm" data-testid="view-as-active">
          <p>
            You are viewing this brand (
            {here.effectiveMode === 'write' ? 'can make changes' : 'read only'}) until{' '}
            {fmtTime(here.expiresAt)}.
          </p>
          <Link
            href={`/w/${here.slug}`}
            className="font-medium text-primary underline underline-offset-2"
          >
            Open dashboard →
          </Link>
          <form action={endViewAsAction.bind(null, workspaceId)}>
            <button
              type="submit"
              className="min-h-11 rounded-md border border-danger px-4 font-medium text-danger"
            >
              End session
            </button>
          </form>
        </div>
      ) : mine ? (
        <p className="text-sm text-fg-muted">
          You are viewing {mine.name} until {fmtTime(mine.expiresAt)}. One brand at a time:{' '}
          <Link
            href={`/admin/brands/${mine.workspaceId}`}
            className="text-primary underline underline-offset-2"
          >
            end that session
          </Link>{' '}
          first.
        </p>
      ) : joined ? (
        <p className="text-sm text-fg-muted">
          You have joined this brand from the console, so open its dashboard directly.
        </p>
      ) : (
        <ViewAsForm action={start} canWrite={writeLevel && allowChanges} writeNote={writeNote} />
      )}
      <p className="mt-3 text-sm text-fg-muted" data-testid="view-as-inbox-note">
        Inbox:{' '}
        {allowInbox
          ? `the brand lets support read chats (read only${inboxShowContacts ? ', with phone numbers and emails' : ', numbers and emails hidden'}). Every chat you open is shown to the brand.`
          : 'hidden. The brand’s owner can let support read it in Settings › Team › Access review.'}{' '}
        Starting sends (journeys, campaigns, tests, replies, calls) is never possible from here, and
        neither is publishing changes to a journey that is on: they are saved as a draft for the
        brand’s team to publish.
      </p>
      <p className="mt-1 text-sm text-fg-muted" data-testid="view-as-chats-note">
        {readsChats
          ? allowInbox
            ? 'You can read this brand’s chats.'
            : 'You could read chats if the brand allows it.'
          : 'You can’t read brand chats: sales staff can’t open them.'}
      </p>
      <h3 className="mt-5 text-sm font-semibold">Recent sessions</h3>
      {sessions.length ? (
        <ul className="mt-2 space-y-1.5 text-sm">
          {sessions.map((s) => (
            <li key={s.id}>
              <span className="text-fg-muted">{fmtTime(s.startedAt)}</span> · {s.staff} ·{' '}
              {s.mode === 'write' ? 'make changes' : 'read only'}
              {s.ticket ? ` · ticket #${s.ticket}` : ''} · {s.pageViews} pages, {s.writes} changes
              {s.inboxViews ? `, ${s.inboxViews} inbox views` : ''} ·{' '}
              {s.endedAt ? END_LABEL[s.endReason ?? 'ended'] : 'open'}
              <span className="text-fg-muted"> — {s.reason}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-fg-muted">None yet.</p>
      )}
    </Card>
  );
}
