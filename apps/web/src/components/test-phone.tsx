'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Phone, PhoneIncoming, PhoneOff } from 'lucide-react';
import type { CallActionResult, TestPhoneCall } from '@/app/call-actions';
import {
  answerOffer,
  closeCall,
  getMic,
  makeOffer,
  newPeer,
  wireRemoteAudio,
  type CallIceServer,
} from '@/lib/webrtc';

type Actions = {
  call: (input: {
    phone: string;
    name?: string;
    offerSdp: string;
  }) => Promise<CallActionResult<{ id: string }>>;
  list: () => Promise<CallActionResult<{ calls: TestPhoneCall[] }>>;
  answer: (callId: string, answerSdp: string) => Promise<CallActionResult>;
  hangUp: (callId: string) => Promise<CallActionResult>;
  permission: (input: {
    phone: string;
    accept: boolean;
    permanent?: boolean;
  }) => Promise<CallActionResult>;
};

type Phase = 'idle' | 'dialing' | 'ringing' | 'connecting' | 'live';

const btn =
  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-5 text-sm font-semibold disabled:opacity-60';

/** Sandbox only: this page plays the CUSTOMER's WhatsApp, talking to your team in another tab. */
export function TestPhone({
  actions,
  iceServers,
}: {
  actions: Actions;
  iceServers: CallIceServer[];
}) {
  const [phone, setPhone] = useState('+919800000001');
  const [name, setName] = useState('Test customer');
  const [phase, setPhase] = useState<Phase>('idle');
  const [status, setStatus] = useState('Ready. Call the business, or wait for it to call you.');
  const [incoming, setIncoming] = useState<TestPhoneCall | null>(null);
  const [permMsg, setPermMsg] = useState<string | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const micRef = useRef<MediaStream | null>(null);
  const callRef = useRef<string | null>(null);
  const appliedRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const tickingRef = useRef(false);

  const end = useCallback((text: string) => {
    closeCall(pcRef.current, micRef.current);
    pcRef.current = null;
    micRef.current = null;
    callRef.current = null;
    appliedRef.current = false;
    if (audioRef.current) audioRef.current.srcObject = null;
    setPhase('idle');
    setStatus(text);
  }, []);

  const peer = useCallback(() => {
    const pc = newPeer(iceServers);
    wireRemoteAudio(pc, () => audioRef.current);
    pcRef.current = pc;
    return pc;
  }, [iceServers]);

  // Poll the sandbox number's live calls every second.
  useEffect(() => {
    const tick = async () => {
      if (tickingRef.current) return;
      tickingRef.current = true;
      try {
        const r = await actions.list();
        if (!r.ok) return;
        const id = callRef.current;
        if (id) {
          const row = r.calls.find((c) => c.id === id);
          if (!row || (row.status !== 'ringing' && row.status !== 'answered')) {
            end(
              row?.status === 'rejected'
                ? 'The business declined the call.'
                : row?.status === 'missed'
                  ? 'Nobody answered.'
                  : 'Call ended.',
            );
            return;
          }
          if (row.direction === 'inbound' && row.answerSdp && !appliedRef.current) {
            appliedRef.current = true;
            await pcRef.current?.setRemoteDescription({ type: 'answer', sdp: row.answerSdp });
            setPhase('live');
            setStatus('In call with the business.');
          }
          setIncoming(null);
        } else {
          setIncoming(
            r.calls.find(
              (c) => c.direction === 'outbound' && c.status === 'ringing' && c.offerSdp,
            ) ?? null,
          );
        }
      } catch {
        // Try again next second.
      } finally {
        tickingRef.current = false;
      }
    };
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [actions, end]);

  useEffect(
    () => () => {
      const id = callRef.current;
      if (id) void actions.hangUp(id);
      closeCall(pcRef.current, micRef.current);
    },
    [actions],
  );

  async function callBusiness() {
    if (!phone.trim()) {
      setStatus('Type the customer’s phone number first.');
      return;
    }
    setPhase('dialing');
    setStatus('Starting the call…');
    try {
      const mic = await getMic();
      micRef.current = mic;
      const sdp = await makeOffer(peer(), mic);
      const r = await actions.call({ phone: phone.trim(), name: name.trim(), offerSdp: sdp });
      if (!r.ok) {
        end(r.error);
        return;
      }
      callRef.current = r.id;
      setPhase('ringing');
      setStatus('Ringing the business… Answer it from the call bar in your other tab.');
    } catch (err) {
      end(err instanceof Error ? err.message : 'Could not start the call.');
    }
  }

  async function answer(c: TestPhoneCall) {
    if (!c.offerSdp) return;
    setIncoming(null);
    setPhase('connecting');
    setStatus('Connecting…');
    try {
      const mic = await getMic();
      micRef.current = mic;
      const sdp = await answerOffer(peer(), mic, c.offerSdp);
      callRef.current = c.id;
      appliedRef.current = true;
      const r = await actions.answer(c.id, sdp);
      if (!r.ok) {
        end(r.error);
        return;
      }
      setPhase('live');
      setStatus('In call with the business.');
    } catch (err) {
      end(err instanceof Error ? err.message : 'Could not answer.');
    }
  }

  async function decline(c: TestPhoneCall) {
    setIncoming(null);
    const r = await actions.hangUp(c.id);
    setStatus(r.ok ? 'You declined the call.' : r.error);
  }

  async function hangUp() {
    const id = callRef.current;
    end('You hung up.');
    if (id) {
      const r = await actions.hangUp(id);
      if (!r.ok) setStatus(r.error);
    }
  }

  async function permission(accept: boolean, permanent = false) {
    if (!phone.trim()) {
      setPermMsg('Type the customer’s phone number first.');
      return;
    }
    const r = await actions.permission({ phone: phone.trim(), accept, permanent });
    setPermMsg(
      !r.ok
        ? r.error
        : !accept
          ? 'You told the business not to call.'
          : permanent
            ? 'The business can now call you any time.'
            : 'The business can call you for the next 7 days.',
    );
  }

  const onCall = phase !== 'idle';
  return (
    <div className="mx-auto max-w-sm overflow-hidden rounded-[2rem] border-8 border-slate-800 bg-bg shadow-xl">
      <audio ref={audioRef} autoPlay playsInline className="hidden" />
      <div className="bg-[#008069] px-4 py-3 text-white">
        <p className="text-xs opacity-80">Test phone (customer)</p>
        <p className="font-semibold">WhatsApp</p>
      </div>
      <div className="space-y-4 p-4">
        <div className="grid gap-2">
          <label className="text-sm">
            <span className="block font-medium">Customer’s phone</span>
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              disabled={onCall}
              inputMode="tel"
              className="mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3"
              data-testid="tp-phone"
            />
          </label>
          <label className="text-sm">
            <span className="block font-medium">Name on WhatsApp</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={onCall}
              className="mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3"
              data-testid="tp-name"
            />
          </label>
        </div>

        <p
          role="status"
          aria-live="polite"
          className="rounded-lg bg-wa-panel p-3 text-center text-sm"
          data-testid="tp-status"
        >
          {incoming && !onCall ? 'Nudgely is calling…' : status}
        </p>

        {incoming && !onCall ? (
          <div className="rounded-xl border border-border p-3 text-center">
            <PhoneIncoming aria-hidden className="mx-auto size-8 animate-pulse text-[#25D366]" />
            <p className="mt-1 font-semibold">Nudgely is calling</p>
            {incoming.phone ? <p className="text-xs text-fg-muted">to {incoming.phone}</p> : null}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void decline(incoming)}
                className={`${btn} bg-danger text-white`}
                data-testid="tp-decline"
              >
                <PhoneOff aria-hidden className="size-4" />
                Decline
              </button>
              <button
                type="button"
                onClick={() => void answer(incoming)}
                className={`${btn} bg-[#25D366] text-white`}
                data-testid="tp-answer"
              >
                <Phone aria-hidden className="size-4" />
                Answer
              </button>
            </div>
          </div>
        ) : null}

        {onCall ? (
          <button
            type="button"
            onClick={() => void hangUp()}
            disabled={phase === 'dialing' || phase === 'connecting'}
            className={`${btn} w-full bg-danger text-white`}
            data-testid="tp-hangup"
          >
            <PhoneOff aria-hidden className="size-4" />
            Hang up
          </button>
        ) : !incoming ? (
          <button
            type="button"
            onClick={() => void callBusiness()}
            className={`${btn} w-full bg-[#25D366] text-white`}
            data-testid="tp-call"
          >
            <Phone aria-hidden className="size-4" />
            Call the business
          </button>
        ) : null}

        <div className="border-t border-border pt-4">
          <p className="text-sm font-medium">The business asked to call you</p>
          <p className="text-xs text-fg-muted">
            Reply the way a customer would to an “Ask to call” message.
          </p>
          <div className="mt-2 grid gap-2">
            <button
              type="button"
              onClick={() => void permission(true)}
              className="min-h-10 rounded-md border border-border text-sm hover:bg-surface-2"
              data-testid="tp-allow7"
            >
              Allow calls for 7 days
            </button>
            <button
              type="button"
              onClick={() => void permission(true, true)}
              className="min-h-10 rounded-md border border-border text-sm hover:bg-surface-2"
              data-testid="tp-allow-always"
            >
              Always allow
            </button>
            <button
              type="button"
              onClick={() => void permission(false)}
              className="min-h-10 rounded-md border border-border text-sm hover:bg-surface-2"
              data-testid="tp-deny"
            >
              Don’t allow
            </button>
          </div>
          {permMsg ? (
            <p role="status" className="mt-2 text-xs text-fg-muted">
              {permMsg}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
