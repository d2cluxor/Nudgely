import { randomUUID } from 'node:crypto';
import {
  VoiceProviderError,
  type SpeechProvider,
  type VoicePipeline,
  type VoiceSessionStart,
  type VoiceSessionStarted,
} from '@nudgely/core/ports';

/** A well-formed SDP the calling code accepts (no real media behind it). */
export function sandboxSdp(kind: 'offer' | 'answer'): string {
  return [
    'v=0',
    `o=- ${Date.now()} 2 IN IP4 127.0.0.1`,
    's=nudgely-voice-sandbox',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 0.0.0.0',
    `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`,
    'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
    'a=rtpmap:111 opus/48000/2',
    '',
  ].join('\r\n');
}

/**
 * The sandbox voice pipeline: no audio. Sessions are kept in memory; inbound sessions answer with
 * a fake SDP, outbound ones offer one. Tests and the browser test call drive the conversation by
 * calling the turn handler directly (see `playScript`).
 */
export class SandboxVoicePipeline implements VoicePipeline {
  readonly name = 'sandbox';
  readonly sessions = new Map<string, VoiceSessionStart & { ended: boolean; answer?: string }>();

  async startSession(s: VoiceSessionStart): Promise<VoiceSessionStarted> {
    if (s.direction === 'inbound' && !s.offerSdp)
      throw new VoiceProviderError('bad_request', 'An inbound session needs the caller’s offer.');
    const externalId = `sbxvoice.${randomUUID()}`;
    this.sessions.set(externalId, { ...s, ended: false });
    return s.direction === 'inbound'
      ? { externalId, answerSdp: sandboxSdp('answer') }
      : { externalId, offerSdp: sandboxSdp('offer') };
  }

  async acceptAnswer(externalId: string, answerSdp: string): Promise<void> {
    const s = this.sessions.get(externalId);
    if (!s) throw new VoiceProviderError('bad_request', 'Unknown session.');
    s.answer = answerSdp;
  }

  async endSession(externalId: string): Promise<void> {
    const s = this.sessions.get(externalId);
    if (s) s.ended = true;
  }
}

/**
 * Play scripted customer lines through a turn handler, as the realtime pipeline would after
 * speech-to-text: one line per turn, stopping when the agent ends the call.
 */
export async function playScript(
  lines: string[],
  turn: (text: string) => Promise<{ say: string; end: boolean }>,
): Promise<Array<{ customer: string; agent: string; end: boolean }>> {
  const out: Array<{ customer: string; agent: string; end: boolean }> = [];
  for (const line of lines) {
    const r = await turn(line);
    out.push({ customer: line, agent: r.say, end: r.end });
    if (r.end) break;
  }
  return out;
}

/** Speech in the sandbox: silence for text-to-speech, the "audio" bytes as text for speech-to-text. */
export class SandboxSpeech implements SpeechProvider {
  readonly name = 'sandbox';
  async synthesize(): Promise<{ audio: Uint8Array; mime: string }> {
    // 0.1 s of 8 kHz silence as WAV.
    const samples = 800;
    const buf = new Uint8Array(44 + samples * 2);
    const v = new DataView(buf.buffer);
    const str = (o: number, s: string) =>
      [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    v.setUint32(4, 36 + samples * 2, true);
    str(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true);
    v.setUint32(28, 16000, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, samples * 2, true);
    return { audio: buf, mime: 'audio/wav' };
  }
  async transcribe(input: {
    audio: Uint8Array;
  }): Promise<{ text: string; language: string | null }> {
    return { text: new TextDecoder().decode(input.audio).slice(0, 1000), language: null };
  }
}
