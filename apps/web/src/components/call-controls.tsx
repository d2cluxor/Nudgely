'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { Phone, PhoneForwarded, Settings2 } from 'lucide-react';
import type { CallActionResult } from '@/app/call-actions';
import {
  CALL_BUSY_EVENT,
  START_CALL_EVENT,
  type CallBusyDetail,
  type StartCallDetail,
} from '@/lib/webrtc';

export type CallAccessView = {
  enabled: boolean;
  status: 'no_permission' | 'temporary' | 'permanent';
  expiresAt: Date | null;
  canRequest: boolean;
  canCall: boolean;
  reason: string | null;
};

const pill =
  'inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25 disabled:opacity-60';

const until = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  })
    .format(d)
    .replace(/\b(AM|PM)\b/, (m) => m.toLowerCase());

function permissionChipText(a: Pick<CallAccessView, 'status' | 'expiresAt'>): string {
  if (a.status === 'permanent') return 'Always allowed';
  if (a.status === 'temporary')
    return a.expiresAt ? `Allowed for 7 days until ${until(a.expiresAt)}` : 'Allowed for 7 days';
  return 'Not allowed yet';
}

/** "Call" area in the inbox chat header, driven by contactCallAccess. */
export function CallControls({
  slug,
  contactId,
  name,
  access,
  canSetup,
  request,
}: {
  slug: string;
  contactId: string;
  name: string;
  access: CallAccessView;
  /** Owners/admins: show a small link to switch calling on. */
  canSetup: boolean;
  request: () => Promise<CallActionResult>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    const on = (e: Event) => setBusy((e as CustomEvent<CallBusyDetail>).detail?.busy ?? false);
    window.addEventListener(CALL_BUSY_EVENT, on);
    return () => window.removeEventListener(CALL_BUSY_EVENT, on);
  }, []);

  useEffect(() => {
    if (!note || note.error) return;
    const t = setTimeout(() => setNote(null), 8000);
    return () => clearTimeout(t);
  }, [note]);

  if (!access.enabled)
    return canSetup ? (
      <Link
        href={`/w/${slug}/settings/channels#calling`}
        className={pill}
        title="Let customers call you on WhatsApp, and call them back"
      >
        <Settings2 aria-hidden className="size-4" />
        <span className="hidden sm:inline">Set up calls</span>
        <span className="sr-only sm:hidden">Set up WhatsApp calls</span>
      </Link>
    ) : null;

  const chip = (
    <span
      className={`rounded-full px-2.5 py-1 text-xs whitespace-nowrap ${access.status === 'no_permission' ? 'bg-white/10 text-white/80' : 'bg-white text-[#008069]'}`}
      data-testid="call-permission-chip"
      title={
        access.status === 'temporary'
          ? 'The customer allowed calls for 7 days.'
          : access.status === 'permanent'
            ? 'The customer allowed you to call any time.'
            : 'You can call only after the customer allows it.'
      }
    >
      {permissionChipText(access)}
    </span>
  );

  const call = () => {
    const detail: StartCallDetail = { contactId, name };
    window.dispatchEvent(new CustomEvent<StartCallDetail>(START_CALL_EVENT, { detail }));
  };

  const ask = () =>
    start(async () => {
      const r = await request();
      setNote(
        r.ok
          ? {
              text: 'Request sent. The customer gets a WhatsApp message to allow calls. Permission lasts 7 days unless they allow always.',
              error: false,
            }
          : { text: r.error, error: true },
      );
      if (r.ok) router.refresh();
    });

  return (
    <span className="relative flex items-center gap-2">
      {chip}
      {access.canCall ? (
        <button
          type="button"
          onClick={call}
          disabled={busy}
          className={pill}
          data-testid="inbox-call-button"
          title={busy ? 'You are already on a call' : `Call ${name} on WhatsApp`}
        >
          <Phone aria-hidden className="size-4" />
          <span className="hidden sm:inline">Call</span>
          <span className="sr-only sm:hidden">Call on WhatsApp</span>
        </button>
      ) : access.canRequest ? (
        <button
          type="button"
          onClick={ask}
          disabled={pending}
          className={pill}
          data-testid="inbox-ask-call"
          title="The customer gets a WhatsApp message to allow calls. Permission lasts 7 days unless they allow always."
        >
          <PhoneForwarded aria-hidden className="size-4" />
          <span className="hidden sm:inline">{pending ? 'Sending…' : 'Ask to call'}</span>
          <span className="sr-only sm:hidden">Ask the customer to allow calls</span>
        </button>
      ) : access.reason ? (
        <span className="max-w-[16rem] truncate text-xs text-white/80" title={access.reason}>
          {access.reason}
        </span>
      ) : null}
      {note ? (
        <span
          role={note.error ? 'alert' : 'status'}
          className={`absolute top-full right-0 z-30 mt-2 w-72 rounded-lg border p-3 text-xs shadow-lg ${note.error ? 'border-danger bg-danger-bg text-danger' : 'border-border bg-bg text-fg'}`}
        >
          {note.text}
          <button
            type="button"
            onClick={() => setNote(null)}
            className="ml-2 font-medium underline underline-offset-2"
          >
            OK
          </button>
        </span>
      ) : null}
    </span>
  );
}
