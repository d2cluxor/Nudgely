/**
 * AI replies on WhatsApp: prompt assembly, output checks and the rules around when the assistant
 * answers. Framework-free; the worker gathers the data and calls an AiResponder (ports/ai.ts).
 *
 * The system prompt holds what is stable for a workspace (persona, rules, knowledge base, product
 * list) in a fixed order so the provider can cache it; everything about one customer goes in the
 * per-message context instead.
 */
import type { AiTurn } from './ports/ai';

export const AI_TONES = ['friendly', 'professional', 'playful'] as const;
export type AiTone = (typeof AI_TONES)[number];
export const KNOWLEDGE_KINDS = ['faq', 'policy', 'doc'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];

export const AI_LIMITS = {
  /** Knowledge kept in the cached system prompt; the rest is found by search per message. */
  systemKnowledgeChars: 60_000,
  entryChars: 20_000,
  titleChars: 200,
  instructionsChars: 4_000,
  historyTurns: 20,
  memories: 30,
  factChars: 300,
  newFactsPerReply: 5,
  replyChars: 1_000,
  products: 60,
  /** Wait this long after a message before answering, so a burst gets one reply. */
  debounceMs: 8_000,
  /** An agent replied this recently: the assistant stays quiet. */
  humanActiveMinutes: 30,
  /** After a hand-off the assistant stays quiet in that chat this long (agents can resume it). */
  handoffPauseHours: 24,
} as const;

export interface AiSettings {
  enabled: boolean;
  assistantName: string;
  tone: AiTone;
  instructions: string;
  handoffMessage: string;
  includeProducts: boolean;
  dailyCap: number;
  perContactDailyCap: number;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: false,
  assistantName: 'Assistant',
  tone: 'friendly',
  instructions: '',
  handoffMessage: '',
  includeProducts: true,
  dailyCap: 500,
  perContactDailyCap: 20,
};

export const DEFAULT_HANDOFF_MESSAGE =
  'Thanks for your message! I am passing this to our team, and someone will reply here shortly.';

export interface KnowledgeItem {
  kind: KnowledgeKind;
  title: string;
  content: string;
}
export interface ProductLine {
  title: string;
  price?: string | null;
  url?: string | null;
}
export interface OrderLine {
  name: string;
  placedAt: Date;
  total: string;
  payment: string;
  status: string;
  tracking?: string | null;
  courier?: string | null;
}

export function settingsProblems(s: AiSettings): string[] {
  const out: string[] = [];
  if (!s.assistantName.trim() || [...s.assistantName].length > 40)
    out.push('Give the assistant a name of up to 40 characters.');
  if (!AI_TONES.includes(s.tone)) out.push('Choose a tone.');
  if ([...s.instructions].length > AI_LIMITS.instructionsChars)
    out.push(`Instructions can be up to ${AI_LIMITS.instructionsChars} characters.`);
  if ([...s.handoffMessage].length > 500)
    out.push('The hand-off message can be up to 500 characters.');
  if (!(s.dailyCap >= 1 && s.dailyCap <= 100_000)) out.push('Daily limit must be 1–100,000.');
  if (!(s.perContactDailyCap >= 1 && s.perContactDailyCap <= 200))
    out.push('Replies per customer per day must be 1–200.');
  return out;
}

export function knowledgeProblems(k: KnowledgeItem): string[] {
  const out: string[] = [];
  if (!KNOWLEDGE_KINDS.includes(k.kind)) out.push('Choose a type.');
  if (!k.title.trim()) out.push('Add a title or question.');
  else if ([...k.title].length > AI_LIMITS.titleChars) out.push('The title is too long.');
  if (!k.content.trim()) out.push('Add the answer or text.');
  else if ([...k.content].length > AI_LIMITS.entryChars)
    out.push(`Text can be up to ${AI_LIMITS.entryChars.toLocaleString('en-IN')} characters.`);
  return out;
}

const TONE_TEXT: Record<AiTone, string> = {
  friendly: 'warm, friendly and helpful, like a caring shop assistant',
  professional: 'polite, clear and professional',
  playful: 'cheerful and light-hearted, with the occasional emoji, while staying helpful',
};

const KIND_TITLE: Record<KnowledgeKind, string> = {
  policy: 'Store policies',
  faq: 'Frequently asked questions',
  doc: 'Other information',
};

/** Knowledge in a stable order (policies, FAQs, documents; then by title) for prompt caching. */
export function orderKnowledge(items: KnowledgeItem[]): KnowledgeItem[] {
  const rank: Record<KnowledgeKind, number> = { policy: 0, faq: 1, doc: 2 };
  return [...items].sort(
    (a, b) => rank[a.kind] - rank[b.kind] || a.title.localeCompare(b.title, 'en'),
  );
}

/** Split knowledge into what fits the cached prompt and what is left for per-message search. */
export function splitKnowledge(items: KnowledgeItem[], budget = AI_LIMITS.systemKnowledgeChars) {
  const inPrompt: KnowledgeItem[] = [];
  const overflow: KnowledgeItem[] = [];
  let used = 0;
  for (const k of orderKnowledge(items)) {
    const size = k.title.length + k.content.length + 8;
    if (used + size <= budget) {
      inPrompt.push(k);
      used += size;
    } else overflow.push(k);
  }
  return { inPrompt, overflow };
}

function knowledgeText(items: KnowledgeItem[]): string {
  const parts: string[] = [];
  for (const kind of ['policy', 'faq', 'doc'] as const) {
    const list = items.filter((k) => k.kind === kind);
    if (!list.length) continue;
    parts.push(`## ${KIND_TITLE[kind]}`);
    for (const k of list)
      parts.push(
        // An FAQ entry is either one question (the title) and its answer, or a set of Q:/A: pairs.
        kind === 'faq' && !/^Q:/m.test(k.content)
          ? `Q: ${k.title}\nA: ${k.content}`
          : `### ${k.title}\n${k.content}`,
      );
  }
  return parts.join('\n\n');
}

export function buildSystemPrompt(input: {
  brand: string;
  settings: AiSettings;
  knowledge: KnowledgeItem[];
  products: ProductLine[];
}): string {
  const { brand, settings } = input;
  const products = settings.includeProducts ? input.products.slice(0, AI_LIMITS.products) : [];
  const lines = [
    `You are ${settings.assistantName}, the WhatsApp assistant for ${brand}, an Indian online store. You reply to customers in a WhatsApp chat on the store's behalf.`,
    '',
    '# How to reply',
    `- Tone: ${TONE_TEXT[settings.tone]}.`,
    '- Write like a person on WhatsApp: short (usually 1–4 sentences), plain text, no headings or tables. Use *bold* sparingly. Use at most one emoji, and only if it fits the tone.',
    '- Reply in the language the customer writes in: English, Hindi, or Hinglish (Hindi in Latin letters). Match their script.',
    "- Use the customer's first name now and then when it is known, not in every message.",
    '- Answer only what you can support from the store information below or the customer context you are given. If something is not covered, say you will check with the team, and hand the chat over.',
    '- Never invent prices, discounts, coupon codes, delivery dates, stock levels or policies. Never promise a refund, replacement or compensation; explain the policy and hand over when the customer wants one.',
    '- For order questions use the orders in the customer context. If the order is not there, ask for the order number once; if it is still not found, hand over.',
    '- Do not ask for card numbers, UPI PINs, OTPs or passwords, and tell the customer never to share them.',
    '- Do not send marketing or upsell unless the customer asks for product suggestions.',
    '',
    '# When to hand the chat to the team',
    'Set handoff to true (and explain why in handoff_reason, in a few words) when:',
    '- the customer asks for a person, a call, or a manager;',
    '- they are upset, complaining, or threatening a bad review, chargeback or legal action;',
    '- they want a refund, return, exchange, cancellation or address change that needs someone to act;',
    '- there is a payment problem (charged twice, money deducted but no order);',
    '- you are not sure of the answer from the information you have;',
    '- the message is about something unrelated to the store or is inappropriate.',
    'When you hand over, still write a short, kind reply saying a team member will reply in this chat soon, unless the team should reply first (then leave reply empty).',
    '',
    '# Remembering the customer',
    'In "remember", list up to 5 short new facts worth knowing next time (preferences, sizes, skin type, language, occasions, problems they had). Do not repeat facts already in the customer context. Never store phone numbers, addresses, emails, payment details or health conditions beyond what they shared for product choice. Leave it empty if there is nothing new.',
  ];
  if (settings.instructions.trim())
    lines.push('', "# The store's own instructions", settings.instructions.trim());
  const kb = knowledgeText(orderKnowledge(input.knowledge));
  lines.push('', '# Store information', kb || 'No store information has been added yet.');
  if (products.length) {
    lines.push('', '# Products (name — price — link)');
    for (const p of products)
      lines.push(`- ${p.title}${p.price ? ` — ₹${p.price}` : ''}${p.url ? ` — ${p.url}` : ''}`);
  }
  return lines.join('\n');
}

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

export function buildContext(input: {
  firstName: string | null;
  memories: string[];
  orders: OrderLine[];
  moreKnowledge: KnowledgeItem[];
  now: Date;
}): string {
  const out = [`Today is ${dateFmt.format(input.now)} (India time).`];
  out.push(`Customer first name: ${input.firstName?.trim() || 'not known'}.`);
  if (input.memories.length) {
    out.push('', 'What we know about this customer:');
    for (const m of input.memories.slice(-AI_LIMITS.memories)) out.push(`- ${m}`);
  }
  if (input.orders.length) {
    out.push('', 'Their recent orders (newest first):');
    for (const o of input.orders)
      out.push(
        `- ${o.name}, placed ${dateFmt.format(o.placedAt)}, ₹${o.total}, ${o.payment}, status: ${o.status}` +
          (o.courier ? `, courier: ${o.courier}` : '') +
          (o.tracking ? `, tracking: ${o.tracking}` : ''),
      );
  } else out.push('', 'No orders found for this customer.');
  if (input.moreKnowledge.length)
    out.push('', 'More store information that may help:', knowledgeText(input.moreKnowledge));
  return out.join('\n');
}

/** Chat turns as alternating messages, starting and ending with the customer. */
export function historyToMessages(
  history: AiTurn[],
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const t of history.slice(-AI_LIMITS.historyTurns)) {
    const role = t.from === 'customer' ? 'user' : 'assistant';
    const text = t.text.trim();
    if (!text) continue;
    const last = out.at(-1);
    if (last?.role === role) last.content += `\n${text}`;
    else out.push({ role, content: text });
  }
  while (out[0]?.role === 'assistant') out.shift();
  while (out.at(-1)?.role === 'assistant') out.pop();
  return out;
}

/** JSON schema of the model's answer (structured output). */
export const AI_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'The WhatsApp reply to send; empty to send nothing.' },
    handoff: { type: 'boolean', description: 'True to hand this chat to the human team.' },
    handoff_reason: { type: 'string', description: 'Why, in a few words; empty if no hand-off.' },
    remember: {
      type: 'array',
      items: { type: 'string' },
      description: 'New short facts about the customer worth remembering.',
    },
  },
  required: ['reply', 'handoff', 'handoff_reason', 'remember'],
  additionalProperties: false,
} as const;

const PII_RE =
  /(\+?\d[\d\s-]{8,}\d)|([\w.+-]+@[\w-]+\.[\w.]+)|\b(upi|pin|otp|password|cvv|card number)\b/i;

/** Validate and tidy the model's answer; null when it is not usable. */
export function parseAiOutput(raw: unknown): {
  reply: string;
  handoff: boolean;
  handoffReason: string | null;
  remember: string[];
} | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.reply !== 'string' || typeof o.handoff !== 'boolean') return null;
  const reply = [...o.reply.trim()].slice(0, AI_LIMITS.replyChars).join('');
  const reason = typeof o.handoff_reason === 'string' ? o.handoff_reason.trim().slice(0, 200) : '';
  const remember = Array.isArray(o.remember)
    ? o.remember
        .filter((f): f is string => typeof f === 'string')
        .map((f) => f.trim().replace(/\s+/g, ' '))
        .filter((f) => f.length >= 3 && f.length <= AI_LIMITS.factChars && !PII_RE.test(f))
        .slice(0, AI_LIMITS.newFactsPerReply)
    : [];
  if (!reply && !o.handoff) return null;
  return {
    reply,
    handoff: o.handoff,
    handoffReason: o.handoff ? reason || 'needs a person' : null,
    remember,
  };
}

/** New facts that are not already known (case-insensitive). */
export function newFacts(facts: string[], known: string[]): string[] {
  const seen = new Set(known.map((k) => k.toLowerCase()));
  const out: string[] = [];
  for (const f of facts) {
    const key = f.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

const HUMAN_RE =
  /\b(talk|speak|chat|connect)\s+(to|with)\s+(a\s+|an\s+|some\s*one|your\s+)?(human|person|agent|executive|representative|manager|team|real person|someone)\b|\b(human|real person|customer care|call me|call back|callback)\b|\b(insaan|aadmi)\s+se\s+baat\b|\bbaat\s+karni\s+hai\b|इंसान|कस्टमर केयर|बात करनी है/i;

/** The customer plainly asks for a person: hand over without asking the model. */
export function wantsHuman(text: string): boolean {
  return HUMAN_RE.test(text);
}

/** Rough cost in USD for reporting (per million tokens: input, output, cache read). */
export function estimateAiCostUsd(
  usage: { input: number; output: number; cached: number },
  price = { input: 4, output: 20, cached: 0.2 },
): number {
  return (
    (usage.input * price.input + usage.output * price.output + usage.cached * price.cached) / 1e6
  );
}
