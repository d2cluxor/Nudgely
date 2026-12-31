import Link from 'next/link';
import { supportAccessState } from '@nudgely/db';
import {
  endSupportSessionAction,
  setSupportAccessAction,
  setSupportInboxAction,
} from '@/app/view-as-actions';
import { ActionButton } from '@/components/forms';
import { nowMs } from '@/components/security-ui';
import { SupportInboxForm } from '@/components/support-inbox-form';
import { appPool } from '@/lib/db';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const END_LABEL: Record<string, string> = {
  ended: 'Ended by Nudgely',
  expired: 'Ran out of time',
  ended_by_brand: 'Ended by your team',
  staff_removed: 'Ended (their access was removed)',
};

/**
 * Settings › Team › Access review: Nudgely support access (migration 103). The owner's switch
 * "Allow Nudgely support to make changes", and every past "view as brand" session with who,
 * why, how long, pages seen and changes made. Owners and admins can end an open session.
 */
export async function SupportAccessSection({
  slug,
  actor,
}: {
  slug: string;
  actor: { workspaceId: string; userId: string; role: 'owner' | 'admin' };
}) {
  const state = await supportAccessState(appPool(), actor);
  const now = nowMs();
  return (
    <section
      className="space-y-4 rounded-lg border border-border bg-surface p-5"
      aria-labelledby="support-access-title"
      data-testid="support-access"
    >
      <h2 id="support-access-title" className="text-h4 font-semibold">
        Nudgely support access
      </h2>
      <p className="text-sm text-fg-muted">
        When you ask for help, Nudgely support can view your workspace for up to an hour, as
        themselves, with a written reason. You get a notification each time and every page they open
        is in your audit log. They can never change billing, payment or API credentials, your team,
        export or delete data, or start sending to your customers (campaigns, journeys, tests,
        replies or calls), even when changes are allowed.
      </p>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          Allow Nudgely support to make changes:{' '}
          <strong>{state.allowChanges ? 'On' : 'Off (view only)'}</strong>
        </span>
        {actor.role === 'owner' ? (
          <ActionButton
            action={setSupportAccessAction.bind(null, slug, !state.allowChanges)}
            label={state.allowChanges ? 'Turn off' : 'Turn on'}
            tone={state.allowChanges ? 'danger' : 'neutral'}
            confirmText={
              state.allowChanges
                ? undefined
                : 'Let Nudgely support make changes (not billing, credentials, team, exports or sending) when they view your workspace?'
            }
          />
        ) : (
          <span className="text-fg-muted">Only the owner can change this.</span>
        )}
      </div>
      <div className="space-y-2 border-t border-border pt-4" data-testid="support-inbox">
        <p className="text-sm">
          Inbox:{' '}
          <strong>
            {state.allowInbox
              ? state.inboxShowContacts
                ? 'Support can read chats, with phone numbers and emails'
                : 'Support can read chats, phone numbers and emails hidden'
              : 'Hidden from support'}
          </strong>
        </p>
        {actor.role === 'owner' ? (
          <SupportInboxForm
            action={setSupportInboxAction.bind(null, slug)}
            allowInbox={state.allowInbox}
            showContacts={state.inboxShowContacts}
          />
        ) : (
          <p className="text-sm text-fg-muted">Only the owner can change this.</p>
        )}
      </div>
      {state.sessions.length === 0 ? (
        <p className="text-sm text-fg-muted">Nudgely support has not viewed your workspace.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="text-fg-muted">
            <tr>
              <th scope="col" className="py-2 font-medium">
                When (IST)
              </th>
              <th scope="col" className="py-2 font-medium">
                Who and why
              </th>
              <th scope="col" className="py-2 font-medium">
                What
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {state.sessions.map((s) => {
              const open = !s.endedAt && Date.parse(s.expiresAt) > now;
              return (
                <tr key={s.id} className="align-top">
                  <td className="whitespace-nowrap py-2 pr-4 tabular-nums text-fg-muted">
                    {timeFmt.format(new Date(s.startedAt))}
                  </td>
                  <td className="py-2 pr-4">
                    Nudgely support ({s.staff}): {s.reason}
                    {s.ticket ? ` · ticket #${s.ticket}` : ''}
                  </td>
                  <td className="py-2">
                    {s.mode === 'write' ? 'Could make changes' : 'View only'} · {s.pageViews}{' '}
                    {s.pageViews === 1 ? 'page' : 'pages'}, {s.writes}{' '}
                    {s.writes === 1 ? 'change' : 'changes'}
                    {s.inboxViews
                      ? `, ${s.inboxViews} inbox ${s.inboxViews === 1 ? 'view' : 'views'}`
                      : ''}{' '}
                    ·{' '}
                    {open ? (
                      <>
                        <strong>Open now</strong>{' '}
                        <ActionButton
                          action={endSupportSessionAction.bind(null, slug, s.id)}
                          label="End now"
                          tone="danger"
                        />
                      </>
                    ) : (
                      END_LABEL[s.endReason ?? 'expired']
                    )}
                    {s.conversations.length ? (
                      <details className="mt-1" data-testid="support-conversations">
                        <summary className="cursor-pointer text-fg-muted">
                          Chats they opened ({s.conversations.length})
                        </summary>
                        <ul className="mt-1 space-y-0.5">
                          {s.conversations.map((c) => (
                            <li key={`${c.contactId}-${c.at}`}>
                              <Link
                                href={`/w/${slug}/inbox?c=${c.contactId}`}
                                className="text-primary underline underline-offset-2"
                              >
                                {c.label}
                              </Link>{' '}
                              <span className="text-fg-muted tabular-nums">
                                {timeFmt.format(new Date(c.at))}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
