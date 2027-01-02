import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_AGENT_SETTINGS,
  VOICE_LANGUAGE_INFO,
  EMPTY_VOICE_STATE,
  OUTBOUND_BLOCK_TEXT,
  addressUsable,
  asksForPaymentDetails,
  buildVoiceSystemPrompt,
  containsPaymentDetails,
  customerIntent,
  decideByRules,
  decideFromModel,
  detectLanguage,
  inboundPickup,
  nextLanguage,
  openingLine,
  outboundBlock,
  parseVoiceAgentSettings,
  parseVoiceOutput,
  redactTranscript,
  summarizeVoiceCall,
  validateVoiceAgentSettings,
  voiceBillableSeconds,
  voiceChargeInr,
  voiceOutcome,
  type OutboundCheck,
  type TurnContext,
  type VoiceAgentSettings,
  type VoiceOrderFacts,
} from './voice-agent';

const S = (patch: Partial<VoiceAgentSettings> = {}): VoiceAgentSettings => ({
  ...structuredClone(DEFAULT_VOICE_AGENT_SETTINGS),
  enabled: true,
  ...patch,
});
const ORDER: VoiceOrderFacts = {
  id: '11111111-1111-4111-8111-111111111111',
  number: '#1042',
  total: '1,299 rupees',
  payment: 'cod',
  status: 'waiting for COD confirmation',
  codOpen: true,
  shipped: false,
};
// Tuesday 2026-12-29, 11:00 IST = 05:30 UTC
const TUE_11_IST = new Date('2026-12-29T05:30:00Z');
const TUE_22_IST = new Date('2026-12-29T16:30:00Z');
const SUN_11_IST = new Date('2026-12-27T05:30:00Z');

function ctx(patch: Partial<TurnContext> = {}): TurnContext {
  return {
    purpose: 'cod_confirmation',
    settings: S(),
    language: 'hinglish',
    order: ORDER,
    elapsedSeconds: 20,
    turns: 0,
    state: { ...EMPTY_VOICE_STATE, pending: { type: 'confirm_cod' } },
    ...patch,
  };
}

describe('settings', () => {
  it('accepts the defaults and round-trips', () => {
    const v = validateVoiceAgentSettings(S());
    expect(v.enabled).toBe(true);
    expect(parseVoiceAgentSettings(v)).toEqual(v);
  });
  it('falls back to defaults for junk', () => {
    expect(parseVoiceAgentSettings('nope')).toEqual(DEFAULT_VOICE_AGENT_SETTINGS);
    expect(parseVoiceAgentSettings({ maxCallSeconds: 99999 })).toEqual(
      DEFAULT_VOICE_AGENT_SETTINGS,
    );
  });
  it('rejects calling outside 09:00–21:00', () => {
    expect(() =>
      validateVoiceAgentSettings(
        S({ outbound: { days: ['MONDAY'], start: '08:00', end: '12:00' } }),
      ),
    ).toThrow(/9:00 and 21:00/);
  });
  it('rejects a script that asks for payment details', () => {
    expect(() =>
      validateVoiceAgentSettings(
        S({
          persona: { name: 'Riya', instructions: 'Ask the customer to share their OTP to verify.' },
        }),
      ),
    ).toThrow(/never takes payment/);
  });
  it('needs the main language among the allowed ones', () => {
    expect(() =>
      validateVoiceAgentSettings(
        S({ language: { default: 'ta', allowed: ['en'], autoSwitch: true } }),
      ),
    ).toThrow(/main language/);
  });
  it('caps call length', () => {
    expect(() => validateVoiceAgentSettings(S({ maxCallSeconds: 30 }))).toThrow(/Longest call/);
  });
});

describe('inbound pickup', () => {
  it('never when off', () => {
    expect(inboundPickup(S({ enabled: false }), { now: TUE_11_IST, ringingSeconds: 50 })).toBe(
      'never',
    );
    expect(
      inboundPickup(S({ inbound: { mode: 'off', ringSeconds: 20 } }), {
        now: TUE_11_IST,
        ringingSeconds: 50,
      }),
    ).toBe('never');
  });
  it('gives the team the first rings during hours', () => {
    expect(inboundPickup(S(), { now: TUE_11_IST, ringingSeconds: 5 })).toBe('wait');
    expect(inboundPickup(S(), { now: TUE_11_IST, ringingSeconds: 21 })).toBe('now');
  });
  it('answers at once when closed', () => {
    expect(inboundPickup(S(), { now: TUE_22_IST, ringingSeconds: 1 })).toBe('now');
    expect(inboundPickup(S(), { now: SUN_11_IST, ringingSeconds: 1 })).toBe('now');
  });
  it('outside_hours mode leaves open hours to the team', () => {
    const s = S({ inbound: { mode: 'outside_hours', ringSeconds: 20 } });
    expect(inboundPickup(s, { now: TUE_11_IST, ringingSeconds: 40 })).toBe('never');
    expect(inboundPickup(s, { now: TUE_22_IST, ringingSeconds: 0 })).toBe('now');
  });
});

describe('outbound rules', () => {
  const base = (patch: Partial<OutboundCheck> = {}): OutboundCheck => ({
    settings: S({
      purposes: {
        ...DEFAULT_VOICE_AGENT_SETTINGS.purposes,
        cod_confirmation: { enabled: true, waitHours: 4 },
        abandoned_cart: { enabled: true, waitHours: 2 },
      },
    }),
    purpose: 'cod_confirmation',
    now: TUE_11_IST,
    callingOn: true,
    standing: 'ok',
    walletOk: true,
    quietHours: { start: '21:00', end: '09:00' },
    todayCount: 0,
    attemptsSoFar: 0,
    phone: '+919800000001',
    contactLive: true,
    transactionalOptedOut: false,
    permission: { status: 'temporary', source: 'reply' },
    marketingConsent: 'granted',
    heldOut: false,
    liveCall: false,
    stillRelevant: true,
    ...patch,
  });
  it('allows a normal COD call', () => expect(outboundBlock(base())).toBeNull());
  it('needs call permission', () =>
    expect(outboundBlock(base({ permission: { status: 'no_permission', source: null } }))).toBe(
      'no_permission',
    ));
  it('respects opt-out', () =>
    expect(outboundBlock(base({ transactionalOptedOut: true }))).toBe('opted_out'));
  it('respects calling hours', () =>
    expect(outboundBlock(base({ now: TUE_22_IST }))).toBe('outside_hours'));
  it('respects the daily cap and attempts', () => {
    expect(outboundBlock(base({ todayCount: 100 }))).toBe('daily_cap');
    expect(outboundBlock(base({ attemptsSoFar: 2 }))).toBe('attempts_used');
  });
  it('the daily cap counts placed calls only and is labelled that way', () => {
    expect(outboundBlock(base({ todayCount: 99 }))).toBeNull();
    expect(OUTBOUND_BLOCK_TEXT.daily_cap).toMatch(/calls the agent places/);
    expect(() =>
      validateVoiceAgentSettings({ ...DEFAULT_VOICE_AGENT_SETTINGS, dailyCap: 0 }),
    ).toThrow(/Calls the agent places per day/);
  });
  it('answering a customer never depends on the daily cap', () => {
    // inboundPickup takes no call count at all: only on/off, team hours and ring time matter.
    const s = S({ enabled: true, dailyCap: 1, inbound: { mode: 'always', ringSeconds: 20 } });
    expect(inboundPickup(s, { now: TUE_22_IST, ringingSeconds: 0 })).toBe('now');
  });
  it('billing pause stops all calls; marketing pause only cart calls', () => {
    expect(outboundBlock(base({ standing: 'paused' }))).toBe('billing_paused');
    expect(outboundBlock(base({ standing: 'marketing_paused' }))).toBeNull();
    expect(outboundBlock(base({ purpose: 'abandoned_cart', standing: 'marketing_paused' }))).toBe(
      'marketing_paused',
    );
  });
  it('cart calls need the customer’s own opt-in, consent and no hold-out', () => {
    const cart = (p: Partial<OutboundCheck>) =>
      outboundBlock(base({ purpose: 'abandoned_cart', ...p }));
    expect(cart({})).toBeNull();
    expect(cart({ permission: { status: 'temporary', source: 'call' } })).toBe('no_call_optin');
    expect(cart({ marketingConsent: 'unknown' })).toBe('no_marketing_consent');
    expect(cart({ heldOut: true })).toBe('held_out');
  });
  it('purpose must be on', () =>
    expect(outboundBlock(base({ purpose: 'address_check' }))).toBe('purpose_off'));
});

describe('language', () => {
  it('detects scripts and Hinglish', () => {
    expect(detectLanguage('मेरा ऑर्डर कब आएगा')).toBe('hi');
    expect(detectLanguage('mera order kab aayega bhai')).toBe('hinglish');
    expect(detectLanguage('When will my order arrive?')).toBe('en');
    expect(detectLanguage('என் ஆர்டர் எங்கே')).toBe('ta');
  });
  it('switches only to allowed languages and ignores a bare ok', () => {
    const s = S();
    expect(nextLanguage(s, 'en', 'mera order kab aayega')).toBe('hinglish');
    expect(nextLanguage(s, 'hinglish', 'ok')).toBe('hinglish');
    expect(nextLanguage(s, 'en', 'என் ஆர்டர் எங்கே')).toBe('en');
  });
});

describe('intent', () => {
  it.each([
    ['Haan ji, confirm kar do', 'yes'],
    ['yes please', 'yes'],
    ['हाँ', 'yes'],
    ['nahi', 'no'],
    ['No thanks', 'no'],
    ['cancel kar do', 'cancel'],
    ['cancel mat karo', 'no'],
    ['mujhe kisi insaan se baat karni hai', 'human'],
    ['can you repeat that', 'repeat'],
    ['main busy hoon, baad mein', 'busy'],
  ])('%s → %s', (text, want) => expect(customerIntent(text)).toBe(want));
});

describe('payment guardrails', () => {
  it('spots card numbers, OTPs and PINs', () => {
    expect(containsPaymentDetails('my card is 4111 1111 1111 1111')).toBe(true);
    expect(containsPaymentDetails('OTP hai 482913')).toBe(true);
    expect(containsPaymentDetails('UPI PIN 1234')).toBe(true);
    expect(containsPaymentDetails('pincode 411001, flat 12')).toBe(false);
  });
  it('spots the agent asking for them', () => {
    expect(asksForPaymentDetails('Please tell me your card number')).toBe(true);
    expect(asksForPaymentDetails('OTP bata dijiye')).toBe(true);
    expect(asksForPaymentDetails('You can pay cash on delivery.')).toBe(false);
  });
  it('removes long numbers from transcripts', () => {
    expect(redactTranscript('call me on 98765 43210, pincode 411001')).toBe(
      'call me on [number removed], pincode 411001',
    );
  });
});

describe('fixed lines', () => {
  it('the AI disclosure comes first, with recording when on', () => {
    const f = {
      brand: 'Chai Co',
      agentName: 'Riya',
      firstName: 'Asha',
      orderNumber: '#1042',
      orderTotal: '1,299 rupees',
      issue: null,
      recording: true,
    };
    const en = openingLine('en', 'cod_confirmation', f);
    expect(en.startsWith('This call is handled by an AI assistant and may be recorded.')).toBe(
      true,
    );
    expect(en).toContain('#1042');
    expect(openingLine('hinglish', 'inbound', { ...f, recording: false })).toMatch(
      /^Yeh call ek AI assistant handle kar raha hai\./,
    );
    expect(openingLine('hi', 'inbound', f)).toMatch(/^यह कॉल एक AI सहायक/);
    // Other languages use English fixed lines.
    expect(openingLine('ta', 'inbound', f)).toMatch(/^This call is handled by an AI assistant/);
  });
});

describe('turns: rules', () => {
  it('confirms a COD order on a clear yes', () => {
    const d = decideByRules(ctx(), 'Haan ji, confirm kar do')!;
    expect(d.execute).toMatchObject({ type: 'confirm_cod', orderId: ORDER.id });
    expect(d.end).toBe(true);
    expect(d.state.pending).toBeNull();
  });
  it('a no to confirm asks about cancelling, then cancels on yes', () => {
    const d1 = decideByRules(ctx({ language: 'en' }), 'no')!;
    expect(d1.execute).toBeNull();
    expect(d1.state.pending).toEqual({ type: 'cancel_cod' });
    expect(d1.say).toMatch(/cancel order #1042/);
    const d2 = decideByRules(ctx({ language: 'en', state: d1.state, turns: 1 }), 'yes')!;
    expect(d2.execute?.type).toBe('cancel_cod');
  });
  it('will not cancel a shipped order', () => {
    const d = decideByRules(ctx({ order: { ...ORDER, shipped: true } }), 'cancel kar do')!;
    expect(d.execute).toBeNull();
    expect(d.handover).not.toBeNull();
  });
  it('refuses payment details and hands over on the second try', () => {
    const d1 = decideByRules(
      ctx({ language: 'en', state: EMPTY_VOICE_STATE, purpose: 'inbound' }),
      'my card is 4111 1111 1111 1111',
    )!;
    expect(d1.heard).toBe('[payment details removed]');
    expect(d1.say).toMatch(/don’t share card numbers/);
    expect(d1.end).toBe(false);
    const d2 = decideByRules(
      ctx({ language: 'en', state: d1.state, purpose: 'inbound' }),
      'OTP is 123456',
    )!;
    expect(d2.handover).not.toBeNull();
    expect(d2.end).toBe(true);
  });
  it('hands over when asked for a person', () => {
    const d = decideByRules(ctx(), 'mujhe kisi insaan se baat karni hai')!;
    expect(d.handover?.reason).toMatch(/person/);
    expect(d.end).toBe(true);
  });
  it('wraps up at the time limit', () => {
    const d = decideByRules(ctx({ elapsedSeconds: 240 }), 'acha')!;
    expect(d.end).toBe(true);
    expect(d.handover).not.toBeNull(); // a decision was still open
  });
  it('leaves open questions to the model', () => {
    expect(
      decideByRules(
        ctx({ state: EMPTY_VOICE_STATE, purpose: 'inbound' }),
        'what is your return policy',
      ),
    ).toBeNull();
  });
});

describe('turns: model output', () => {
  const out = (o: Record<string, unknown>) =>
    parseVoiceOutput({
      say: '',
      language: 'en',
      action: 'none',
      address: '',
      reason: '',
      end_call: false,
      ...o,
    });
  it('never acts on the model’s word: a confirm becomes a question', () => {
    const d = decideFromModel(
      ctx({ state: EMPTY_VOICE_STATE }),
      'ok send it',
      out({ action: 'confirm_cod' }),
    );
    expect(d.execute).toBeNull();
    expect(d.state.pending).toEqual({ type: 'confirm_cod' });
  });
  it('reads back an address before saving it', () => {
    const address = 'Flat 12, Shanti Apartments, MG Road, Pune 411001';
    const d = decideFromModel(
      ctx({ purpose: 'address_check', state: EMPTY_VOICE_STATE }),
      address,
      out({ action: 'update_address', address }),
    );
    expect(d.state.pending).toEqual({ type: 'update_address', address });
    expect(d.say).toContain(address);
    const d2 = decideByRules(
      ctx({ purpose: 'address_check', state: d.state, turns: 1, language: 'en' }),
      'yes correct',
    )!;
    expect(d2.execute).toMatchObject({ type: 'update_address', address });
  });
  it('asks again for an address without a pincode', () => {
    expect(addressUsable('MG Road Pune')).toBe(false);
    const d = decideFromModel(
      ctx({ purpose: 'address_check', state: EMPTY_VOICE_STATE }),
      'MG road',
      out({ action: 'update_address', address: 'MG road' }),
    );
    expect(d.state.pending).toBeNull();
  });
  it('replaces a reply that asks for payment details', () => {
    const d = decideFromModel(
      ctx({ state: EMPTY_VOICE_STATE, purpose: 'inbound', language: 'en' }),
      'how to pay',
      out({ say: 'Please tell me your card number and CVV.' }),
    );
    expect(d.by).toBe('guard');
    expect(d.say).toMatch(/can’t take payments/);
  });
  it('hands over politely when the model fails', () => {
    const d = decideFromModel(ctx(), 'hello', null);
    expect(d.handover).not.toBeNull();
    expect(d.end).toBe(true);
  });
  it('hands over after three unclear turns', () => {
    let state = EMPTY_VOICE_STATE;
    let d;
    for (let i = 0; i < 3; i++) {
      d = decideFromModel(
        ctx({ state, purpose: 'inbound' }),
        'hmm',
        out({ say: '', action: 'none' }) ?? {
          say: '',
          language: 'en',
          action: 'none',
          address: '',
          reason: '',
          endCall: false,
        },
      );
      state = d.state;
    }
    expect(d!.handover).not.toBeNull();
  });
  it('rejects malformed output', () => {
    expect(parseVoiceOutput({ say: 3 })).toBeNull();
    expect(parseVoiceOutput({ say: '**Hi** https://x.y 😀', end_call: false })!.say).toBe('Hi');
  });
});

describe('prompt, outcome, summary, billing', () => {
  it('the system prompt carries the rules and knowledge', () => {
    const p = buildVoiceSystemPrompt({
      brand: 'Chai Co',
      settings: S(),
      knowledge: [{ title: 'Returns', content: '7 days' }],
    });
    expect(p).toContain('Never ask for, accept, repeat or write down card numbers');
    expect(p).toContain('## Returns');
  });
  it('outcome: the strongest result wins', () => {
    expect(
      voiceOutcome({
        done: ['confirm_cod', 'handover'],
        handover: true,
        answered: true,
        customerTurns: 2,
      }),
    ).toBe('confirmed');
    expect(
      voiceOutcome({ done: ['handover'], handover: true, answered: true, customerTurns: 1 }),
    ).toBe('handover');
    expect(voiceOutcome({ done: [], handover: false, answered: false, customerTurns: 0 })).toBe(
      'no_answer',
    );
  });
  it('summary is one plain line', () => {
    expect(
      summarizeVoiceCall({
        purpose: 'cod_confirmation',
        outcome: 'confirmed',
        language: 'hinglish',
        durationSeconds: 75,
        orderNumber: '#1042',
        handoverReason: null,
        customerTurns: 1,
      }),
    ).toBe('AI voice call (COD confirmation, Hinglish, 1:15): the customer confirmed order #1042.');
  });
  it('bills 6-second pulses', () => {
    expect(voiceBillableSeconds(0)).toBe(0);
    expect(voiceBillableSeconds(61)).toBe(66);
    expect(voiceChargeInr(60, 6)).toBe(6);
    expect(voiceChargeInr(61, 6)).toBe(6.6);
  });
});

describe('recording announcement language', () => {
  // Meta's supported announcement languages; the purpose text we send is en, hi or hinglish only.
  const META = ['en', 'en_US', 'en_AU', 'en_CA', 'en_GB', 'en_IN', 'en_NZ', 'hi', 'kn', 'te'];
  it('uses a locale Meta supports that matches the language of our purpose text', () => {
    for (const [lang, info] of Object.entries(VOICE_LANGUAGE_INFO)) {
      expect(META).toContain(info.recordingLocale);
      const purposeLang = lang === 'hi' || lang === 'hinglish' ? 'hi' : 'en';
      expect(info.recordingLocale.startsWith(purposeLang)).toBe(true);
    }
  });
});
