import { validateForm, type FormDefinition, type FormValue } from './flows';
import type { InteractiveMessage } from './interactive';

/**
 * Product-finder quiz in WhatsApp (G9, migration 096). A quiz is built on a WhatsApp form
 * (Flow): each question is one page with a pick-one or pick-any list, and the last page can ask
 * for the marketing opt-in. Each answer adds points to product tags or product types
 * ("tag:oily-skin", "type:serum"). When the form comes back, the products with the most points
 * are sent in the chat (a catalog product list, or links), the answers are saved on the contact
 * and the winning result can tag them.
 *
 * WhatsApp lists hold at most 10 rows, so a question has at most 10 answers, and a quiz at most
 * 5 questions (the form's page limit). The Flow itself is static: the result arrives as a chat
 * message right after the customer taps the last button.
 */

export const QUIZ_LIMITS = {
  questions: 5,
  options: 10,
  optionLabel: 30,
  question: 200,
  intro: 400,
  resultTitle: 60,
  resultText: 400,
  results: 20,
  products: 10,
  points: 10,
  submit: 30,
  optIn: 120,
} as const;
const Q = QUIZ_LIMITS;

export const TARGET_RE = /^(tag|type):[a-z0-9][a-z0-9 &._-]{0,39}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,29}$/;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export interface QuizOption {
  label: string;
  /** Target ("tag:x" or "type:x") → points, -10…10. */
  points: Record<string, number>;
}

export interface QuizQuestion {
  /** Answer key: lower case letters, digits and _ (also the form field id). */
  id: string;
  text: string;
  kind: 'single' | 'multi';
  options: QuizOption[];
  /** Contact attribute the answer is saved to (null = quiz_<id>). */
  saveAs: string | null;
}

export interface QuizResult {
  target: string;
  title: string;
  text: string;
  /** Tag added to the contact when this result wins. */
  tag: string | null;
}

export interface QuizDefinition {
  intro: string;
  questions: QuizQuestion[];
  results: QuizResult[];
  /** How many products to recommend (1–10). */
  productCount: number;
  askOptIn: boolean;
  optInText: string;
  submitLabel: string;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';

export function normalizeTarget(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  const m = /^(tag|type)\s*:\s*(.+)$/.exec(s);
  return m ? `${m[1]}:${m[2]!.slice(0, 40)}` : `tag:${s.slice(0, 40)}`;
}

export function parseQuizDefinition(raw: unknown): QuizDefinition {
  const r = obj(raw);
  const questions: QuizQuestion[] = (Array.isArray(r.questions) ? r.questions : [])
    .slice(0, Q.questions + 1)
    .map((x, i) => {
      const o = obj(x);
      const id = str(o.id, 30).toLowerCase();
      const saveAs = str(o.saveAs, 30).toLowerCase();
      return {
        id: KEY_RE.test(id) ? id : `q${i + 1}`,
        text: str(o.text, Q.question),
        kind: o.kind === 'multi' ? 'multi' : 'single',
        options: (Array.isArray(o.options) ? o.options : []).slice(0, Q.options + 1).map((op) => {
          const p = obj(op);
          const points: Record<string, number> = {};
          for (const [k, v] of Object.entries(obj(p.points)).slice(0, 20)) {
            const n = typeof v === 'number' ? v : Number(v);
            if (Number.isFinite(n) && n !== 0)
              points[normalizeTarget(k)] = Math.max(-Q.points, Math.min(Q.points, Math.round(n)));
          }
          return { label: str(p.label, Q.optionLabel + 10), points };
        }),
        saveAs: saveAs && KEY_RE.test(saveAs) ? saveAs : null,
      };
    });
  const results: QuizResult[] = (Array.isArray(r.results) ? r.results : [])
    .slice(0, Q.results)
    .map((x) => {
      const o = obj(x);
      const tag = str(o.tag, 40).toLowerCase();
      return {
        target: normalizeTarget(str(o.target, 50)),
        title: str(o.title, Q.resultTitle),
        text: str(o.text, Q.resultText),
        tag: tag || null,
      };
    });
  const pc = Number(r.productCount);
  return {
    intro: str(r.intro, Q.intro),
    questions,
    results,
    productCount: Number.isFinite(pc) ? Math.min(Math.max(Math.round(pc), 1), Q.products) : 3,
    askOptIn: r.askOptIn === true,
    optInText: str(r.optInText, Q.optIn),
    submitLabel: str(r.submitLabel, Q.submit) || 'See my picks',
  };
}

/** Problems a person can fix, in plain words (empty when the quiz can be published). */
export function validateQuiz(def: QuizDefinition): string[] {
  const errs: string[] = [];
  if (!def.questions.length) errs.push('Add at least one question.');
  if (def.questions.length > Q.questions)
    errs.push(`Keep the quiz to ${Q.questions} questions or fewer.`);
  const ids = new Set<string>();
  let scored = false;
  def.questions.forEach((q, i) => {
    const w = `Question ${i + 1}: `;
    if (!q.text) errs.push(`${w}write the question.`);
    if (ids.has(q.id)) errs.push(`${w}another question uses the key “${q.id}”.`);
    ids.add(q.id);
    if (q.options.length < 2) errs.push(`${w}add at least 2 answers.`);
    if (q.options.length > Q.options) errs.push(`${w}WhatsApp shows at most ${Q.options} answers.`);
    const labels = q.options.map((o) => o.label.toLowerCase());
    if (new Set(labels).size !== labels.length) errs.push(`${w}two answers are the same.`);
    for (const o of q.options) {
      if (!o.label) errs.push(`${w}an answer has no text.`);
      if (o.label.length > Q.optionLabel)
        errs.push(`${w}keep answers under ${Q.optionLabel} characters.`);
      for (const t of Object.keys(o.points)) {
        if (!TARGET_RE.test(t))
          errs.push(`${w}“${t}” is not a product tag (tag:…) or type (type:…).`);
        else scored = true;
      }
    }
  });
  if (def.questions.length && !scored)
    errs.push('Give at least one answer points for a product tag or type.');
  for (const r of def.results) {
    if (!TARGET_RE.test(r.target))
      errs.push(`The result for “${r.target}” is not a product tag or type.`);
    if (!r.title) errs.push(`The result for “${r.target}” needs a title.`);
    if (r.tag && !TAG_RE.test(r.tag))
      errs.push(`The tag for “${r.title || r.target}” uses lower-case letters, digits, - and _.`);
  }
  if (def.askOptIn && !/whatsapp/i.test(def.optInText))
    errs.push('The opt-in text must say it is about WhatsApp messages.');
  if (def.askOptIn && def.optInText && !/stop|unsubscribe/i.test(def.optInText))
    errs.push('Tell people how to stop in the opt-in text (for example "reply STOP any time").');
  if (!errs.length) errs.push(...validateForm(quizToForm('Quiz', def)));
  return [...new Set(errs)];
}

/** Contact attribute for a question's answer. */
export const quizAttr = (q: QuizQuestion) => q.saveAs ?? `quiz_${q.id}`;

/** The WhatsApp form behind the quiz: one page per question, the opt-in on the last page. */
export function quizToForm(name: string, def: QuizDefinition): FormDefinition {
  const n = def.questions.length;
  return {
    submitLabel: def.submitLabel,
    pages: def.questions.map((q, i) => {
      const last = i === n - 1;
      return {
        title: (n > 1 ? `Question ${i + 1} of ${n}` : name).slice(0, 30),
        intro: [i === 0 && def.intro ? def.intro : '', q.text]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 400),
        fields: [
          {
            id: q.id,
            kind: q.kind === 'multi' ? ('checkboxes' as const) : ('choice' as const),
            label: q.kind === 'multi' ? 'Pick all that apply' : 'Pick one',
            required: true,
            options: q.options.map((o) => o.label),
            saveTo: `attr:${quizAttr(q)}` as const,
          },
          ...(last && def.askOptIn
            ? [
                {
                  id: 'marketing_opt_in',
                  kind: 'opt_in' as const,
                  label: def.optInText,
                  required: false,
                  saveTo: 'marketing_opt_in' as const,
                },
              ]
            : []),
        ],
      };
    }),
  };
}

export interface QuizScore {
  /** Targets with their points, highest first. */
  targets: Array<{ target: string; points: number }>;
  /** The result for the best target that has one, or null. */
  result: QuizResult | null;
  /** question id → chosen answers. */
  answers: Record<string, string[]>;
}

/** Adds up the points of the chosen answers (answers come back as their labels). */
export function scoreQuiz(
  def: QuizDefinition,
  values: Record<string, FormValue | undefined>,
): QuizScore {
  const totals = new Map<string, number>();
  const answers: Record<string, string[]> = {};
  for (const q of def.questions) {
    const v = values[q.id];
    const chosen = (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map((x) =>
      x.trim(),
    );
    const picked = [
      ...new Set(
        chosen
          .map((c) => q.options.find((o) => o.label.toLowerCase() === c.toLowerCase()))
          .filter((o) => o !== undefined),
      ),
    ];
    const use = q.kind === 'single' ? picked.slice(0, 1) : picked;
    answers[q.id] = use.map((o) => o.label);
    for (const o of use)
      for (const [t, p] of Object.entries(o.points)) totals.set(t, (totals.get(t) ?? 0) + p);
  }
  const targets = [...totals.entries()]
    .map(([target, points]) => ({ target, points }))
    .sort((a, b) => b.points - a.points || a.target.localeCompare(b.target));
  const byTarget = new Map(def.results.map((r) => [r.target, r]));
  const best = targets.find((t) => t.points > 0 && byTarget.has(t.target));
  return { targets, result: best ? byTarget.get(best.target)! : null, answers };
}

export interface QuizProduct {
  id: string;
  title: string;
  url: string | null;
  tags: string[];
  productType: string | null;
  available: boolean;
  /** The product's id in the WhatsApp catalog, when it is there. */
  retailerId: string | null;
}

/** Products ranked by the points of the tags and types they carry (available, above 0 only). */
export function rankProducts(
  products: QuizProduct[],
  targets: QuizScore['targets'],
  limit: number,
): Array<QuizProduct & { score: number }> {
  const pts = new Map(targets.map((t) => [t.target, t.points]));
  return products
    .filter((p) => p.available)
    .map((p) => {
      let score = 0;
      for (const tag of new Set(p.tags.map((t) => t.trim().toLowerCase())))
        score += pts.get(`tag:${tag}`) ?? 0;
      if (p.productType) score += pts.get(`type:${p.productType.trim().toLowerCase()}`) ?? 0;
      return { ...p, score };
    })
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, Math.max(1, Math.min(limit, Q.products)));
}

/** The chat message with the picks: a catalog product list when we can, else text with links. */
export function quizResultMessage(input: {
  quizName: string;
  result: QuizResult | null;
  products: Array<QuizProduct & { score: number }>;
  catalogId: string | null;
}): { text: string; interactive: InteractiveMessage | null } {
  const head = input.result?.title || 'Your picks';
  const lines = [input.result ? `*${input.result.title}*` : '*Your picks*'];
  if (input.result?.text) lines.push(input.result.text);
  if (!input.products.length) {
    lines.push(
      '',
      'Thanks for taking the quiz! We could not match a product this time; reply here and our team will help.',
    );
    return { text: lines.join('\n').slice(0, 1024), interactive: null };
  }
  const inCatalog = input.catalogId ? input.products.filter((p) => p.retailerId) : [];
  if (input.catalogId && inCatalog.length) {
    const body = [
      input.result?.text ||
        `Based on your answers to “${input.quizName}”, we think you will love these.`,
    ]
      .join('')
      .slice(0, 1024);
    const interactive: InteractiveMessage =
      inCatalog.length === 1
        ? {
            kind: 'product',
            body,
            catalogId: input.catalogId,
            retailerId: inCatalog[0]!.retailerId!,
          }
        : {
            kind: 'product_list',
            header: head.slice(0, 60),
            body,
            catalogId: input.catalogId,
            sections: [
              { title: 'Picked for you', retailerIds: inCatalog.map((p) => p.retailerId!) },
            ],
          };
    return {
      text: `${lines.join('\n')}\n${inCatalog.map((p) => `• ${p.title}`).join('\n')}`.slice(
        0,
        1024,
      ),
      interactive,
    };
  }
  lines.push('');
  input.products.forEach((p, i) => lines.push(`${i + 1}. ${p.title}${p.url ? `\n${p.url}` : ''}`));
  return { text: lines.join('\n').slice(0, 1024), interactive: null };
}

// ---------------------------------------------------------------------------
// Ready-made quizzes
// ---------------------------------------------------------------------------

export interface QuizStarter {
  key: string;
  name: string;
  description: string;
  keyword: string;
  definition: QuizDefinition;
}

const OPT_IN = 'Send me tips and offers on WhatsApp. I can reply STOP any time.';

export const QUIZ_STARTERS: QuizStarter[] = [
  {
    key: 'skincare_routine',
    name: 'Skincare routine finder',
    description: 'Skin type and concern → cleanser, serum and moisturiser picks.',
    keyword: 'skin',
    definition: {
      intro: 'Answer 3 quick questions and we will build your routine.',
      questions: [
        {
          id: 'skin_type',
          text: 'How does your skin feel by midday?',
          kind: 'single',
          saveAs: 'skin_type',
          options: [
            { label: 'Oily and shiny', points: { 'tag:oily-skin': 3 } },
            { label: 'Dry or tight', points: { 'tag:dry-skin': 3 } },
            { label: 'Oily T-zone, dry cheeks', points: { 'tag:combination-skin': 3 } },
            { label: 'Comfortable', points: { 'tag:normal-skin': 3 } },
            { label: 'Easily irritated', points: { 'tag:sensitive-skin': 3 } },
          ],
        },
        {
          id: 'concern',
          text: 'What would you most like to work on?',
          kind: 'multi',
          saveAs: 'skin_concern',
          options: [
            { label: 'Acne and breakouts', points: { 'tag:acne': 2, 'tag:oily-skin': 1 } },
            { label: 'Dark spots, tan', points: { 'tag:brightening': 2 } },
            { label: 'Fine lines', points: { 'tag:anti-ageing': 2 } },
            { label: 'Dullness', points: { 'tag:brightening': 1, 'tag:hydration': 1 } },
            { label: 'Dryness', points: { 'tag:hydration': 2, 'tag:dry-skin': 1 } },
          ],
        },
        {
          id: 'routine',
          text: 'How many steps do you like in your routine?',
          kind: 'single',
          saveAs: 'routine_steps',
          options: [
            { label: 'Just 1–2', points: { 'type:moisturiser': 1 } },
            { label: '3 steps', points: { 'type:serum': 1, 'type:cleanser': 1 } },
            {
              label: 'The full routine',
              points: { 'type:serum': 1, 'type:sunscreen': 1, 'type:cleanser': 1 },
            },
          ],
        },
      ],
      results: [
        {
          target: 'tag:oily-skin',
          title: 'Oil-control routine',
          text: 'Light, non-greasy picks that keep shine down all day.',
          tag: 'skin-oily',
        },
        {
          target: 'tag:dry-skin',
          title: 'Deep-hydration routine',
          text: 'Rich, comforting picks for skin that feels tight.',
          tag: 'skin-dry',
        },
        {
          target: 'tag:combination-skin',
          title: 'Balance routine',
          text: 'Picks that treat your T-zone without drying your cheeks.',
          tag: 'skin-combination',
        },
        {
          target: 'tag:sensitive-skin',
          title: 'Gentle routine',
          text: 'Fragrance-free, calming picks for sensitive skin.',
          tag: 'skin-sensitive',
        },
        {
          target: 'tag:normal-skin',
          title: 'Glow routine',
          text: 'Everyday picks to keep your skin happy.',
          tag: 'skin-normal',
        },
      ],
      productCount: 3,
      askOptIn: true,
      optInText: OPT_IN,
      submitLabel: 'See my routine',
    },
  },
  {
    key: 'size_finder',
    name: 'Size finder',
    description: 'Height, build and fit → the right size, saved on the contact.',
    keyword: 'size',
    definition: {
      intro: 'Find your size in 3 taps.',
      questions: [
        {
          id: 'height',
          text: 'How tall are you?',
          kind: 'single',
          saveAs: 'height_band',
          options: [
            { label: 'Under 5′2″', points: { 'tag:size-s': 2, 'tag:size-xs': 1 } },
            { label: '5′2″ – 5′6″', points: { 'tag:size-m': 2, 'tag:size-s': 1 } },
            { label: '5′6″ – 5′10″', points: { 'tag:size-l': 2, 'tag:size-m': 1 } },
            { label: 'Over 5′10″', points: { 'tag:size-xl': 2, 'tag:size-l': 1 } },
          ],
        },
        {
          id: 'build',
          text: 'Which is closest to your build?',
          kind: 'single',
          saveAs: 'build',
          options: [
            { label: 'Slim', points: { 'tag:size-xs': 1, 'tag:size-s': 2 } },
            { label: 'Average', points: { 'tag:size-m': 2 } },
            { label: 'Athletic', points: { 'tag:size-l': 2 } },
            { label: 'Curvy or broad', points: { 'tag:size-xl': 2, 'tag:size-l': 1 } },
          ],
        },
        {
          id: 'fit',
          text: 'How do you like your clothes to fit?',
          kind: 'single',
          saveAs: 'fit_preference',
          options: [
            { label: 'Fitted', points: { 'tag:fit-slim': 2 } },
            { label: 'Regular', points: { 'tag:fit-regular': 2 } },
            { label: 'Relaxed', points: { 'tag:fit-relaxed': 2 } },
          ],
        },
      ],
      results: [
        {
          target: 'tag:size-xs',
          title: 'Your size: XS',
          text: 'Here are bestsellers in XS.',
          tag: 'size-xs',
        },
        {
          target: 'tag:size-s',
          title: 'Your size: S',
          text: 'Here are bestsellers in S.',
          tag: 'size-s',
        },
        {
          target: 'tag:size-m',
          title: 'Your size: M',
          text: 'Here are bestsellers in M.',
          tag: 'size-m',
        },
        {
          target: 'tag:size-l',
          title: 'Your size: L',
          text: 'Here are bestsellers in L.',
          tag: 'size-l',
        },
        {
          target: 'tag:size-xl',
          title: 'Your size: XL',
          text: 'Here are bestsellers in XL.',
          tag: 'size-xl',
        },
      ],
      productCount: 3,
      askOptIn: false,
      optInText: '',
      submitLabel: 'Find my size',
    },
  },
  {
    key: 'gift_finder',
    name: 'Gift finder',
    description: 'Who it is for, the occasion and budget → three gift ideas.',
    keyword: 'gift',
    definition: {
      intro: 'Tell us a little about them and we will suggest gifts.',
      questions: [
        {
          id: 'recipient',
          text: 'Who is the gift for?',
          kind: 'single',
          saveAs: 'gift_for',
          options: [
            { label: 'Partner', points: { 'tag:gift-partner': 3 } },
            { label: 'Mother', points: { 'tag:gift-mother': 3 } },
            { label: 'Father', points: { 'tag:gift-father': 3 } },
            { label: 'Friend', points: { 'tag:gift-friend': 3 } },
            { label: 'Colleague', points: { 'tag:gift-colleague': 3 } },
          ],
        },
        {
          id: 'occasion',
          text: 'What is the occasion?',
          kind: 'single',
          saveAs: 'gift_occasion',
          options: [
            { label: 'Birthday', points: { 'tag:birthday': 2 } },
            { label: 'Anniversary', points: { 'tag:anniversary': 2 } },
            { label: 'Diwali or a festival', points: { 'tag:festive': 2 } },
            { label: 'Just because', points: { 'tag:bestseller': 1 } },
          ],
        },
        {
          id: 'budget',
          text: 'What is your budget?',
          kind: 'single',
          saveAs: 'gift_budget',
          options: [
            { label: 'Under ₹500', points: { 'tag:under-500': 3 } },
            { label: '₹500 – ₹1,500', points: { 'tag:under-1500': 3 } },
            { label: '₹1,500 – ₹3,000', points: { 'tag:under-3000': 3 } },
            { label: 'Above ₹3,000', points: { 'tag:premium': 3 } },
          ],
        },
      ],
      results: [
        {
          target: 'tag:gift-partner',
          title: 'Gifts for your partner',
          text: 'Thoughtful picks they will love.',
          tag: null,
        },
        {
          target: 'tag:gift-mother',
          title: 'Gifts for Mom',
          text: 'Picks to make her smile.',
          tag: null,
        },
        {
          target: 'tag:gift-father',
          title: 'Gifts for Dad',
          text: 'Picks he will actually use.',
          tag: null,
        },
        {
          target: 'tag:gift-friend',
          title: 'Gifts for a friend',
          text: 'Fun picks for your favourite people.',
          tag: null,
        },
        {
          target: 'tag:gift-colleague',
          title: 'Gifts for a colleague',
          text: 'Safe, classy picks for work.',
          tag: null,
        },
      ],
      productCount: 3,
      askOptIn: true,
      optInText: OPT_IN,
      submitLabel: 'Show gift ideas',
    },
  },
];

export const quizStarter = (key: string) => QUIZ_STARTERS.find((s) => s.key === key);

export const BLANK_QUIZ: QuizDefinition = {
  intro: '',
  questions: [
    {
      id: 'q1',
      text: 'What are you looking for?',
      kind: 'single',
      saveAs: null,
      options: [
        { label: 'Option one', points: { 'tag:example-one': 2 } },
        { label: 'Option two', points: { 'tag:example-two': 2 } },
      ],
    },
  ],
  results: [],
  productCount: 3,
  askOptIn: false,
  optInText: '',
  submitLabel: 'See my picks',
};

/** Keywords that start a quiz: 2–20 lower-case letters or digits, never STOP/START words. */
export function validQuizKeyword(k: string): string | null {
  const s = k.trim().toLowerCase();
  if (!s) return null;
  if (!/^[a-z0-9]{2,20}$/.test(s)) return 'A keyword is one word of 2–20 letters or digits.';
  if (
    [
      'stop',
      'start',
      'unsubscribe',
      'subscribe',
      'stopall',
      'yes',
      'no',
      'hi',
      'hello',
      'menu',
      'help',
    ].includes(s)
  )
    return `“${s}” is used for something else. Pick another word.`;
  return null;
}
