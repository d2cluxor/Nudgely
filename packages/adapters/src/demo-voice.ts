import {
  addressUsable,
  customerIntent,
  detectLanguage,
  type VoiceLanguage,
} from '@nudgely/core/voice-agent';
import type { VoiceBrain, VoiceBrainRequest, VoiceBrainResult } from '@nudgely/core/ports';

const STOP = new Set(
  'a an the is are was do does i you my your me it to of for in on and or what when where how can kya hai ka ki ke se mein ko mera meri'.split(
    ' ',
  ),
);
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));

const REPLY: Record<'en' | 'hi' | 'hinglish', { help: string; dunno: string; bye: string }> = {
  en: {
    help: 'Is there anything else I can help you with?',
    dunno: 'I don’t have that information. I’ll ask our team to get back to you.',
    bye: 'Thank you for calling. Have a nice day!',
  },
  hi: {
    help: 'क्या मैं किसी और चीज़ में मदद कर सकती हूँ?',
    dunno: 'यह जानकारी मेरे पास नहीं है। मैं टीम से आपको जवाब दिलवाती हूँ।',
    bye: 'कॉल करने के लिए धन्यवाद। आपका दिन शुभ हो!',
  },
  hinglish: {
    help: 'Kya main kisi aur cheez mein madad kar sakti hoon?',
    dunno: 'Yeh jaankari mere paas nahi hai. Main team se aapko jawab dilwati hoon.',
    bye: 'Call karne ke liye dhanyavaad. Aapka din achha ho!',
  },
};

/**
 * Stand-in for the model when no AI key is set (local setup, tests, the sandbox test call). Every
 * answer is deterministic: an address with a pincode becomes update_address; "confirm" / "cancel"
 * become those actions on a COD order; "try again" on a delivery call asks for another try; a
 * question is answered from the best-matching knowledge entry; "bye" ends the call.
 */
export class DemoVoiceBrain implements VoiceBrain {
  readonly name = 'demo';

  async respond(req: VoiceBrainRequest): Promise<VoiceBrainResult> {
    return { output: this.answer(req), model: 'demo', usage: { input: 0, output: 0, cached: 0 } };
  }

  private answer(req: VoiceBrainRequest) {
    const last = [...req.transcript].reverse().find((t) => t.from === 'customer')?.text ?? '';
    const heard = detectLanguage(last);
    const lang: VoiceLanguage = (['en', 'hi', 'hinglish'] as string[]).includes(heard)
      ? heard
      : (req.facts.language as VoiceLanguage);
    const R = REPLY[lang === 'hi' || lang === 'hinglish' ? lang : 'en'];
    const out = (
      o: Partial<{
        say: string;
        action: string;
        address: string;
        reason: string;
        end_call: boolean;
      }>,
    ) => ({
      say: o.say ?? '',
      language: lang,
      action: o.action ?? 'none',
      address: o.address ?? '',
      reason: o.reason ?? '',
      end_call: o.end_call ?? false,
    });
    const t = last.toLowerCase();
    if (/\b(bye|goodbye|that'?s all|nothing else|thanks,? bye|bas)\b|धन्यवाद|बस/.test(t))
      return out({ say: R.bye, end_call: true });
    if (addressUsable(last))
      return out({ say: '', action: 'update_address', address: last.trim() });
    const intent = customerIntent(last);
    if (req.facts.codOpen && intent === 'cancel') return out({ action: 'cancel_cod' });
    if (req.facts.codOpen && (intent === 'yes' || /\bconfirm\b/.test(t)))
      return out({ action: 'confirm_cod' });
    if (
      req.facts.purpose === 'delivery_failed' &&
      /\b(again|dobara|try|resend|bhej)\b|फिर से|दोबारा/.test(t)
    )
      return out({ action: 'request_reattempt' });
    if (/\b(refund|return|complaint|damaged|broken|wrong item)\b|शिकायत|रिफंड/.test(t))
      return out({ say: '', action: 'handover', reason: 'refund or complaint' });
    const q = new Set(words(last));
    let best: { score: number; content: string } | null = null;
    for (const k of req.facts.knowledge) {
      const score = words(`${k.title} ${k.content}`).filter((w) => q.has(w)).length;
      if (score > 0 && (!best || score > best.score)) best = { score, content: k.content };
    }
    if (best) {
      const first = best.content
        .split(/(?<=[.!?।])\s+/)
        .slice(0, 2)
        .join(' ');
      return out({ say: `${first} ${R.help}` });
    }
    if (q.size >= 2)
      return out({
        say: R.dunno,
        action: 'handover',
        reason: 'question not in the knowledge base',
      });
    return out({ say: R.help });
  }
}
