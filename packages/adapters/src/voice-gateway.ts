import {
  VoiceProviderError,
  type VoicePipeline,
  type VoiceSessionStart,
  type VoiceSessionStarted,
} from '@nudgely/core/ports';

type FetchLike = typeof fetch;

/**
 * The realtime voice pipeline through Nudgely's voice gateway: a small media service we run next
 * to the app, because WebRTC audio cannot be handled inside serverless functions. The gateway
 * terminates the WhatsApp call's WebRTC leg (the SDP we relay to and from Meta), streams the
 * caller's audio to speech-to-text, POSTs each final utterance to `turnUrl`, speaks the reply with
 * text-to-speech, and POSTs `ended` to `eventUrl` when the call is over.
 *
 * Reference build: Pipecat (BSD-2) with its SmallWebRTC transport, which its WhatsApp calling
 * transport is built on, and Sarvam speech services (saaras STT, bulbul TTS) for Hindi, English,
 * Hinglish and other Indian languages. Both parts are in Pipecat's docs (checked 2 Jan 2027:
 * docs.pipecat.ai/guides/features/whatsapp, docs.pipecat.ai/server/services/stt/sarvam,
 * docs.pipecat.ai/server/services/tts/sarvam). [VERIFY: the two together] — not in public docs
 * as of 2 Jan 2027; a live test call through the gateway settles it.
 *
 * The HTTP contract below is ours (documented in the README section), not a vendor API:
 *   POST   {base}/sessions                       → { external_id, sdp_answer? | sdp_offer? }
 *   POST   {base}/sessions/{external_id}/answer  { sdp_answer }
 *   DELETE {base}/sessions/{external_id}
 * Auth: `Authorization: Bearer VOICE_GATEWAY_KEY`.
 */
export class GatewayVoicePipeline implements VoicePipeline {
  readonly name = 'gateway';
  private readonly base: string;
  private readonly key: string;
  private readonly fetch: FetchLike;
  private readonly stt: { provider: string; model: string };
  private readonly tts: { provider: string; model: string };

  constructor(opts: {
    baseUrl: string;
    apiKey: string;
    fetch?: FetchLike;
    sttModel?: string;
    ttsModel?: string;
  }) {
    if (!/^https?:\/\//.test(opts.baseUrl)) throw new Error('VOICE_GATEWAY_URL must be a URL');
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.key = opts.apiKey;
    this.fetch = opts.fetch ?? fetch;
    // Sarvam model names (checked 2 Jan 2027: docs.sarvam.ai; saaras:v4 is the STT default).
    this.stt = { provider: 'sarvam', model: opts.sttModel || 'saaras:v4' };
    this.tts = { provider: 'sarvam', model: opts.ttsModel || 'bulbul:v3' };
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.key}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new VoiceProviderError('unavailable', 'The voice gateway could not be reached.');
    }
    if (res.status === 401 || res.status === 403)
      throw new VoiceProviderError('auth', 'The voice gateway refused our key.');
    if (res.status === 429)
      throw new VoiceProviderError('rate_limited', 'The voice gateway is busy.');
    if (res.status >= 400 && res.status < 500 && res.status !== 404)
      throw new VoiceProviderError('bad_request', `The voice gateway said ${res.status}.`);
    if (!res.ok && res.status !== 404)
      throw new VoiceProviderError('unavailable', `The voice gateway said ${res.status}.`);
    if (res.status === 204 || res.status === 404) return {};
    try {
      return (await res.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  async startSession(s: VoiceSessionStart): Promise<VoiceSessionStarted> {
    const r = await this.call('POST', '/sessions', {
      session_id: s.sessionId,
      direction: s.direction,
      ...(s.offerSdp ? { sdp_offer: s.offerSdp } : {}),
      language: s.language,
      voice: s.voice,
      opening_line: s.openingLine,
      turn_url: s.turnUrl,
      event_url: s.eventUrl,
      token: s.token,
      max_seconds: s.maxSeconds,
      stt: this.stt,
      tts: this.tts,
    });
    const externalId = typeof r.external_id === 'string' ? r.external_id : '';
    if (!externalId)
      throw new VoiceProviderError('unavailable', 'The voice gateway gave no session id.');
    const answerSdp = typeof r.sdp_answer === 'string' ? r.sdp_answer : undefined;
    const offerSdp = typeof r.sdp_offer === 'string' ? r.sdp_offer : undefined;
    if (s.direction === 'inbound' && !answerSdp)
      throw new VoiceProviderError('unavailable', 'The voice gateway gave no SDP answer.');
    if (s.direction === 'outbound' && !offerSdp)
      throw new VoiceProviderError('unavailable', 'The voice gateway gave no SDP offer.');
    return { externalId, answerSdp, offerSdp };
  }

  async acceptAnswer(externalId: string, answerSdp: string): Promise<void> {
    await this.call('POST', `/sessions/${encodeURIComponent(externalId)}/answer`, {
      sdp_answer: answerSdp,
    });
  }

  async endSession(externalId: string): Promise<void> {
    await this.call('DELETE', `/sessions/${encodeURIComponent(externalId)}`);
  }
}
