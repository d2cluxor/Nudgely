'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Mic, MicOff, Phone, PhoneIncoming, PhoneOff, X } from 'lucide-react';
import { CALL_STATUS_LABELS, formatCallDuration, type CallStatus } from '@nudgely/core';
import {
  answerCallAction,
  callStateAction,
  declineCallAction,
  hangUpCallAction,
  startCallAction,
} from '@/app/call-actions';
import {
  CALL_BUSY_EVENT,
  START_CALL_EVENT,
  answerOffer,
  closeCall,
  getMic,
  makeOffer,
  newPeer,
  startRing,
  wireRemoteAudio,
  type CallBusyDetail,
  type CallIceServer,
  type IncomingCallJson,
  type StartCallDetail,
} from '@/lib/webrtc';

type Who = { name: string; contactId: string | null };
type Phase =
  | { kind: 'idle' }
  | ({ kind: 'connecting'; direction: 'inbound' | 'outbound' } & Who)
  | ({ kind: 'ringing'; callId: string } & Who)
  | ({ kind: 'live'; callId: string; since: number; direction: 'inbound' | 'outbound' } & Who)
  | ({ kind: 'ended'; text: string } & Who)
  | { kind: 'error'; text: string };

const ENDED: CallStatus[] = ['completed', 'missed', 'rejected', 'failed', 'cancelled'];

function endedText(status: CallStatus, direction: 'inbound' | 'outbound'): string {
  switch (status) {
    case 'completed':
      return 'Call ended.';
    case 'missed':
      return direction === 'outbound' ? 'The customer did not pick up.' : 'Missed call.';
    case 'rejected':
      return direction === 'outbound' ? 'The customer declined the call.' : 'Call declined.';
    case 'cancelled':
      return 'Call cancelled.';
    case 'failed':
      return 'The call dropped. Check your internet connection and try again.';
    default:
      return CALL_STATUS_LABELS[status];
  }
}

const btn =
  'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full px-4 text-sm font-semibold disabled:opacity-60';

/**
 * Global WhatsApp call bar, mounted in the workspace layout for people who can reply. Shows
 * ringing customer calls (polls every 2 s), answers them in the browser, and also runs calls
 * started from the inbox "Call" button (sent here as a window event), so a call keeps going
 * while the agent moves between pages.
 */
export function CallBar({ slug, iceServers }: { slug: string; iceServers: CallIceServer[] }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [incoming, setIncoming] = useState<IncomingCallJson[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [muted, setMuted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const micRef = useRef<MediaStream | null>(null);
  const callIdRef = useRef<string | null>(null);
  const whoRef = useRef<Who>({ name: 'Customer', contactId: null });
  const busyRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pollingRef = useRef(false);

  const busy = phase.kind === 'connecting' || phase.kind === 'ringing' || phase.kind === 'live';
  const visible = incoming.filter((c) => !dismissed.includes(c.id));
  const offer = !busy ? (visible[0] ?? null) : null;

  /** Ends the call on this side only (mic off, connection closed) and shows why. */
  const endLocal = useCallback((text: string, error = false) => {
    closeCall(pcRef.current, micRef.current);
    pcRef.current = null;
    micRef.current = null;
    callIdRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    setMuted(false);
    setPhase(error ? { kind: 'error', text } : { kind: 'ended', text, ...whoRef.current });
  }, []);

  const peer = useCallback(() => {
    const pc = newPeer(iceServers);
    wireRemoteAudio(pc, () => audioRef.current);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && pcRef.current === pc) {
        const id = callIdRef.current;
        endLocal('The call audio could not connect. Your network may be blocking calls.', true);
        if (id) void hangUpCallAction(slug, id);
      }
    };
    pcRef.current = pc;
    return pc;
  }, [iceServers, endLocal, slug]);

  // Tell inbox buttons when we are on a call.
  useEffect(() => {
    busyRef.current = busy;
    window.dispatchEvent(new CustomEvent<CallBusyDetail>(CALL_BUSY_EVENT, { detail: { busy } }));
  }, [busy]);

  // Poll for ringing customer calls while we are free.
  useEffect(() => {
    if (busy) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch(`/w/${slug}/api/calls/incoming`, { cache: 'no-store' });
        if (!r.ok || stop) return;
        const data = (await r.json()) as { calls?: IncomingCallJson[] };
        if (!stop) setIncoming(data.calls ?? []);
      } catch {
        // Offline for a moment: try again on the next tick.
      }
    };
    const first = setTimeout(load, 0);
    const t = setInterval(load, 2000);
    return () => {
      stop = true;
      clearTimeout(first);
      clearInterval(t);
    };
  }, [busy, slug]);

  // Ring and flag the tab title while a call is waiting.
  const ringingId = offer?.id ?? null;
  const ringingName = offer ? (offer.contactName ?? offer.phone ?? 'a customer') : '';
  useEffect(() => {
    if (!ringingId) return;
    const title = document.title;
    document.title = `Incoming call: ${ringingName}`;
    const stopRing = startRing();
    return () => {
      stopRing();
      document.title = title;
    };
  }, [ringingId, ringingName]);

  // Call timer.
  const live = phase.kind === 'live';
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);

  // Watch the call: Meta's answer for outbound calls, and the customer hanging up.
  const watchId = phase.kind === 'ringing' || phase.kind === 'live' ? phase.callId : null;
  const watchKind = phase.kind;
  useEffect(() => {
    if (!watchId) return;
    const direction = phase.kind === 'live' ? phase.direction : 'outbound';
    const tick = async () => {
      if (pollingRef.current) return;
      pollingRef.current = true;
      try {
        const r = await callStateAction(slug, watchId);
        if (callIdRef.current !== watchId) return;
        if (!r.ok) {
          if (r.code === 'not_found' || r.code === 'gone') endLocal('Call ended.');
          return;
        }
        const c = r.call;
        if (ENDED.includes(c.status)) {
          endLocal(endedText(c.status, c.direction));
          return;
        }
        if (watchKind === 'ringing') {
          // Meta sends its answer while the phone is still ringing: set up the audio now, but
          // show "In call" only once the customer has picked up.
          const pc = pcRef.current;
          if (pc && c.answerSdp && !pc.remoteDescription)
            await pc.setRemoteDescription({ type: 'answer', sdp: c.answerSdp });
          if (pc?.remoteDescription && c.status === 'answered')
            setPhase({
              kind: 'live',
              callId: watchId,
              since: c.answeredAt ? new Date(c.answeredAt).getTime() : Date.now(),
              direction,
              ...whoRef.current,
            });
        }
      } catch {
        if (callIdRef.current === watchId && watchKind === 'ringing') {
          // Do not leave the customer's phone ringing.
          void hangUpCallAction(slug, watchId);
          endLocal('Could not connect the call audio. Try again.', true);
        }
      } finally {
        pollingRef.current = false;
      }
    };
    const t = setInterval(tick, watchKind === 'ringing' ? 1000 : 2000);
    return () => clearInterval(t);
    // phase.direction is fixed for a given call id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchId, watchKind, slug, endLocal]);

  // Clear the "ended" note after a few seconds.
  const endedShown = phase.kind === 'ended';
  useEffect(() => {
    if (!endedShown) return;
    const t = setTimeout(() => setPhase({ kind: 'idle' }), 6000);
    return () => clearTimeout(t);
  }, [endedShown]);

  // Never leave a call running when the tab closes (Meta bills until it times out).
  useEffect(() => {
    const bye = () => {
      const id = callIdRef.current;
      if (!id) return;
      // A server action started while the tab closes is dropped; a keepalive request is not.
      void fetch(`/w/${slug}/api/calls/hangup?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        keepalive: true,
        headers: { 'x-nudgely-call': 'hangup' },
      }).catch(() => undefined);
    };
    window.addEventListener('pagehide', bye);
    return () => {
      window.removeEventListener('pagehide', bye);
      bye();
      closeCall(pcRef.current, micRef.current);
    };
  }, [slug]);

  // Calls started from the inbox.
  useEffect(() => {
    const onStart = async (e: Event) => {
      const detail = (e as CustomEvent<StartCallDetail>).detail;
      if (!detail || busyRef.current) return;
      busyRef.current = true;
      whoRef.current = { name: detail.name, contactId: detail.contactId };
      setPhase({ kind: 'connecting', direction: 'outbound', ...whoRef.current });
      try {
        const mic = await getMic();
        micRef.current = mic;
        const sdp = await makeOffer(peer(), mic);
        const r = await startCallAction(slug, detail.contactId, sdp);
        if (!r.ok) {
          endLocal(r.error, true);
          return;
        }
        callIdRef.current = r.id;
        setPhase({ kind: 'ringing', callId: r.id, ...whoRef.current });
      } catch (err) {
        endLocal(err instanceof Error ? err.message : 'Could not start the call.', true);
      }
    };
    window.addEventListener(START_CALL_EVENT, onStart);
    return () => window.removeEventListener(START_CALL_EVENT, onStart);
  }, [slug, peer, endLocal]);

  async function answer(c: IncomingCallJson) {
    whoRef.current = { name: c.contactName ?? c.phone ?? 'Customer', contactId: c.contactId };
    busyRef.current = true;
    setPhase({ kind: 'connecting', direction: 'inbound', ...whoRef.current });
    setDismissed((d) => [...d, c.id]);
    try {
      const mic = await getMic();
      micRef.current = mic;
      const sdp = await answerOffer(peer(), mic, c.offerSdp);
      // Known before the answer goes out, so a failure below still hangs up on the server.
      callIdRef.current = c.id;
      const r = await answerCallAction(slug, c.id, sdp);
      if (!r.ok) {
        callIdRef.current = null;
        endLocal(r.error, true);
        return;
      }
      setPhase({
        kind: 'live',
        callId: c.id,
        since: Date.now(),
        direction: 'inbound',
        ...whoRef.current,
      });
    } catch (err) {
      if (callIdRef.current === c.id) void hangUpCallAction(slug, c.id);
      endLocal(err instanceof Error ? err.message : 'Could not answer the call.', true);
    }
  }

  async function decline(c: IncomingCallJson) {
    setDismissed((d) => [...d, c.id]);
    const r = await declineCallAction(slug, c.id);
    if (!r.ok && r.code !== 'busy' && r.code !== 'gone') setPhase({ kind: 'error', text: r.error });
  }

  async function hangUp() {
    const id = callIdRef.current;
    setPending(true);
    endLocal('Call ended.');
    if (id) {
      const r = await hangUpCallAction(slug, id);
      if (!r.ok && r.code !== 'gone' && r.code !== 'not_found')
        setPhase({ kind: 'error', text: r.error });
    }
    setPending(false);
  }

  function toggleMute() {
    const next = !muted;
    for (const t of micRef.current?.getAudioTracks() ?? []) t.enabled = !next;
    setMuted(next);
  }

  const audio = <audio ref={audioRef} autoPlay playsInline className="hidden" />;
  if (phase.kind === 'idle' && !offer) return audio;

  const shell =
    'fixed inset-x-3 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-50 mx-auto max-w-md rounded-2xl border border-border bg-bg p-4 shadow-xl lg:inset-x-auto lg:right-6 lg:bottom-6 lg:w-[360px]';

  if (phase.kind === 'idle' && offer) {
    const name = offer.contactName ?? offer.phone ?? 'Customer';
    return (
      <>
        {audio}
        <div
          role="alertdialog"
          aria-label={`Incoming call from ${name}`}
          className={shell}
          data-testid="call-bar"
        >
          <div className="flex items-center gap-3">
            <span className="grid size-11 shrink-0 animate-pulse place-items-center rounded-full bg-[#25D366] text-white">
              <PhoneIncoming aria-hidden className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-xs text-fg-muted" data-testid="call-status">
                Incoming WhatsApp call
                {visible.length > 1 ? ` · ${visible.length - 1} more waiting` : ''}
              </p>
              <p className="truncate font-semibold">{name}</p>
              {offer.contactName && offer.phone ? (
                <p className="truncate text-xs text-fg-muted">{offer.phone}</p>
              ) : null}
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void decline(offer)}
              className={`${btn} bg-danger text-white hover:opacity-90`}
              data-testid="call-decline"
            >
              <PhoneOff aria-hidden className="size-4" />
              Decline
            </button>
            <button
              type="button"
              onClick={() => void answer(offer)}
              className={`${btn} bg-[#25D366] text-white hover:opacity-90`}
              data-testid="call-answer"
            >
              <Phone aria-hidden className="size-4" />
              Answer
            </button>
          </div>
        </div>
      </>
    );
  }

  if (phase.kind === 'error' || phase.kind === 'ended') {
    return (
      <>
        {audio}
        <div
          role={phase.kind === 'error' ? 'alert' : 'status'}
          className={shell}
          data-testid="call-bar"
        >
          <div className="flex items-start gap-3">
            <span
              className={`grid size-9 shrink-0 place-items-center rounded-full ${phase.kind === 'error' ? 'bg-danger-bg text-danger' : 'bg-surface-2 text-fg-muted'}`}
            >
              <PhoneOff aria-hidden className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              {phase.kind === 'ended' ? (
                <p className="truncate font-semibold">{phase.name}</p>
              ) : null}
              <p className="text-sm text-fg-muted" data-testid="call-status">
                {phase.text}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPhase({ kind: 'idle' })}
              className="grid size-8 place-items-center rounded-full text-fg-muted hover:bg-surface-2"
            >
              <X aria-hidden className="size-4" />
              <span className="sr-only">Close</span>
            </button>
          </div>
        </div>
      </>
    );
  }

  if (phase.kind === 'idle') return audio;
  // connecting / ringing / live
  const status =
    phase.kind === 'connecting'
      ? phase.direction === 'inbound'
        ? 'Connecting…'
        : 'Starting the call…'
      : phase.kind === 'ringing'
        ? 'Ringing…'
        : 'In call';
  return (
    <>
      {audio}
      <div role="region" aria-label="WhatsApp call" className={shell} data-testid="call-bar">
        <div className="flex items-center gap-3">
          <span
            className={`grid size-11 shrink-0 place-items-center rounded-full text-white ${phase.kind === 'live' ? 'bg-[#25D366]' : 'bg-info'}`}
          >
            {phase.kind === 'connecting' ? (
              <Loader2 aria-hidden className="size-5 animate-spin" />
            ) : (
              <Phone aria-hidden className="size-5" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold">{phase.name}</p>
            <p className="text-xs text-fg-muted" aria-live="polite">
              <span data-testid="call-status">{status}</span>
              {phase.kind === 'live' ? (
                <>
                  {' · '}
                  <span data-testid="call-timer" className="tabular-nums">
                    {formatCallDuration(Math.max(0, Math.floor((now - phase.since) / 1000)))}
                  </span>
                </>
              ) : null}
            </p>
            {phase.contactId ? (
              <Link
                href={`/w/${slug}/inbox?c=${phase.contactId}`}
                className="text-xs text-primary underline underline-offset-2"
              >
                Open chat
              </Link>
            ) : null}
          </div>
        </div>
        <div className="mt-3 flex gap-2">
          {phase.kind === 'live' ? (
            <button
              type="button"
              onClick={toggleMute}
              aria-pressed={muted}
              className={`${btn} flex-1 ${muted ? 'bg-warning-bg text-warning' : 'bg-surface-2 text-fg hover:bg-surface-2/80'}`}
              data-testid="call-mute"
            >
              {muted ? (
                <MicOff aria-hidden className="size-4" />
              ) : (
                <Mic aria-hidden className="size-4" />
              )}
              {muted ? 'Unmute' : 'Mute'}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void hangUp()}
            disabled={pending || phase.kind === 'connecting'}
            className={`${btn} flex-1 bg-danger text-white hover:opacity-90`}
            data-testid="call-hangup"
          >
            <PhoneOff aria-hidden className="size-4" />
            Hang up
          </button>
        </div>
      </div>
    </>
  );
}
