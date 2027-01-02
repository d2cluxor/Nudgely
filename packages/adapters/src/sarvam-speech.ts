import { VoiceProviderError, type SpeechProvider } from '@nudgely/core/ports';

type FetchLike = typeof fetch;

/**
 * Sarvam AI speech (text-to-speech "bulbul", speech-to-text "saaras") over its REST API, for the
 * browser test call and previews. Shapes checked against docs.sarvam.ai on 2026-12-31:
 *   POST https://api.sarvam.ai/text-to-speech  header api-subscription-key;
 *        JSON { text (≤2500), language_code (hi-IN, en-IN, …), model, speaker, speech_sample_rate,
 *        output_audio_codec } → { request_id, audios: [base64] }
 *   POST https://api.sarvam.ai/speech-to-text  multipart { file, model, language_code ('unknown'
 *        to detect), mode } → { request_id, transcript, language_code }; REST audio ≤ 30 s.
 * Speaker names belong to a model (bulbul:v3 here) and are not shared between models, so a wrong
 * pair is refused (checked 2 Jan 2027: docs.sarvam.ai/api-reference-docs/text-to-speech/convert;
 * check again on model upgrades).
 */
export class SarvamSpeech implements SpeechProvider {
  readonly name = 'sarvam';
  private readonly key: string;
  private readonly base: string;
  private readonly fetch: FetchLike;
  private readonly ttsModel: string;
  private readonly sttModel: string;

  constructor(opts: {
    apiKey: string;
    baseUrl?: string;
    fetch?: FetchLike;
    ttsModel?: string;
    sttModel?: string;
  }) {
    this.key = opts.apiKey;
    this.base = (opts.baseUrl ?? 'https://api.sarvam.ai').replace(/\/+$/, '');
    this.fetch = opts.fetch ?? fetch;
    this.ttsModel = opts.ttsModel || 'bulbul:v3';
    this.sttModel = opts.sttModel || 'saaras:v4';
  }

  private fail(status: number): never {
    if (status === 401 || status === 403)
      throw new VoiceProviderError('auth', 'Sarvam refused the key.');
    if (status === 402 || status === 429)
      throw new VoiceProviderError('rate_limited', 'Sarvam quota or rate limit reached.');
    if (status >= 400 && status < 500)
      throw new VoiceProviderError('bad_request', `Sarvam said ${status}.`);
    throw new VoiceProviderError('unavailable', `Sarvam said ${status}.`);
  }

  async synthesize(input: {
    text: string;
    language: string;
    voice: string;
  }): Promise<{ audio: Uint8Array; mime: string }> {
    const text = input.text.trim().slice(0, 2500);
    if (!text) throw new VoiceProviderError('bad_request', 'Nothing to say.');
    let res: Response;
    try {
      res = await this.fetch(`${this.base}/text-to-speech`, {
        method: 'POST',
        headers: { 'api-subscription-key': this.key, 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          language_code: input.language,
          model: this.ttsModel,
          speaker: input.voice,
          speech_sample_rate: 24000,
          output_audio_codec: 'mp3',
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new VoiceProviderError('unavailable', 'Sarvam could not be reached.');
    }
    if (!res.ok) this.fail(res.status);
    const body = (await res.json().catch(() => ({}))) as { audios?: unknown };
    const first =
      Array.isArray(body.audios) && typeof body.audios[0] === 'string' ? body.audios[0] : null;
    if (!first) throw new VoiceProviderError('unavailable', 'Sarvam returned no audio.');
    return { audio: new Uint8Array(Buffer.from(first, 'base64')), mime: 'audio/mpeg' };
  }

  async transcribe(input: {
    audio: Uint8Array;
    mime: string;
    language?: string;
  }): Promise<{ text: string; language: string | null }> {
    if (!input.audio.byteLength) throw new VoiceProviderError('bad_request', 'No audio.');
    const form = new FormData();
    form.set(
      'file',
      new Blob([Buffer.from(input.audio)], { type: input.mime || 'audio/wav' }),
      'speech',
    );
    form.set('model', this.sttModel);
    form.set('language_code', input.language || 'unknown');
    form.set('mode', 'transcribe');
    let res: Response;
    try {
      res = await this.fetch(`${this.base}/speech-to-text`, {
        method: 'POST',
        headers: { 'api-subscription-key': this.key },
        body: form,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new VoiceProviderError('unavailable', 'Sarvam could not be reached.');
    }
    if (!res.ok) this.fail(res.status);
    const body = (await res.json().catch(() => ({}))) as {
      transcript?: unknown;
      language_code?: unknown;
    };
    return {
      text: typeof body.transcript === 'string' ? body.transcript : '',
      language: typeof body.language_code === 'string' ? body.language_code : null,
    };
  }
}
