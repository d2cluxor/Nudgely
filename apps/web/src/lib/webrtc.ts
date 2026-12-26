/**
 * Browser-side WhatsApp calling helpers (client components only).
 *
 * Meta's media servers are ICE-lite and there is no trickle ICE: one SDP each way. So we always
 * wait for ICE gathering to finish before handing our SDP to the server, send it exactly as the
 * browser made it (never edit it), use a single audio track (Opus is the browser default), and
 * need no STUN/TURN. An optional TURN server can be passed in from the server's env.
 */

export type CallIceServer = { urls: string; username?: string; credential?: string };

/** Asks for the microphone; throws an Error with a plain message the agent can act on. */
export async function getMic(): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia)
    throw new Error(
      'This browser cannot make calls. Use the latest Chrome, Edge, Firefox or Safari on a secure (https) page.',
    );
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (err) {
    throw new Error(micErrorText(err), { cause: err });
  }
}

export function micErrorText(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'Your microphone is blocked. Click the lock icon next to the web address, allow the microphone, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'No microphone found. Plug in a headset or microphone and try again.';
  if (name === 'NotReadableError' || name === 'AbortError')
    return 'Your microphone is being used by another app. Close it and try again.';
  return 'Could not start your microphone. Check it is connected and allowed for this site.';
}

export function newPeer(iceServers: CallIceServer[] = []): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
}

/** Resolves when ICE gathering is complete, or after `ms` (then we send what we have). */
export function waitIce(pc: RTCPeerConnection, ms = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** Plays whatever the other side sends into the given <audio> element. */
export function wireRemoteAudio(pc: RTCPeerConnection, audio: () => HTMLAudioElement | null) {
  pc.ontrack = (e) => {
    const el = audio();
    if (!el) return;
    el.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void el.play().catch(() => {});
  };
}

/** Inbound: the browser ANSWERS Meta's offer. Returns our answer SDP (after ICE gathering). */
export async function answerOffer(
  pc: RTCPeerConnection,
  mic: MediaStream,
  offerSdp: string,
): Promise<string> {
  for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  await pc.setLocalDescription(await pc.createAnswer());
  await waitIce(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error('Could not set up the call audio. Try again.');
  return sdp;
}

/** Outbound: the browser makes the offer. Returns our offer SDP (after ICE gathering). */
export async function makeOffer(pc: RTCPeerConnection, mic: MediaStream): Promise<string> {
  for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
  await pc.setLocalDescription(await pc.createOffer());
  await waitIce(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error('Could not set up the call audio. Try again.');
  return sdp;
}

/** Stops the mic and closes the connection; safe to call twice. */
export function closeCall(pc: RTCPeerConnection | null, mic: MediaStream | null) {
  for (const t of mic?.getTracks() ?? []) t.stop();
  if (pc && pc.signalingState !== 'closed') pc.close();
}

/** A soft two-tone ring made with WebAudio (no sound file). Returns a stop function. */
export function startRing(): () => void {
  const Ctx =
    typeof window === 'undefined'
      ? undefined
      : (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctx) return () => {};
  let ctx: AudioContext;
  try {
    ctx = new Ctx();
  } catch {
    return () => {};
  }
  const beep = () => {
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    for (const [offset, freq] of [
      [0, 660],
      [0.45, 520],
    ] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, now + offset);
      gain.gain.linearRampToValueAtTime(0.06, now + offset + 0.05);
      gain.gain.linearRampToValueAtTime(0, now + offset + 0.38);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.4);
    }
  };
  beep();
  const timer = setInterval(beep, 2500);
  return () => {
    clearInterval(timer);
    void ctx.close().catch(() => {});
  };
}

/** Event the inbox "Call" button sends to the global call bar, which runs the call. */
export const START_CALL_EVENT = 'nudgely:start-call';
export type StartCallDetail = { contactId: string; name: string };
/** Event the call bar sends when it becomes busy or free (so buttons can disable). */
export const CALL_BUSY_EVENT = 'nudgely:call-busy';
export type CallBusyDetail = { busy: boolean };

/** One ringing customer call, as /w/[slug]/api/calls/incoming returns it. */
export type IncomingCallJson = {
  id: string;
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  ringingAt: string;
  offerSdp: string;
};
