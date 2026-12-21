import { wantsHuman } from '@nudgely/core/ai';
import type { AiReplyRequest, AiReplyResult, AiResponder } from '@nudgely/core/ports';

const STOPWORDS = new Set(
  'a an the is are was were do does did i you we my your our me it to of for in on at and or with this that can how what when where which kya hai ka ki ke se me mein ko'.split(
    ' ',
  ),
);
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));

/**
 * Stand-in for the model when no AI key is set (local setup, tests, demos). It answers from FAQ
 * entries by word overlap, reads the latest order for order questions, and hands everything else
 * to the team. Clearly simpler than the real assistant, but it exercises the same path.
 */
export class DemoResponder implements AiResponder {
  readonly name = 'demo';

  async reply(req: AiReplyRequest): Promise<AiReplyResult> {
    const last = [...req.history].reverse().find((t) => t.from === 'customer')?.text ?? '';
    const base = {
      model: 'demo',
      usage: { input: 0, output: 0, cached: 0 },
      remember: [] as string[],
    };
    const name = /Customer first name: ([^.\n]+)\./.exec(req.context)?.[1];
    const hi = name && name !== 'not known' ? `Hi ${name}! ` : 'Hi! ';
    if (wantsHuman(last))
      return { ...base, reply: '', handoff: true, handoffReason: 'asked for a person' };

    if (/\b(order|track|tracking|delivery|deliver|shipped|parcel|kab|kahan)\b/i.test(last)) {
      const order =
        /^- (#?\S+), placed ([^,]+), ₹(.+?), [^,]+, status: ([^,\n]+)(?:, courier: ([^,\n]+))?/m.exec(
          req.context,
        );
      if (order)
        return {
          ...base,
          reply: `${hi}Your order ${order[1]} placed on ${order[2]} is *${order[4]}*${order[5] ? ` with ${order[5]}` : ''}. Let me know if you need anything else.`,
          handoff: false,
          handoffReason: null,
        };
    }

    const asked = new Set(words(last));
    let best: { answer: string; score: number } | null = null;
    for (const m of (req.system + '\n' + req.context).matchAll(
      /^Q: (.+)\nA: ([\s\S]+?)(?=\n\n|\nQ: |$)/gm,
    )) {
      const score = words(m[1]!).filter((w) => asked.has(w)).length;
      if (score > (best?.score ?? 0)) best = { answer: m[2]!.trim(), score };
    }
    if (best && best.score >= 1)
      return { ...base, reply: `${hi}${best.answer}`, handoff: false, handoffReason: null };

    if (/^(hi|hello|hey|namaste|hii+)\b/i.test(last.trim()))
      return {
        ...base,
        reply: `${hi}How can I help you today?`,
        handoff: false,
        handoffReason: null,
      };

    return {
      ...base,
      reply: `${hi}Thanks for your message. I will check with the team and someone will reply here shortly.`,
      handoff: true,
      handoffReason: 'not covered by the store information',
    };
  }
}
