import Link from 'next/link';
import { Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing } from 'lucide-react';
import { formatCallDuration, type CallStatus } from '@nudgely/core';
import { chatTime, listTime } from './wa-chat';

/** The fields of a db CallRow these views need. */
export type CallHistoryRow = {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatus;
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  agentName: string | null;
  ringingAt: Date;
  durationSeconds: number | null;
  costInr: number | null;
  /** H2: 'ai' when the voice agent handled the call, with its one-line summary. */
  handledBy?: 'team' | 'ai';
  aiSummary?: string | null;
};

const ANSWERED: CallStatus[] = ['answered', 'completed'];

/** "Missed call", "Incoming call", "Outgoing call", "Declined call"… */
export function callKind(c: Pick<CallHistoryRow, 'direction' | 'status'>): string {
  if (c.direction === 'inbound') {
    if (c.status === 'missed') return 'Missed call';
    if (c.status === 'rejected') return 'Declined call';
    if (c.status === 'ringing') return 'Ringing now';
    if (c.status === 'failed') return 'Incoming call failed';
    return 'Incoming call';
  }
  if (c.status === 'missed') return 'Outgoing call, not answered';
  if (c.status === 'rejected') return 'Outgoing call, declined';
  if (c.status === 'cancelled') return 'Outgoing call, cancelled';
  if (c.status === 'failed') return 'Outgoing call failed';
  if (c.status === 'ringing') return 'Calling now';
  return 'Outgoing call';
}

export function CallIcon({ c, className }: { c: CallHistoryRow; className?: string }) {
  const missed = c.status === 'missed' || c.status === 'rejected' || c.status === 'failed';
  const Icon = c.direction === 'inbound' ? (missed ? PhoneMissed : PhoneIncoming) : PhoneOutgoing;
  return (
    <Icon aria-hidden className={`${className ?? 'size-3.5'} ${missed ? 'text-danger' : ''}`} />
  );
}

/** "Incoming call · 3:12", or for a call nobody took, "Missed call · 10:42 am". */
export function callLine(c: CallHistoryRow): string {
  const talked = ANSWERED.includes(c.status) && c.durationSeconds;
  return `${callKind(c)} · ${talked ? formatCallDuration(c.durationSeconds ?? 0) : chatTime(c.ringingAt)}`;
}

/** Where in time, without repeating the clock time callLine already shows. */
function callWhen(c: CallHistoryRow): string {
  const day = listTime(c.ringingAt);
  const time = chatTime(c.ringingAt);
  const talked = ANSWERED.includes(c.status) && c.durationSeconds;
  const parts = [day === time ? (talked ? time : '') : talked ? `${day} ${time}` : day];
  if (c.agentName) parts.push(c.agentName);
  else if (c.handledBy === 'ai') parts.push('AI agent');
  const out = parts.filter(Boolean).join(' · ');
  return out ? `· ${out}` : '';
}

/** The contact's recent calls, shown above the chat as small centred system rows. */
export function ContactCalls({ calls, logHref }: { calls: CallHistoryRow[]; logHref: string }) {
  if (!calls.length) return null;
  const missed = calls.filter((c) => c.direction === 'inbound' && c.status === 'missed').length;
  return (
    <details
      className="border-b border-border bg-wa-panel px-4 py-2 text-sm"
      data-testid="contact-calls"
    >
      <summary className="cursor-pointer text-fg-muted">
        <Phone aria-hidden className="mr-1 inline size-3.5" />
        Calls ({calls.length}){missed ? ` · ${missed} missed` : ''}
      </summary>
      <ul className="mt-2 space-y-1.5">
        {calls.map((c) => (
          <li key={c.id} className="flex justify-center">
            <span className="inline-flex max-w-[90%] items-center gap-1.5 rounded-lg bg-wa-note px-3 py-1 text-xs text-wa-note-fg shadow-[0_1px_0.5px_rgb(11_20_26/0.13)]">
              <CallIcon c={c} />
              <span>{callLine(c)}</span>
              <span className="text-wa-meta">{callWhen(c)}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-center text-xs">
        <Link href={logHref} className="text-primary underline underline-offset-2">
          All calls
        </Link>
      </p>
    </details>
  );
}
