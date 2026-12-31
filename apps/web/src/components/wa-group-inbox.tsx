import Link from 'next/link';
import { UsersRound } from 'lucide-react';
import type { WaGroupView } from '@nudgely/db';
import { listTime } from '@/components/wa-chat';

/** WhatsApp group chats at the top of the inbox list, with a group badge (H3). */
export function GroupChatRows({ groups, slug }: { groups: WaGroupView[]; slug: string }) {
  return (
    <>
      {groups.map((g) => (
        <li key={g.id} data-testid="inbox-group-row">
          <Link
            href={`/w/${slug}/groups/${g.id}`}
            className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-wa-selected"
          >
            <span className="grid size-12 shrink-0 place-items-center rounded-full bg-wa-accent/15 text-[#008069] dark:text-wa-accent">
              <UsersRound aria-hidden className="size-6" />
            </span>
            <span className="min-w-0 flex-1 border-b border-border/60 pb-2.5">
              <span className="flex items-baseline gap-2">
                <span className="flex-1 truncate font-medium text-fg">{g.subject}</span>
                <span
                  className={`shrink-0 text-xs ${g.unread ? 'font-semibold text-wa-accent' : 'text-fg-subtle'}`}
                >
                  {g.lastAt ? listTime(g.lastAt) : ''}
                </span>
              </span>
              <span className="mt-0.5 flex items-center gap-1.5 text-sm text-fg-muted">
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-wa-accent/15 px-1.5 text-[0.6875rem] font-medium text-[#008069] dark:text-wa-accent">
                  <UsersRound aria-hidden className="size-3" />
                  Group
                </span>
                <span className="flex-1 truncate">{g.lastText ?? `${g.members} members`}</span>
                {g.unread ? (
                  <span className="grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-wa-accent px-1.5 text-[0.6875rem] font-semibold text-white">
                    {g.unread}
                  </span>
                ) : null}
              </span>
            </span>
          </Link>
        </li>
      ))}
    </>
  );
}
