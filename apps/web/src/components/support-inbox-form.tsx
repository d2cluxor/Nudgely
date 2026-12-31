'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

/**
 * Settings › Team › Access review (migration 109), owner only: "Let support read the inbox" and,
 * under it, "Show customers' phone numbers and emails". Both off by default.
 */
export function SupportInboxForm({
  action,
  allowInbox,
  showContacts,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  allowInbox: boolean;
  showContacts: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [inbox, setInbox] = useState(allowInbox);
  return (
    <form action={formAction} className="space-y-2 text-sm" data-testid="support-inbox-form">
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          name="allowInbox"
          defaultChecked={allowInbox}
          onChange={(e) => setInbox(e.currentTarget.checked)}
          className="mt-1 size-4"
        />
        <span>
          <span className="font-medium">Let support read the inbox</span>
          <span className="block text-fg-muted">
            They can open chats to understand a problem, but never reply, add notes or assign chats.
            Every chat they open is listed below.
          </span>
        </span>
      </label>
      <label className={`ml-6 flex items-start gap-2 ${inbox ? '' : 'opacity-60'}`}>
        <input
          type="checkbox"
          name="showContacts"
          defaultChecked={showContacts}
          disabled={!inbox}
          className="mt-1 size-4"
        />
        <span>
          <span className="font-medium">Show customers’ phone numbers and emails</span>
          <span className="block text-fg-muted">
            Off: support sees only the last 4 digits (•••• 3210) and a hidden email.
          </span>
        </span>
      </label>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="min-h-9 rounded-md border border-border-input px-3 font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save inbox access'}
        </button>
        {state.error ? (
          <span role="alert" className="text-danger">
            {state.error}
          </span>
        ) : state.ok ? (
          <span role="status" className="text-success">
            Saved
          </span>
        ) : null}
      </div>
    </form>
  );
}
