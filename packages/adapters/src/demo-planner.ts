import { slugTemplateName } from '@nudgely/core/templates';
import type {
  MarketingPlan,
  PlanAudienceRule,
  PlanJourneyStep,
  PlanMessage,
  PlanVariable,
} from '@nudgely/core/marketing-plan';
import {
  AiProviderError,
  type MarketingPlanRequest,
  type MarketingPlanResult,
  type MarketingPlanner,
} from '@nudgely/core/ports';

type Lang = 'en' | 'hinglish' | 'hi';
type Theme = 'festival' | 'winback' | 'vip' | 'repeat' | 'new' | 'general';

const FESTIVALS: Array<[RegExp, string, string]> = [
  [/\bdiwali|deepavali\b/, 'Diwali', 'दिवाली'],
  [/\bdhanteras\b/, 'Dhanteras', 'धनतेरस'],
  [/\bholi\b/, 'Holi', 'होली'],
  [/\beid\b/, 'Eid', 'ईद'],
  [/\bnavratri\b/, 'Navratri', 'नवरात्रि'],
  [/\bdurga puja\b/, 'Durga Puja', 'दुर्गा पूजा'],
  [/\b(raksha ?bandhan|rakhi)\b/, 'Raksha Bandhan', 'रक्षाबंधन'],
  [/\bonam\b/, 'Onam', 'ओणम'],
  [/\bpongal\b/, 'Pongal', 'पोंगल'],
  [/\b(sankranti|lohri)\b/, 'Sankranti', 'संक्रांति'],
  [/\bganesh\b/, 'Ganesh Chaturthi', 'गणेश चतुर्थी'],
  [/\b(christmas|xmas)\b/, 'Christmas', 'क्रिसमस'],
  [/\bnew year\b/, 'New Year', 'नया साल'],
  [/\brepublic day\b/, 'Republic Day', 'गणतंत्र दिवस'],
  [/\bindependence day\b/, 'Independence Day', 'स्वतंत्रता दिवस'],
  [/\bvalentine/, "Valentine's Day", 'वैलेंटाइन डे'],
  [/\bblack friday\b/, 'Black Friday', 'ब्लैक फ्राइडे'],
  [/\b(end of season|eoss)\b/, 'End of Season', 'एंड ऑफ़ सीज़न'],
];

const KNOWN_CITIES = [
  'Mumbai',
  'Delhi',
  'New Delhi',
  'Bengaluru',
  'Bangalore',
  'Hyderabad',
  'Chennai',
  'Kolkata',
  'Pune',
  'Ahmedabad',
  'Jaipur',
  'Lucknow',
  'Surat',
  'Chandigarh',
  'Indore',
  'Kochi',
  'Gurugram',
  'Noida',
];

interface Brand {
  name: string;
  today: string;
  quiet: { start: string; end: string } | null;
  cities: string[];
  templateNames: Set<string>;
}

function readContext(context: string): Brand {
  const line = (label: string) =>
    new RegExp(`^${label}: (.+)$`, 'm').exec(context)?.[1]?.trim() ?? null;
  const today = line('Today')?.slice(0, 10) ?? '';
  const quiet = /^(\d\d:\d\d)-(\d\d:\d\d)$/.exec(line('Quiet hours') ?? '');
  const cities = (line('Top cities') ?? '')
    .split(',')
    .map((c) => c.replace(/\(\d+\)/, '').trim())
    .filter((c) => c && c !== 'n/a');
  const templateNames = new Set([...context.matchAll(/^- ([a-z0-9_]+) \(/gm)].map((m) => m[1]!));
  return {
    name: line('Brand') ?? 'our store',
    today: /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : localToday(),
    quiet: quiet ? { start: quiet[1]!, end: quiet[2]! } : { start: '21:00', end: '09:00' },
    cities,
    templateNames,
  };
}

function localToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
};
function quiet(time: string, q: Brand['quiet']): boolean {
  if (!q) return false;
  const s = minutes(q.start);
  const e = minutes(q.end);
  const t = minutes(time);
  if (s === e) return false;
  return s < e ? t >= s && t < e : t >= s || t < e;
}

/** Message text written with {name}, {code}, {store} tokens, numbered in order of appearance. */
interface Sentence {
  text: string;
  /** Kept when the marketer asks for a shorter message. */
  core: boolean;
}

interface Copy {
  lang: Lang;
  short: boolean;
  brand: string;
  code: string | null;
}

function buildMessage(
  templateName: string,
  sentences: Sentence[],
  copy: Copy,
  extra: { header?: string | null } = {},
): PlanMessage {
  const kept = copy.short ? sentences.filter((s) => s.core) : sentences;
  let body = kept.map((s) => s.text).join(' ');
  const variables: PlanVariable[] = [];
  const order: string[] = [];
  body = body.replace(/\{(name|code|store)\}/g, (_m, token: string) => {
    let n = order.indexOf(token) + 1;
    if (!n) {
      order.push(token);
      n = order.length;
      const slot = `body.${n}`;
      if (token === 'name')
        variables.push({
          slot,
          meaning: 'first_name',
          sample: copy.lang === 'hi' ? 'आशा' : 'Asha',
          fallback: copy.lang === 'hi' ? 'दोस्त' : 'there',
        });
      else if (token === 'code')
        variables.push({
          slot,
          meaning: 'coupon_code',
          sample: copy.code ?? 'SAVE10',
          fallback: null,
        });
      else variables.push({ slot, meaning: 'store_name', sample: copy.brand, fallback: null });
    }
    return `{{${n}}}`;
  });
  const footer = {
    en: 'Reply STOP to unsubscribe',
    hinglish: 'Unsubscribe ke liye STOP reply karein',
    hi: 'अनसब्सक्राइब करने के लिए STOP लिखें',
  }[copy.lang];
  const button = { en: 'Shop now', hinglish: 'Abhi shop karein', hi: 'अभी खरीदें' }[copy.lang];
  return {
    templateName,
    category: 'marketing',
    language: copy.lang === 'hi' ? 'hi' : 'en',
    header: extra.header ?? null,
    body,
    footer,
    buttons: [{ type: 'quick_reply', text: button, url: null }],
    variables,
  };
}

const t = (lang: Lang, en: string, hinglish: string, hi: string) =>
  lang === 'hi' ? hi : lang === 'hinglish' ? hinglish : en;

/**
 * Stand-in for the model when no AI key is set (local setup, tests, demos). It reads the
 * marketer's asks (the goal and every refine) for keywords and builds a valid plan: discount,
 * festival, audience (win-back, loyal, repeat, new, a city), journey trigger (cart, welcome,
 * reorder, birthday, back in stock, price drop, win-back), language (Hindi, Hinglish), length,
 * day and time, A/B test. Every plan it returns passes planIssues.
 */
export class DemoPlanner implements MarketingPlanner {
  readonly name = 'demo';

  async plan(req: MarketingPlanRequest): Promise<MarketingPlanResult> {
    const asks = req.history.filter((h) => h.from === 'marketer').map((h) => h.text.trim());
    if (!asks.filter(Boolean).length)
      throw new AiProviderError('invalid_output', 'nothing to plan');
    const brand = readContext(req.context);
    const all = asks.join('\n').toLowerCase();
    const plan = req.kind === 'journey' ? journeyPlan(all, brand) : campaignPlan(all, brand);
    return { plan, model: 'demo', usage: { input: 0, output: 0, cached: 0 } };
  }
}

interface Signals {
  pct: number | null;
  festival: [string, string] | null;
  lang: Lang;
  short: boolean;
  city: string | null;
}

function signals(all: string, brand: Brand): Signals {
  const pcts = [...all.matchAll(/(\d{1,2})\s*(%|percent)/g)].map((m) => Number(m[1]));
  const pct = pcts.length ? pcts.at(-1)! : null;
  const f = FESTIVALS.find(([re]) => re.test(all));
  const lastLang = [...all.matchAll(/\b(hinglish|hindi|english)\b/g)].at(-1)?.[1];
  const lang: Lang = lastLang === 'hinglish' ? 'hinglish' : lastLang === 'hindi' ? 'hi' : 'en';
  const cities = [...new Set([...brand.cities, ...KNOWN_CITIES])];
  const city =
    cities.find((c) =>
      new RegExp(`\\b${c.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(all),
    ) ?? null;
  return {
    pct: pct && pct > 0 && pct < 100 ? pct : null,
    festival: f ? [f[1], f[2]] : null,
    lang,
    short: /\b(shorter|short|brief|concise|crisp)\b/.test(all),
    city,
  };
}

function uniqueName(base: string, brand: Brand, taken: Set<string>): string {
  let name = slugTemplateName(base).slice(0, 50) || 'ai_message';
  if (brand.templateNames.has(name) || taken.has(name)) {
    let i = 2;
    while (brand.templateNames.has(`${name}_${i}`) || taken.has(`${name}_${i}`)) i++;
    name = `${name}_${i}`;
  }
  taken.add(name);
  return name;
}

function campaignPlan(all: string, brand: Brand): MarketingPlan {
  const s = signals(all, brand);
  const theme: Theme =
    /\b(win ?back|inactive|lapsed|dormant|miss you|come back|haven'?t (ordered|bought))\b/.test(all)
      ? 'winback'
      : /\b(vip|vips|loyal|champions?|best customers|top customers)\b/.test(all)
        ? 'vip'
        : /\b(repeat|returning|existing customers)\b/.test(all)
          ? 'repeat'
          : /\b(new customers?|first[- ]time)\b/.test(all)
            ? 'new'
            : s.festival || /\bsale\b/.test(all)
              ? 'festival'
              : 'general';

  const rule = (field: string, op: string, value: PlanAudienceRule['value']): PlanAudienceRule => ({
    field,
    op,
    value,
    channel: null,
    purpose: null,
  });
  let match: 'all' | 'any' = 'all';
  let rules: PlanAudienceRule[] = [];
  let audienceName = 'Everyone opted in';
  let why = 'Everyone who agreed to WhatsApp marketing should hear about it.';
  if (theme === 'winback') {
    rules = [rule('last_order_at', 'more_than_days_ago', 90), rule('total_orders', 'gte', 1)];
    audienceName = 'Lapsed customers';
    why = 'Customers who ordered before but not in the last 90 days.';
  } else if (theme === 'vip') {
    if (/\bloyal\b/.test(all) && !s.city) {
      match = 'any';
      rules = [rule('rfm_segment', 'is', 'champions'), rule('rfm_segment', 'is', 'loyal')];
      audienceName = 'Champions and loyal customers';
    } else {
      rules = [rule('rfm_segment', 'is', 'champions')];
      audienceName = 'Champions';
    }
    why = 'Your best customers by recency, frequency and spend respond best to early access.';
  } else if (theme === 'repeat') {
    rules = [rule('total_orders', 'gte', 2)];
    audienceName = 'Repeat buyers';
    why = 'People who ordered at least twice already trust the brand.';
  } else if (theme === 'new') {
    rules = [rule('first_order_at', 'within_days', 30)];
    audienceName = 'New customers';
    why = 'First ordered in the last 30 days: a good moment for a second order.';
  }
  if (s.city) {
    rules = [...rules, rule('city', 'is', s.city)];
    audienceName = `${audienceName}, ${s.city}`;
    why = `${why} Only ${s.city}.`;
  }

  const festival = s.festival;
  const fest = festival ? t(s.lang, festival[0], festival[0], festival[1]) : null;
  const codeBase = festival
    ? festival[0]
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .slice(0, 8)
    : {
        winback: 'COMEBACK',
        vip: 'VIP',
        repeat: 'THANKYOU',
        new: 'WELCOME',
        festival: 'SALE',
        general: 'SAVE',
      }[theme];
  const code = s.pct ? `${codeBase}${s.pct}` : null;
  const copy: Copy = { lang: s.lang, short: s.short, brand: brand.name, code };
  const L = s.lang;

  const hook: Record<Theme, string> = {
    festival: fest
      ? t(
          L,
          `our ${fest} sale is live! 🎉`,
          `hamari ${fest} sale shuru ho gayi hai! 🎉`,
          `हमारी ${fest} सेल शुरू हो गई है! 🎉`,
        )
      : t(
          L,
          'our sale is live! 🎉',
          'hamari sale shuru ho gayi hai! 🎉',
          'हमारी सेल शुरू हो गई है! 🎉',
        ),
    winback: t(L, 'we miss you!', 'hum aapko miss kar rahe hain!', 'हमें आपकी याद आ रही है!'),
    vip: t(
      L,
      'as one of our favourite customers, you get first access.',
      'aap hamare favourite customers mein se hain, isliye pehla access aapko.',
      'आप हमारे सबसे खास ग्राहकों में से हैं, इसलिए सबसे पहले आपको।',
    ),
    repeat: t(
      L,
      'thank you for shopping with us again.',
      'dobara shopping ke liye shukriya.',
      'फिर से खरीदारी के लिए धन्यवाद।',
    ),
    new: t(L, 'welcome to the family!', 'family mein aapka swagat hai!', 'परिवार में आपका स्वागत है!'),
    general: t(
      L,
      'something special is waiting for you.',
      'aapke liye kuch special hai.',
      'आपके लिए कुछ खास है।',
    ),
  };
  const greet = t(L, 'Hi {name},', 'Hi {name},', 'नमस्ते {name},');
  const offer = s.pct
    ? t(
        L,
        `Get ${s.pct}% off with code {code} at {store}.`,
        `Code {code} se paaiye ${s.pct}% off, sirf {store} par.`,
        `कोड {code} से पाएं ${s.pct}% की छूट, सिर्फ़ {store} पर।`,
      )
    : t(
        L,
        'See what is new at {store}.',
        '{store} par dekhiye kya naya hai.',
        'देखिए {store} पर क्या नया है।',
      );
  const cta = t(
    L,
    'Tap below to shop.',
    'Neeche tap karke shop kariye.',
    'खरीदारी के लिए नीचे टैप करें।',
  );
  const extraLine = t(
    L,
    'Pick your favourites before they are gone.',
    'Apne favourites abhi chun lijiye.',
    'अपनी पसंद अभी चुनें।',
  );
  const sentencesA: Sentence[] = [
    { text: `${greet} ${hook[festival ? 'festival' : theme]}`, core: true },
    { text: offer, core: true },
    { text: extraLine, core: false },
    { text: cta, core: true },
  ];
  const treat = fest
    ? t(
        L,
        `A ${fest} treat for you, {name}!`,
        `{name}, aapke liye ${fest} special!`,
        `{name}, आपके लिए ${fest} का खास तोहफ़ा!`,
      )
    : t(
        L,
        'A little treat for you, {name}!',
        '{name}, aapke liye ek chhota sa treat!',
        '{name}, आपके लिए एक छोटा सा तोहफ़ा!',
      );
  const sentencesB: Sentence[] = [
    {
      text: L === 'en' ? treat : treat.replace(/^\{name\}/, t(L, '', 'Hi', 'नमस्ते') + ' {name}'),
      core: true,
    },
    { text: offer, core: true },
    { text: cta, core: true },
  ];

  const abTest = /\b(a\/b|ab test|a-b|split test|two versions)\b/.test(all);
  const taken = new Set<string>();
  const nameBase = `${festival ? festival[0] : theme}_${s.city ?? ''}_${s.pct ? `${s.pct}_off` : 'update'}`;
  const messages = [buildMessage(uniqueName(nameBase, brand, taken), sentencesA, copy)];
  if (abTest)
    messages.push(buildMessage(uniqueName(`${nameBase}_b`, brand, taken), sentencesB, copy));

  const now = /\b(send (it )?now|right now|immediately)\b/.test(all);
  const evening = /\b(evening|shaam|night)\b/.test(all);
  const date = addDays(brand.today, /\bday after tomorrow\b/.test(all) ? 2 : 1);
  const candidates = evening
    ? ['19:00', '18:30', '20:00', '11:00']
    : ['11:00', '12:00', '19:00', '15:00'];
  const time = candidates.find((c) => !quiet(c, brand.quiet)) ?? '12:00';
  const timing = now
    ? {
        sendAt: 'now' as const,
        localDate: null,
        localTime: null,
        why: 'You asked to send right away.',
      }
    : {
        sendAt: 'later' as const,
        localDate: date,
        localTime: time,
        why: evening
          ? 'Evenings are when most people read and shop on WhatsApp.'
          : 'Late morning gets high read rates and stays well clear of quiet hours.',
      };

  const offerText = s.pct ? `${s.pct}% off with code ${code}` : 'a message about what is new';
  const title = [
    festival
      ? `${festival[0]} sale`
      : {
          winback: 'Win back',
          vip: 'VIP early access',
          repeat: 'Thank-you offer',
          new: 'Second order',
          festival: 'Sale',
          general: 'Store update',
        }[theme],
    s.pct ? `${s.pct}% off` : null,
    audienceName.toLowerCase() === 'everyone opted in' ? null : audienceName,
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 80);
  const when = now ? 'right away' : `on ${date} at ${time}`;
  return {
    kind: 'campaign',
    title,
    summary: `${audienceName} who agreed to WhatsApp marketing get ${offerText}, ${when}.${abTest ? ' Half get version A and half version B, so you can see which wording wins.' : ''} It is a draft: nothing is sent until you review and schedule it.`,
    audience: { name: audienceName, why, match, rules },
    messages,
    abTest,
    timing,
    journey: null,
    tips: [
      s.pct
        ? 'Create the coupon code in Shopify before you schedule the campaign.'
        : 'Add an offer to lift orders; even free shipping helps.',
      abTest
        ? 'Give the test at least a day before picking the winner.'
        : 'Try an A/B test on the first line next time.',
      'Check the audience size before you schedule; a smaller, warmer audience often earns more per message.',
    ],
  };
}

function journeyPlan(all: string, brand: Brand): MarketingPlan {
  const s = signals(all, brand);
  const L = s.lang;
  const code = s.pct ? `SAVE${s.pct}` : null;
  const copy: Copy = { lang: L, short: s.short, brand: brand.name, code };
  const greet = t(L, 'Hi {name},', 'Hi {name},', 'नमस्ते {name},');
  const cta = (en: string, hg: string, hi: string): Sentence => ({
    text: t(L, en, hg, hi),
    core: true,
  });
  const wait = (h: number): PlanJourneyStep => ({ kind: 'wait', waitHours: h, messageIndex: null });
  const send = (i: number): PlanJourneyStep => ({
    kind: 'send_whatsapp',
    waitHours: null,
    messageIndex: i,
  });
  const offer = (en: string, hg: string, hi: string): Sentence[] =>
    s.pct ? [{ text: t(L, en, hg, hi), core: true }] : [];

  let trigger: string;
  let title: string;
  let summary: string;
  let sentences: Sentence[][];
  let steps: PlanJourneyStep[];
  let stopWhenOrdered = true;
  const tips: string[] = [];

  if (/\b(cart|checkout|abandon)/.test(all)) {
    trigger = 'checkout_abandoned';
    title = 'Cart recovery';
    summary =
      'When someone leaves items in their cart, we remind them after an hour and again the next day. The journey stops as soon as they order.';
    sentences = [
      [
        {
          text: `${greet} ${t(L, 'you left something in your cart at {store}.', '{store} par aapka cart abhi bhi wait kar raha hai.', '{store} पर आपका कार्ट अभी भी इंतज़ार कर रहा है।')}`,
          core: true,
        },
        {
          text: t(
            L,
            'Your picks are saved for you.',
            'Aapke items save hain.',
            'आपके चुने हुए सामान सेव हैं।',
          ),
          core: false,
        },
        cta(
          'Tap below to finish your order.',
          'Order poora karne ke liye neeche tap karein.',
          'ऑर्डर पूरा करने के लिए नीचे टैप करें।',
        ),
      ],
      [
        {
          text: `${greet} ${t(L, 'still thinking it over?', 'abhi bhi soch rahe hain?', 'अभी भी सोच रहे हैं?')}`,
          core: true,
        },
        ...offer(
          `Use code {code} for ${s.pct}% off your cart.`,
          `Code {code} se cart par ${s.pct}% off paaiye.`,
          `कोड {code} से कार्ट पर ${s.pct}% की छूट पाएं।`,
        ),
        cta(
          'Reply here if you have any questions.',
          'Koi sawaal ho toh yahin reply karein.',
          'कोई सवाल हो तो यहीं जवाब दें।',
        ),
      ],
    ];
    steps = [wait(1), send(0), wait(23), send(1)];
    tips.push('Keep the first reminder friendly and offer-free; save any discount for the second.');
  } else if (/\bbirthday|janamdin\b/.test(all)) {
    trigger = 'birthday';
    title = 'Birthday wishes';
    summary =
      'On each customer’s birthday we send a warm wish' +
      (s.pct ? ' with a birthday discount.' : '.') +
      ' It runs once a year per person.';
    sentences = [
      [
        {
          text: t(
            L,
            'Happy birthday, {name}! 🎂',
            'Happy birthday, {name}! 🎂',
            'जन्मदिन मुबारक, {name}! 🎂',
          ),
          core: true,
        },
        {
          text: t(
            L,
            'Everyone at {store} wishes you a wonderful year.',
            '{store} ki poori team ki taraf se dher saari shubhkamnayein.',
            '{store} की पूरी टीम की ओर से ढेरों शुभकामनाएं।',
          ),
          core: true,
        },
        ...offer(
          `Here is ${s.pct}% off with code {code}.`,
          `Aapke liye code {code} se ${s.pct}% off.`,
          `आपके लिए कोड {code} से ${s.pct}% की छूट।`,
        ),
        cta('Treat yourself today.', 'Aaj khud ko treat kijiye.', 'आज खुद को तोहफ़ा दीजिए।'),
      ],
    ];
    steps = [send(0)];
    stopWhenOrdered = false;
    tips.push('Ask for birthdays in your welcome message or checkout to grow this journey.');
  } else if (/\b(back in stock|restocked|available again)\b/.test(all)) {
    trigger = 'back_in_stock';
    title = 'Back in stock alert';
    summary = 'When a product someone wanted is available again, we let them know straight away.';
    sentences = [
      [
        { text: `${greet} ${t(L, 'good news!', 'achhi khabar!', 'अच्छी खबर!')}`, core: true },
        {
          text: t(
            L,
            'A product you wanted is back in stock at {store}.',
            '{store} par aapka pasandida product wapas aa gaya hai.',
            '{store} पर आपका पसंदीदा प्रोडक्ट फिर से उपलब्ध है।',
          ),
          core: true,
        },
        cta('Tap below to grab yours.', 'Neeche tap karke abhi lijiye.', 'अभी लेने के लिए नीचे टैप करें।'),
      ],
    ];
    steps = [send(0)];
  } else if (/\b(price drop|cheaper|price cut)\b/.test(all)) {
    trigger = 'price_drop';
    title = 'Price drop alert';
    summary = 'When a product someone looked at gets cheaper, we tell them once.';
    sentences = [
      [
        {
          text: `${greet} ${t(L, 'a product you liked at {store} now costs less.', '{store} par aapka pasandida product ab sasta hai.', '{store} पर आपका पसंदीदा प्रोडक्ट अब सस्ता है।')}`,
          core: true,
        },
        cta(
          'Tap below to take a look.',
          'Dekhne ke liye neeche tap karein.',
          'देखने के लिए नीचे टैप करें।',
        ),
      ],
    ];
    steps = [send(0)];
  } else if (
    /\b(reorder|re-order|replenish|refill|run(ning)? out|restock reminder|order due)\b/.test(all)
  ) {
    trigger = 'order_due';
    title = 'Replenishment reminder';
    summary =
      'When a customer is predicted to need a refill, we remind them, and again two days later if they have not ordered.';
    sentences = [
      [
        {
          text: `${greet} ${t(L, 'running low?', 'stock khatam hone wala hai?', 'सामान खत्म होने वाला है?')}`,
          core: true,
        },
        {
          text: t(
            L,
            'It is about time to restock your favourites from {store}.',
            '{store} se apne favourites dobara mangwane ka time ho gaya hai.',
            '{store} से अपनी पसंदीदा चीज़ें फिर से मंगाने का समय हो गया है।',
          ),
          core: true,
        },
        cta(
          'Tap below to reorder in seconds.',
          'Reorder ke liye neeche tap karein.',
          'दोबारा ऑर्डर के लिए नीचे टैप करें।',
        ),
      ],
      [
        {
          text: `${greet} ${t(L, 'a quick reminder to restock before you run out.', 'khatam hone se pehle restock kar lijiye.', 'खत्म होने से पहले फिर से मंगा लीजिए।')}`,
          core: true,
        },
        ...offer(
          `Use code {code} for ${s.pct}% off.`,
          `Code {code} se ${s.pct}% off paaiye.`,
          `कोड {code} से ${s.pct}% की छूट पाएं।`,
        ),
        cta(
          'Tap below to reorder.',
          'Reorder ke liye neeche tap karein.',
          'दोबारा ऑर्डर के लिए नीचे टैप करें।',
        ),
      ],
    ];
    steps = [send(0), wait(48), send(1)];
  } else if (/\b(win ?back|inactive|lapsed|dormant|churn)/.test(all)) {
    trigger = 'churn_risk_high';
    title = 'Win back customers at risk';
    summary =
      'When a customer is predicted to be drifting away, we check in with them, and follow up three days later. It stops when they order.';
    sentences = [
      [
        {
          text: `${greet} ${t(L, 'we miss you at {store}!', '{store} par hum aapko miss kar rahe hain!', '{store} पर हमें आपकी याद आ रही है!')}`,
          core: true,
        },
        ...offer(
          `Here is ${s.pct}% off your next order with code {code}.`,
          `Agle order par code {code} se ${s.pct}% off.`,
          `अगले ऑर्डर पर कोड {code} से ${s.pct}% की छूट।`,
        ),
        cta(
          'Tap below to see what is new.',
          'Kya naya hai, dekhne ke liye neeche tap karein.',
          'क्या नया है, देखने के लिए नीचे टैप करें।',
        ),
      ],
      [
        {
          text: `${greet} ${t(L, 'can we help you find something?', 'kya hum aapki madad kar sakte hain?', 'क्या हम आपकी मदद कर सकते हैं?')}`,
          core: true,
        },
        cta(
          'Just reply to this message.',
          'Bas is message par reply karein.',
          'बस इस मैसेज का जवाब दें।',
        ),
      ],
    ];
    steps = [send(0), wait(72), send(1)];
  } else {
    trigger = 'customer_created';
    title = 'Welcome series';
    summary =
      'New customers get a warm welcome right away and a helpful follow-up three days later. It stops when they order.';
    sentences = [
      [
        {
          text: `${greet} ${t(L, 'welcome to {store}!', '{store} mein aapka swagat hai!', '{store} में आपका स्वागत है!')}`,
          core: true,
        },
        {
          text: t(
            L,
            'We are so glad you are here.',
            'Aapko yahan dekh kar khushi hui.',
            'आपको यहाँ देखकर बहुत खुशी हुई।',
          ),
          core: false,
        },
        ...offer(
          `Here is ${s.pct}% off your first order with code {code}.`,
          `Pehle order par code {code} se ${s.pct}% off.`,
          `पहले ऑर्डर पर कोड {code} से ${s.pct}% की छूट।`,
        ),
        cta(
          'Tap below to start shopping.',
          'Shopping shuru karne ke liye neeche tap karein.',
          'खरीदारी शुरू करने के लिए नीचे टैप करें।',
        ),
      ],
      [
        {
          text: `${greet} ${t(L, 'need help choosing?', 'choose karne mein madad chahiye?', 'चुनने में मदद चाहिए?')}`,
          core: true,
        },
        cta(
          'Reply with what you are looking for and we will help.',
          'Bataiye aap kya dhoondh rahe hain, hum madad karenge.',
          'बताइए आप क्या ढूंढ रहे हैं, हम मदद करेंगे।',
        ),
      ],
    ];
    steps = [send(0), wait(72), send(1)];
  }

  const taken = new Set<string>();
  const messages = sentences.map((ss, i) =>
    buildMessage(uniqueName(`${trigger}_${i + 1}`, brand, taken), ss, copy),
  );
  tips.push(
    'Review each message, then submit the templates to Meta before switching the journey on.',
  );
  return {
    kind: 'journey',
    title,
    summary: `${summary} It is a draft and stays off until you switch it on.`,
    audience: null,
    messages,
    abTest: false,
    timing: null,
    journey: { trigger, steps, stopWhenOrdered },
    tips,
  };
}
