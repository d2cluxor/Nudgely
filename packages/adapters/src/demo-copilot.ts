import { readField, readSection, demoFixText, demoShortenText } from '@nudgely/core/ai-copilot';
import { demoClassify } from '@nudgely/core/conversation-insights';
import { demoTemplateCheck } from '@nudgely/core/campaign-score';
import type { AiCopilot, CopilotRequest, CopilotResult } from '@nudgely/core/ports';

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

/** Marks text as "translated" to a language, deterministically (no model). */
export const demoTranslate = (text: string, lang: string) =>
  lang === 'en' && !/^\[[a-z]+\] /.test(text)
    ? `[en] ${text}`
    : `[${lang}] ${text.replace(/^\[[a-z]+\] /, '')}`;

/**
 * Stand-in for the model when no AI key is set (local setup, tests, demos). Every answer is
 * deterministic: drafts come from the FAQ entry that best matches the customer's last message
 * (or their latest order), translations are the text tagged with the language code, summaries
 * list what the customer said, and labels come from keyword rules.
 */
export class DemoCopilot implements AiCopilot {
  readonly name = 'demo';

  async run(req: CopilotRequest): Promise<CopilotResult> {
    return { output: this.answer(req), model: 'demo', usage: { input: 0, output: 0, cached: 0 } };
  }

  private answer(req: CopilotRequest): Record<string, unknown> {
    const lang = /\(([a-z]+)\)$/.exec(readField(req.input, 'Language') ?? '')?.[1] ?? 'en';
    const convo = (readSection(req.input, 'conversation') ?? '').split('\n');
    const customer = convo.filter((l) => l.startsWith('Customer: ')).map((l) => l.slice(10));
    const name = readField(req.input, 'Customer first name');
    const hi = name && name !== 'not known' ? `Hi ${name}! ` : 'Hi! ';
    switch (req.task) {
      case 'draft': {
        const last = customer.at(-1) ?? '';
        const tone = /\((\w+)\)$/.exec(readField(req.input, 'Tone') ?? '')?.[1] ?? 'friendly';
        let body =
          'Thanks for your message. Let me check this with the team and get back to you here shortly.';
        const order = /^- (#?\S+), placed ([^,]+), [^,]+, [^,]+, status: ([^,\n]+)/m.exec(
          readSection(req.input, 'orders') ?? '',
        );
        const asked = new Set(words(last));
        let best: { answer: string; score: number } | null = null;
        for (const m of (readSection(req.input, 'store_information') ?? '').matchAll(
          /^Q: (.+)\nA: ([\s\S]+?)(?=\n\n|\nQ: |$)/gm,
        )) {
          const score = words(m[1]!).filter((w) => asked.has(w)).length;
          if (score > (best?.score ?? 0)) best = { answer: m[2]!.trim(), score };
        }
        if (/\b(order|track|delivery|shipped|parcel|kab|kahan)\b/i.test(last) && order)
          body = `Your order ${order[1]} placed on ${order[2]} is ${order[3]}.`;
        else if (best) body = best.answer;
        const prefix = tone === 'apologetic' ? 'Sorry for the trouble. ' : '';
        const text = tone === 'short' ? `${prefix}${body}` : `${hi}${prefix}${body}`;
        return { reply: lang === 'en' ? text : demoTranslate(text, lang) };
      }
      case 'summarise': {
        const orders = (readSection(req.input, 'orders') ?? '').split('\n')[0] ?? '';
        const lines = [
          `- ${name && name !== 'not known' ? name : 'The customer'} sent ${customer.length} message${customer.length === 1 ? '' : 's'}.`,
          ...(customer.length ? [`- Latest: "${customer.at(-1)!.slice(0, 120)}"`] : []),
          `- Orders: ${orders.replace(/^- /, '') || 'none found'}`,
          ...(readField(req.input, 'Handed over because')
            ? [`- Handed over because: ${readField(req.input, 'Handed over because')}`]
            : []),
          'Next step: reply to the customer in this chat.',
        ];
        return { summary: lines.join('\n') };
      }
      case 'translate': {
        const texts = (readSection(req.input, 'texts') ?? '')
          .split('\n')
          .map((l) => l.replace(/^\d+\. /, ''));
        return { translations: texts.filter(Boolean).map((t) => demoTranslate(t, lang)) };
      }
      case 'improve': {
        const draft = readSection(req.input, 'draft') ?? '';
        return {
          text:
            readField(req.input, 'Mode') === 'shorten'
              ? demoShortenText(draft)
              : demoFixText(draft),
        };
      }
      case 'classify':
        return demoClassify(req.input);
      case 'template_check':
        return demoTemplateCheck(req.input);
    }
  }
}
