'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

/** Shown until the user verifies their email; sending and connecting stay locked until then. */
export function VerifyBanner({
  email,
  action,
}: {
  email: string;
  action: (prev: FormState) => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <div
      data-testid="verify-banner"
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-border bg-info-bg px-4 py-1.5 text-center text-sm text-info lg:px-6"
    >
      <span>
        Verify <strong>{email}</strong> to connect WhatsApp and send messages. Open the link we
        emailed you.
      </span>
      <form action={formAction}>
        <button
          type="submit"
          disabled={pending}
          className="font-medium underline underline-offset-2 disabled:opacity-60"
        >
          {pending ? 'Sending…' : state.ok ? 'Sent: check your inbox' : 'Send a new link'}
        </button>
      </form>
      {state.error ? <span role="alert">{state.error}</span> : null}
    </div>
  );
}
