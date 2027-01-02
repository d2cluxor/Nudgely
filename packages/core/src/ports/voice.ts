/**
 * AI voice agent ports (H2). Three parts, each with a real and a sandbox adapter:
 *
 *   VoicePipeline  the realtime media leg: takes Meta's WebRTC call (SDP), runs speech-to-text and
 *                  text-to-speech, and asks us for each reply (POST turnUrl). The real adapter
 *                  talks to a voice gateway we run next to the app (reference build: Pipecat's
 *                  WhatsApp/SmallWebRTC transport with Sarvam STT/TTS; both in Pipecat's
 *                  docs, checked 2 Jan 2027: docs.pipecat.ai; the pair untested live); the sandbox one
 *                  returns a fake SDP and plays scripted turns in tests.
 *   VoiceBrain     the reasoning step for one turn (Claude via the Messages API, or a rule-based
 *                  demo when no key is set). Output is JSON matching VOICE_OUTPUT_SCHEMA.
 *   SpeechProvider one-shot text-to-speech and speech-to-text for the browser test call (Sarvam's
 *                  REST API, or a silent sandbox).
 */

export class VoiceProviderError extends Error {
  constructor(
    public readonly kind: 'auth' | 'rate_limited' | 'bad_request' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'VoiceProviderError';
  }
}

export interface VoiceSessionStart {
  /** Our voice_sessions id (also in the token). */
  sessionId: string;
  direction: 'inbound' | 'outbound';
  /** Inbound: Meta's SDP offer. Outbound: omitted; the pipeline returns an offer. */
  offerSdp?: string;
  /** BCP-47 speech language, e.g. hi-IN. */
  language: string;
  voice: string;
  /** Said first, word for word (the AI and recording disclosure). */
  openingLine: string;
  /** The pipeline POSTs each customer utterance here and speaks the reply. */
  turnUrl: string;
  /** The pipeline POSTs session events here (answered, ended, error). */
  eventUrl: string;
  /** Bearer token for turnUrl/eventUrl; ties the requests to this session. */
  token: string;
  /** The pipeline hangs up after this many seconds whatever happens. */
  maxSeconds: number;
}

export interface VoiceSessionStarted {
  externalId: string;
  /** Inbound: our SDP answer for Meta. */
  answerSdp?: string;
  /** Outbound: our SDP offer for Meta's POST /calls. */
  offerSdp?: string;
}

export interface VoicePipeline {
  readonly name: string;
  startSession(s: VoiceSessionStart): Promise<VoiceSessionStarted>;
  /** Outbound: Meta's SDP answer (from the calls webhook) for the offer we made. */
  acceptAnswer(externalId: string, answerSdp: string): Promise<void>;
  /** Hang up our side and free the session. Safe to call twice. */
  endSession(externalId: string): Promise<void>;
}

export interface VoiceBrainFacts {
  purpose: string;
  language: string;
  brand: string;
  agentName: string;
  orderNumber: string | null;
  codOpen: boolean;
  pending: string | null;
  knowledge: { title: string; content: string }[];
}

export interface VoiceBrainRequest {
  system: string;
  context: string;
  transcript: { from: 'agent' | 'customer' | 'system'; text: string }[];
  /** Structured facts for the rule-based demo brain (Claude reads the prompt instead). */
  facts: VoiceBrainFacts;
}

export interface VoiceBrainResult {
  output: unknown;
  model: string;
  usage: { input: number; output: number; cached: number };
}

export interface VoiceBrain {
  readonly name: string;
  respond(req: VoiceBrainRequest): Promise<VoiceBrainResult>;
}

export interface SpeechProvider {
  readonly name: string;
  synthesize(input: {
    text: string;
    language: string;
    voice: string;
  }): Promise<{ audio: Uint8Array; mime: string }>;
  transcribe(input: {
    audio: Uint8Array;
    mime: string;
    language?: string;
  }): Promise<{ text: string; language: string | null }>;
}
