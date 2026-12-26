'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { ExternalLink, Ticket } from 'lucide-react';
import type { CreateTicketState } from '@/app/helpdesk-actions';

const OPEN_EVENT = 'nudgely:create-ticket';

/** Chat header button: opens the "Create ticket" form in the strip below the header. */
export function CreateTicketButton({ appName }: { appName: string }) {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(OPEN_EVENT))}
      className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
      data-testid="create-ticket"
    >
      <Ticket aria-hidden className="size-4" />
      <span className="hidden sm:inline">Create ticket</span>
      <span className="sr-only sm:hidden">Create a {appName} ticket from this chat</span>
    </button>
  );
}

export interface TicketChip {
  id: string;
  externalId: string;
  subject: string | null;
  status: string | null;
  url: string | null;
  appName: string;
}

/**
 * Strip under the chat header: the contact's linked helpdesk tickets as chips, and the inline
 * "Create ticket" form (opened from the header button). Hidden when there is nothing to show.
 */
export function TicketStrip({
  appName,
  action,
  tickets,
}: {
  appName: string | null;
  action: ((prev: CreateTicketState, form: FormData) => Promise<CreateTicketState>) | null;
  tickets: TicketChip[];
}) {
  const [open, setOpen] = useState(false);
  // A fresh form (and result) each time the header button is pressed.
  const [round, setRound] = useState(0);

  useEffect(() => {
    const onOpen = () => {
      setOpen(true);
      setRound((r) => r + 1);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);

  if (!open && !tickets.length) return null;
  return (
    <div
      className="space-y-2 border-b border-border bg-wa-panel px-4 py-2 text-sm"
      data-testid="chat-tickets"
    >
      {tickets.length ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-fg-muted">
            <Ticket aria-hidden className="mr-1 inline size-3.5" />
            Tickets
          </span>
          {tickets.map((t) => {
            const label = (
              <>
                <span className="font-medium">#{t.externalId}</span>
                {t.subject ? <span className="max-w-[14rem] truncate">{t.subject}</span> : null}
                {t.status ? <span className="text-fg-subtle">· {t.status}</span> : null}
              </>
            );
            const cls =
              'inline-flex items-center gap-1 rounded-full border border-border bg-bg px-2.5 py-0.5 text-xs';
            return t.url ? (
              <a
                key={t.id}
                href={t.url}
                target="_blank"
                rel="noopener noreferrer"
                title={`Open in ${t.appName}`}
                className={`${cls} hover:bg-surface-2`}
                data-testid="ticket-chip"
              >
                {label}
                <ExternalLink aria-hidden className="size-3" />
                <span className="sr-only"> (opens {t.appName} in a new tab)</span>
              </a>
            ) : (
              <span key={t.id} className={cls} data-testid="ticket-chip">
                {label}
              </span>
            );
          })}
        </div>
      ) : null}
      {open && action ? (
        <TicketForm key={round} appName={appName} action={action} onCancel={() => setOpen(false)} />
      ) : null}
    </div>
  );
}

function TicketForm({
  appName,
  action,
  onCancel,
}: {
  appName: string | null;
  action: (prev: CreateTicketState, form: FormData) => Promise<CreateTicketState>;
  onCancel: () => void;
}) {
  const [state, run, pending] = useActionState(action, {});
  const subjectRef = useRef<HTMLInputElement>(null);
  useEffect(() => subjectRef.current?.focus(), []);

  if (state.ticketId)
    return (
      <p role="status" className="rounded-md bg-success-bg p-2 text-success">
        Ticket #{state.ticketId} created.{' '}
        {state.url ? (
          <a
            href={state.url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium underline"
            data-testid="ticket-link"
          >
            Open in {appName ?? 'the helpdesk'}
          </a>
        ) : null}
      </p>
    );
  return (
    <form action={run} className="flex max-w-xl flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1">
        <span className="block text-xs text-fg-muted">
          Subject for the {appName ?? 'helpdesk'} ticket (optional)
        </span>
        <input
          ref={subjectRef}
          name="subject"
          maxLength={150}
          defaultValue={state.values?.subject ?? ''}
          placeholder="WhatsApp: customer name"
          className="mt-0.5 block min-h-9 w-full rounded-md border border-border-input bg-bg px-3 text-sm"
          data-testid="ticket-subject"
        />
      </label>
      <button
        type="submit"
        disabled={pending}
        className="min-h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        data-testid="ticket-submit"
      >
        {pending ? 'Creating…' : 'Create ticket'}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="min-h-9 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2"
      >
        Cancel
      </button>
      <p className="w-full text-xs text-fg-muted">
        The last 30 messages and the customer’s name, email and phone go on the ticket.
      </p>
      {state.error ? (
        <p role="alert" className="w-full text-sm text-danger">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
