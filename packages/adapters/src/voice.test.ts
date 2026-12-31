import { describe, expect, it } from 'vitest';
import { validateSdp } from '@nudgely/core';
import { AiProviderError, VoiceProviderError, type VoiceBrainRequest } from '@nudgely/core/ports';
import { AnthropicVoiceBrain } from './anthropic-voice';
import { DemoVoiceBrain } from './demo-voice';
import { SandboxSpeech, SandboxVoicePipeline, playScript, sandboxSdp } from './sandbox-voice';
import { SarvamSpeech } from './sarvam-speech';
import { GatewayVoicePipeline } from './voice-gateway';

const start = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  language: 'hi-IN',
  voice: 'priya',
  openingLine: 'Yeh call ek AI assistant handle kar raha hai.',
  turnUrl: 'https://app.example/api/voice/turn',
  eventUrl: 'https://app.example/api/voice/event',
  token: 't',
  maxSeconds: 240,
};

function fakeFetch(reply: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = reply(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('sandbox voice pipeline', () => {
  it('answers inbound and offers outbound with valid SDP', async () => {
    const p = new SandboxVoicePipeline();
    const a = await p.startSession({
      ...start,
      direction: 'inbound',
      offerSdp: sandboxSdp('offer'),
    });
    expect(validateSdp(a.answerSdp!, 'answer')).toEqual([]);
    const b = await p.startSession({ ...start, direction: 'outbound' });
    expect(validateSdp(b.offerSdp!, 'offer')).toEqual([]);
    await p.acceptAnswer(b.externalId, sandboxSdp('answer'));
    await p.endSession(b.externalId);
    expect(p.sessions.get(b.externalId)?.ended).toBe(true);
    await expect(p.startSession({ ...start, direction: 'inbound' })).rejects.toBeInstanceOf(
      VoiceProviderError,
    );
  });
  it('plays a script until the agent ends the call', async () => {
    const said: string[] = [];
    const out = await playScript(['hello', 'bye', 'never sent'], async (t) => {
      said.push(t);
      return { say: `you said ${t}`, end: t === 'bye' };
    });
    expect(said).toEqual(['hello', 'bye']);
    expect(out.at(-1)).toEqual({ customer: 'bye', agent: 'you said bye', end: true });
  });
  it('sandbox speech returns WAV and echoes text', async () => {
    const s = new SandboxSpeech();
    const a = await s.synthesize();
    expect(new TextDecoder().decode(a.audio.slice(0, 4))).toBe('RIFF');
    expect((await s.transcribe({ audio: new TextEncoder().encode('haan ji') })).text).toBe(
      'haan ji',
    );
  });
});

describe('voice gateway pipeline', () => {
  it('starts a session with our contract and auth', async () => {
    const { f, calls } = fakeFetch(() => ({
      status: 200,
      body: { external_id: 'gw-1', sdp_answer: sandboxSdp('answer') },
    }));
    const p = new GatewayVoicePipeline({
      baseUrl: 'https://voice.example/',
      apiKey: 'k',
      fetch: f,
    });
    const r = await p.startSession({ ...start, direction: 'inbound', offerSdp: 'v=0' });
    expect(r.externalId).toBe('gw-1');
    expect(calls[0]!.url).toBe('https://voice.example/sessions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({
      session_id: start.sessionId,
      direction: 'inbound',
      sdp_offer: 'v=0',
      opening_line: start.openingLine,
      max_seconds: 240,
    });
    expect(body.tts.provider).toBe('sarvam');
  });
  it('relays the answer and ends sessions; 404 on end is fine', async () => {
    const { f, calls } = fakeFetch((url) => ({ status: url.endsWith('/gw-1') ? 404 : 204 }));
    const p = new GatewayVoicePipeline({ baseUrl: 'https://voice.example', apiKey: 'k', fetch: f });
    await p.acceptAnswer('gw-1', 'v=0');
    await p.endSession('gw-1');
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'POST https://voice.example/sessions/gw-1/answer',
      'DELETE https://voice.example/sessions/gw-1',
    ]);
  });
  it('maps errors', async () => {
    const p = (status: number) =>
      new GatewayVoicePipeline({
        baseUrl: 'https://v.example',
        apiKey: 'k',
        fetch: fakeFetch(() => ({ status })).f,
      });
    await expect(p(401).startSession({ ...start, direction: 'outbound' })).rejects.toMatchObject({
      kind: 'auth',
    });
    await expect(p(503).startSession({ ...start, direction: 'outbound' })).rejects.toMatchObject({
      kind: 'unavailable',
    });
    // No offer back for an outbound session.
    const empty = new GatewayVoicePipeline({
      baseUrl: 'https://v.example',
      apiKey: 'k',
      fetch: fakeFetch(() => ({ status: 200, body: { external_id: 'x' } })).f,
    });
    await expect(empty.startSession({ ...start, direction: 'outbound' })).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });
});

describe('Sarvam speech', () => {
  it('text-to-speech request shape', async () => {
    const { f, calls } = fakeFetch(() => ({
      status: 200,
      body: { request_id: 'r', audios: [Buffer.from('mp3').toString('base64')] },
    }));
    const s = new SarvamSpeech({ apiKey: 'sk', fetch: f });
    const out = await s.synthesize({ text: 'Namaste', language: 'hi-IN', voice: 'priya' });
    expect(Buffer.from(out.audio).toString()).toBe('mp3');
    expect(calls[0]!.url).toBe('https://api.sarvam.ai/text-to-speech');
    expect((calls[0]!.init.headers as Record<string, string>)['api-subscription-key']).toBe('sk');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      text: 'Namaste',
      language_code: 'hi-IN',
      model: 'bulbul:v3',
      speaker: 'priya',
    });
  });
  it('speech-to-text request shape and errors', async () => {
    const { f, calls } = fakeFetch(() => ({
      status: 200,
      body: { request_id: 'r', transcript: 'haan ji', language_code: 'hi-IN' },
    }));
    const s = new SarvamSpeech({ apiKey: 'sk', fetch: f });
    expect(await s.transcribe({ audio: new Uint8Array([1, 2]), mime: 'audio/wav' })).toEqual({
      text: 'haan ji',
      language: 'hi-IN',
    });
    const form = calls[0]!.init.body as FormData;
    expect(form.get('model')).toBe('saaras:v4');
    expect(form.get('language_code')).toBe('unknown');
    const bad = new SarvamSpeech({ apiKey: 'sk', fetch: fakeFetch(() => ({ status: 403 })).f });
    await expect(
      bad.synthesize({ text: 'x', language: 'en-IN', voice: 'priya' }),
    ).rejects.toMatchObject({ kind: 'auth' });
  });
});

const req = (
  customer: string,
  facts: Partial<VoiceBrainRequest['facts']> = {},
): VoiceBrainRequest => ({
  system: 'sys',
  context: 'ctx',
  transcript: [
    { from: 'agent', text: 'Hello' },
    { from: 'customer', text: customer },
  ],
  facts: {
    purpose: 'inbound',
    language: 'en',
    brand: 'Chai Co',
    agentName: 'Riya',
    orderNumber: '#1042',
    codOpen: false,
    pending: null,
    knowledge: [
      { title: 'Returns', content: 'Returns are free within 7 days. Write to us on WhatsApp.' },
    ],
    ...facts,
  },
});

describe('demo voice brain', () => {
  const b = new DemoVoiceBrain();
  it('answers from the knowledge base', async () => {
    const r = await b.respond(req('What is your returns policy?'));
    expect((r.output as { say: string }).say).toContain('Returns are free within 7 days.');
  });
  it('turns an address into update_address and cancel into cancel_cod', async () => {
    expect(
      (await b.respond(req('Flat 12, Shanti Apartments, MG Road, Pune 411001'))).output,
    ).toMatchObject({ action: 'update_address' });
    expect((await b.respond(req('cancel kar do', { codOpen: true }))).output).toMatchObject({
      action: 'cancel_cod',
    });
  });
  it('hands over on complaints', async () => {
    expect((await b.respond(req('the item arrived damaged'))).output).toMatchObject({
      action: 'handover',
    });
  });
});

describe('Anthropic voice brain', () => {
  function client(response: unknown, capture: { params?: Record<string, unknown> } = {}) {
    return {
      beta: {
        messages: {
          create: async (params: Record<string, unknown>) => {
            capture.params = params;
            if (response instanceof Error) throw response;
            return response;
          },
        },
      },
    } as never;
  }
  const ok = {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          say: 'Hi',
          language: 'en',
          action: 'none',
          address: '',
          reason: '',
          end_call: false,
        }),
      },
    ],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    },
  };
  it('sends cached system, structured output, fallback and the context as a system message', async () => {
    const cap: { params?: Record<string, unknown> } = {};
    const b = new AnthropicVoiceBrain({ client: client(ok, cap), model: 'claude-opus-5-5' });
    const r = await b.respond(req('hello'));
    expect(r.output).toMatchObject({ say: 'Hi' });
    expect(r.usage).toEqual({ input: 10, output: 5, cached: 100 });
    const p = cap.params!;
    expect(p.model).toBe('claude-opus-5-5');
    expect(p.fallbacks).toBe('default');
    expect(p.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect((p.output_config as { effort: string }).effort).toBe('low');
    expect((p.system as Array<{ cache_control: unknown }>)[0]!.cache_control).toEqual({
      type: 'ephemeral',
    });
    const msgs = p.messages as Array<{ role: string; content: string }>;
    expect(msgs[0]!.role).toBe('user'); // conversation starts with the customer
    expect(msgs.at(-1)!.role).toBe('system');
  });
  it('maps refusals and schema failures', async () => {
    await expect(
      new AnthropicVoiceBrain({ client: client({ ...ok, stop_reason: 'refusal' }) }).respond(
        req('x'),
      ),
    ).rejects.toMatchObject({ kind: 'refused' });
    await expect(
      new AnthropicVoiceBrain({
        client: client({ ...ok, stop_reason: 'schema_enforcement_failed' }),
      }).respond(req('x')),
    ).rejects.toBeInstanceOf(AiProviderError);
    await expect(
      new AnthropicVoiceBrain({ client: client(new Error('boom')) }).respond(req('x')),
    ).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
