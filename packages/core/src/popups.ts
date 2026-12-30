import { normalizeEmail, normalizePhone } from './contacts';

/**
 * Sign-up pop-ups for the brand's website (G7, migration 096).
 *
 * The rules here are shared by the dashboard (builder and report), ingress (the public script
 * and the submit endpoint) and the worker (turning sign-ups into contacts and consent):
 *
 * - Targeting (pages, device, new or returning visitors, how often, known subscribers) runs in
 *   the shopper's browser. MATCH_JS is the same rule as matchesTargeting, as plain ES5 for the
 *   script; a test runs both on the same cases.
 * - A/B variants are split by a hash of (pop-up id, visitor id), so a visitor always sees the
 *   same variant and the server can check the variant the browser reports. A "void" share shows
 *   nothing, to measure whether the pop-up adds sign-ups at all.
 * - Spin-to-win prizes are drawn on the server with weighted odds. The public config never
 *   carries prize codes or weights, only the labels drawn on the wheel.
 * - Consent is never invented: a channel is subscribed only when the visitor ticked its box, and
 *   the exact text next to the box is stored with the consent event.
 */

export const POPUP_KINDS = ['classic', 'spin', 'exit_intent', 'timed', 'back_in_stock'] as const;
export type PopupKind = (typeof POPUP_KINDS)[number];
export const POPUP_KIND_LABELS: Record<PopupKind, string> = {
  classic: 'Classic sign-up',
  spin: 'Spin to win',
  exit_intent: 'Exit intent',
  timed: 'Timed or on scroll',
  back_in_stock: 'Back in stock',
};
export const POPUP_STATUSES = ['draft', 'live', 'paused', 'archived'] as const;
export type PopupStatus = (typeof POPUP_STATUSES)[number];

export const POPUP_VARIANT_KEYS = ['A', 'B', 'C'] as const;
export type PopupVariantKey = (typeof POPUP_VARIANT_KEYS)[number];
export type PopupArm = PopupVariantKey | 'void';

export interface PopupTrigger {
  /** load: right away; delay: after N seconds; scroll: after N% of the page; exit: leaving. */
  on: 'load' | 'delay' | 'scroll' | 'exit';
  seconds: number;
  scrollPercent: number;
}

export interface PopupTargeting {
  /** Show only on pages whose address contains one of these (empty = every page). */
  urlContains: string[];
  /** Never on pages whose address contains one of these. */
  urlExcludes: string[];
  device: 'all' | 'mobile' | 'desktop';
  visitors: 'all' | 'new' | 'returning';
  /** Show again after this many days (0 = once per browser session). */
  frequencyDays: number;
  /** Hide from people who signed up here, came from one of our messages, or are subscribed in Shopify. */
  hideForSubscribers: boolean;
}

export interface PopupDesign {
  background: string;
  text: string;
  accent: string;
  /** Where it sits on a computer screen. */
  position: 'center' | 'bottom_left' | 'bottom_right';
  /** On phones: a sheet from the bottom, a centred card or the full screen. */
  mobileLayout: 'sheet' | 'center' | 'full';
  imageUrl: string | null;
}

export interface PopupContent {
  title: string;
  body: string;
  buttonLabel: string;
  successTitle: string;
  successBody: string;
  emailField: 'off' | 'optional' | 'required';
  /** Text next to the WhatsApp tick box; stored with the consent. */
  consentWhatsApp: string;
  /** Text next to the email tick box (when the email field is on). */
  consentEmail: string;
  /** The WhatsApp box must be ticked to send the form. */
  requireWhatsAppConsent: boolean;
}

export interface PopupVariant {
  key: PopupVariantKey;
  /** Share of the shown traffic (any positive numbers; they are normalised). */
  weight: number;
  content: PopupContent;
  design: PopupDesign;
}

export interface PopupPrize {
  label: string;
  weight: number;
  /** A fixed discount code. Null with codePool null = "no prize" slice. */
  code: string | null;
  /** A G2 code pool id: each winner gets their own single-use code, handed out by the worker. */
  codePool: string | null;
}

export interface PopupDefinition {
  kind: PopupKind;
  trigger: PopupTrigger;
  targeting: PopupTargeting;
  variants: PopupVariant[];
  /** Percent of eligible visitors who see nothing (the "void" arm), 0–50. */
  holdoutPercent: number;
  prizes: PopupPrize[];
  /** Tag added to everyone who signs up. */
  tag: string | null;
  /** Accept numbers from outside India too (default India only). */
  international: boolean;
}

export const POPUP_LIMITS = {
  name: 80,
  title: 80,
  body: 300,
  button: 30,
  success: 300,
  consent: 300,
  urlRule: 100,
  urlRules: 10,
  variants: 3,
  prizes: 8,
  prizeLabel: 24,
  code: 40,
  imageUrl: 500,
  frequencyDaysMax: 365,
  delayMax: 300,
  holdoutMax: 50,
} as const;
const L = POPUP_LIMITS;

const HEX_RE = /^#[0-9a-f]{6}$/i;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;
/** A G2 code pool (discount_pools.id). */
const POOL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const DEFAULT_DESIGN: PopupDesign = {
  background: '#ffffff',
  text: '#111111',
  accent: '#1f9d55',
  position: 'center',
  mobileLayout: 'sheet',
  imageUrl: null,
};

const CONSENT_WA =
  'Yes, send me offers and updates on WhatsApp. I can reply STOP at any time to stop them.';
const CONSENT_EMAIL = 'Yes, email me offers and updates. I can unsubscribe at any time.';

function content(over: Partial<PopupContent>): PopupContent {
  return {
    title: 'Get 10% off your first order',
    body: 'Join us on WhatsApp for new launches and members-only offers.',
    buttonLabel: 'Get my code',
    successTitle: 'You are in!',
    successBody: 'Check WhatsApp for a message from us.',
    emailField: 'off',
    consentWhatsApp: CONSENT_WA,
    consentEmail: CONSENT_EMAIL,
    requireWhatsAppConsent: true,
    ...over,
  };
}

/** A sensible starting point for each kind. */
export function defaultPopup(kind: PopupKind): PopupDefinition {
  const base: PopupDefinition = {
    kind,
    trigger: { on: 'delay', seconds: 6, scrollPercent: 50 },
    targeting: {
      urlContains: [],
      urlExcludes: ['/checkout', '/cart'],
      device: 'all',
      visitors: 'all',
      frequencyDays: 7,
      hideForSubscribers: true,
    },
    variants: [{ key: 'A', weight: 1, content: content({}), design: { ...DEFAULT_DESIGN } }],
    holdoutPercent: 0,
    prizes: [],
    tag: 'popup',
    international: false,
  };
  if (kind === 'spin') {
    base.trigger = { on: 'delay', seconds: 8, scrollPercent: 50 };
    base.variants[0]!.content = content({
      title: 'Spin to win a discount',
      body: 'Enter your WhatsApp number and spin. One spin per person.',
      buttonLabel: 'Spin the wheel',
      successTitle: 'You won {prize}!',
      successBody: 'Use the code at checkout. We have also sent it to you on WhatsApp.',
    });
    base.prizes = [
      { label: '5% off', weight: 40, code: 'SPIN5', codePool: null },
      { label: '10% off', weight: 30, code: 'SPIN10', codePool: null },
      { label: 'Free shipping', weight: 20, code: 'FREESHIP', codePool: null },
      { label: '15% off', weight: 8, code: 'SPIN15', codePool: null },
      { label: 'Next time', weight: 2, code: null, codePool: null },
    ];
  } else if (kind === 'exit_intent') {
    base.trigger = { on: 'exit', seconds: 0, scrollPercent: 40 };
    base.variants[0]!.content = content({
      title: 'Wait! Take 10% with you',
      body: 'Leave your WhatsApp number and we will send you the code.',
    });
  } else if (kind === 'timed') {
    base.trigger = { on: 'scroll', seconds: 0, scrollPercent: 50 };
  } else if (kind === 'back_in_stock') {
    base.trigger = { on: 'load', seconds: 0, scrollPercent: 0 };
    base.targeting = {
      ...base.targeting,
      urlContains: ['/products/'],
      urlExcludes: [],
      frequencyDays: 0,
      hideForSubscribers: false,
    };
    base.variants[0]!.content = content({
      title: 'Tell me when it is back',
      body: 'We will message you on WhatsApp as soon as this is back in stock.',
      buttonLabel: 'Notify me',
      successTitle: 'Done!',
      successBody: 'We will message you on WhatsApp when it is back.',
      consentWhatsApp:
        'Yes, message me on WhatsApp when it is back, and send me other offers. Reply STOP any time.',
      requireWhatsAppConsent: true,
    });
    base.tag = 'back-in-stock';
  }
  return base;
}

// ---------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
const num = (v: unknown, min: number, max: number, dflt: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : dflt;
};
const pick = <T extends string>(v: unknown, list: readonly T[], dflt: T): T =>
  (list as readonly unknown[]).includes(v) ? (v as T) : dflt;
const color = (v: unknown, dflt: string) =>
  typeof v === 'string' && HEX_RE.test(v) ? v.toLowerCase() : dflt;

function parseContent(raw: unknown, dflt: PopupContent): PopupContent {
  const c = obj(raw);
  return {
    title: str(c.title, L.title) || dflt.title,
    body: str(c.body, L.body),
    buttonLabel: str(c.buttonLabel, L.button) || dflt.buttonLabel,
    successTitle: str(c.successTitle, L.title) || dflt.successTitle,
    successBody: str(c.successBody, L.success),
    emailField: pick(c.emailField, ['off', 'optional', 'required'] as const, 'off'),
    consentWhatsApp: str(c.consentWhatsApp, L.consent),
    consentEmail: str(c.consentEmail, L.consent),
    requireWhatsAppConsent: c.requireWhatsAppConsent !== false,
  };
}

function parseDesign(raw: unknown): PopupDesign {
  const d = obj(raw);
  const img = str(d.imageUrl, L.imageUrl);
  return {
    background: color(d.background, DEFAULT_DESIGN.background),
    text: color(d.text, DEFAULT_DESIGN.text),
    accent: color(d.accent, DEFAULT_DESIGN.accent),
    position: pick(d.position, ['center', 'bottom_left', 'bottom_right'] as const, 'center'),
    mobileLayout: pick(d.mobileLayout, ['sheet', 'center', 'full'] as const, 'sheet'),
    imageUrl: /^https:\/\/[^\s"'<>]+$/.test(img) ? img : null,
  };
}

const rules = (v: unknown) =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]/) : [])
    .map((x) => str(x, L.urlRule))
    .filter(Boolean)
    .slice(0, L.urlRules);

/** Any stored or submitted shape → a clean definition (unknown fields dropped, numbers clamped). */
export function parsePopupDefinition(raw: unknown): PopupDefinition {
  const r = obj(raw);
  const kind = pick(r.kind, POPUP_KINDS, 'classic');
  const dflt = defaultPopup(kind);
  const t = obj(r.trigger);
  const g = obj(r.targeting);
  const variantsRaw = Array.isArray(r.variants) ? r.variants.slice(0, L.variants) : [];
  const variants: PopupVariant[] = variantsRaw.map((v, i) => {
    const o = obj(v);
    return {
      key: POPUP_VARIANT_KEYS[i]!,
      weight: num(o.weight, 1, 100, 1),
      content: parseContent(o.content, dflt.variants[0]!.content),
      design: parseDesign(o.design),
    };
  });
  const prizes: PopupPrize[] = (Array.isArray(r.prizes) ? r.prizes : [])
    .slice(0, L.prizes)
    .map((p) => {
      const o = obj(p);
      const code = str(o.code, L.code);
      const pool = str(o.codePool, 36).toLowerCase();
      return {
        label: str(o.label, L.prizeLabel),
        weight: num(o.weight, 0, 10_000, 1),
        code: code || null,
        codePool: pool || null,
      };
    });
  const tag = str(r.tag, 40).toLowerCase();
  return {
    kind,
    trigger: {
      on: pick(t.on, ['load', 'delay', 'scroll', 'exit'] as const, dflt.trigger.on),
      seconds: num(t.seconds, 0, L.delayMax, dflt.trigger.seconds),
      scrollPercent: num(t.scrollPercent, 0, 100, dflt.trigger.scrollPercent),
    },
    targeting: {
      urlContains: rules(g.urlContains),
      urlExcludes: rules(g.urlExcludes),
      device: pick(g.device, ['all', 'mobile', 'desktop'] as const, 'all'),
      visitors: pick(g.visitors, ['all', 'new', 'returning'] as const, 'all'),
      frequencyDays: num(g.frequencyDays, 0, L.frequencyDaysMax, dflt.targeting.frequencyDays),
      hideForSubscribers:
        g.hideForSubscribers === undefined
          ? dflt.targeting.hideForSubscribers
          : g.hideForSubscribers === true,
    },
    variants: variants.length ? variants : dflt.variants,
    holdoutPercent: num(r.holdoutPercent, 0, L.holdoutMax, 0),
    prizes: kind === 'spin' ? prizes : [],
    tag: tag || null,
    international: r.international === true,
  };
}

/** Problems a person can fix, in plain words; empty when the pop-up can go live. */
export function validatePopup(def: PopupDefinition): string[] {
  const errs: string[] = [];
  if (!def.variants.length) errs.push('Add at least one version.');
  if (def.variants.length > L.variants) errs.push(`Test at most ${L.variants} versions.`);
  for (const v of def.variants) {
    const w = def.variants.length > 1 ? `Version ${v.key}: ` : '';
    const c = v.content;
    if (!c.title) errs.push(`${w}add a heading.`);
    if (!c.buttonLabel) errs.push(`${w}the button needs a label.`);
    if (!c.consentWhatsApp)
      errs.push(`${w}write the text next to the WhatsApp tick box (what people sign up for).`);
    else if (!/whatsapp/i.test(c.consentWhatsApp))
      errs.push(`${w}the WhatsApp tick box text must say it is about WhatsApp.`);
    else if (!/stop|unsubscribe|opt.?out/i.test(c.consentWhatsApp))
      errs.push(`${w}tell people how to stop (for example "reply STOP any time").`);
    if (c.emailField !== 'off' && !c.consentEmail)
      errs.push(`${w}write the text next to the email tick box.`);
    if (c.emailField !== 'off' && c.consentEmail && !/e-?mail/i.test(c.consentEmail))
      errs.push(`${w}the email tick box text must say it is about email.`);
    for (const [k, val] of [
      ['background', v.design.background],
      ['text', v.design.text],
      ['button', v.design.accent],
    ] as const)
      if (!HEX_RE.test(val)) errs.push(`${w}the ${k} colour must look like #1f9d55.`);
    if (contrast(v.design.background, v.design.text) < 4.5)
      errs.push(`${w}the text is hard to read on the background (contrast under 4.5:1).`);
  }
  if (def.holdoutPercent < 0 || def.holdoutPercent > L.holdoutMax)
    errs.push(`Keep the "show nothing" share between 0 and ${L.holdoutMax}%.`);
  if (def.tag && !TAG_RE.test(def.tag))
    errs.push('Tags use lower-case letters, digits, - and _ (up to 40).');
  if (def.trigger.on === 'delay' && def.trigger.seconds < 1)
    errs.push('Wait at least 1 second, or choose "right away".');
  if (
    def.trigger.on === 'scroll' &&
    (def.trigger.scrollPercent < 5 || def.trigger.scrollPercent > 100)
  )
    errs.push('Choose a scroll depth between 5% and 100%.');
  if (def.kind === 'spin') {
    if (def.prizes.length < 2) errs.push('A wheel needs at least 2 slices.');
    if (def.prizes.length > L.prizes) errs.push(`A wheel can have at most ${L.prizes} slices.`);
    if (!def.prizes.some((p) => p.weight > 0))
      errs.push('At least one slice needs a chance above 0.');
    for (const p of def.prizes) {
      if (!p.label) errs.push('Every slice needs a label.');
      if (p.code && !CODE_RE.test(p.code))
        errs.push(`The code for “${p.label}” uses letters, digits, - and _ only.`);
      if (p.codePool && !POOL_RE.test(p.codePool))
        errs.push(`Choose a code pool for “${p.label}” from the list.`);
      if (p.code && p.codePool)
        errs.push(`“${p.label}” has both a fixed code and a code pool. Pick one.`);
    }
  }
  return [...new Set(errs)];
}

/** WCAG contrast ratio of two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    if (!HEX_RE.test(hex)) return 0;
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

// ---------------------------------------------------------------------------
// Targeting (runs in the browser; this is the reference version)
// ---------------------------------------------------------------------------

export interface PopupVisit {
  url: string;
  mobile: boolean;
  returning: boolean;
  /** When this pop-up was last shown to this browser (ms), or null. */
  lastShownAt: number | null;
  /** Already shown in this browser session. */
  shownThisSession: boolean;
  knownSubscriber: boolean;
  now: number;
}

export function matchesTargeting(t: PopupTargeting, v: PopupVisit): boolean {
  const url = v.url.toLowerCase();
  if (t.urlContains.length && !t.urlContains.some((r) => url.indexOf(r.toLowerCase()) >= 0))
    return false;
  if (t.urlExcludes.some((r) => url.indexOf(r.toLowerCase()) >= 0)) return false;
  if (t.device === 'mobile' && !v.mobile) return false;
  if (t.device === 'desktop' && v.mobile) return false;
  if (t.visitors === 'new' && v.returning) return false;
  if (t.visitors === 'returning' && !v.returning) return false;
  if (t.hideForSubscribers && v.knownSubscriber) return false;
  if (t.frequencyDays === 0) return !v.shownThisSession;
  if (v.lastShownAt !== null && v.now - v.lastShownAt < t.frequencyDays * 86_400_000) return false;
  return true;
}

/** matchesTargeting as ES5 for the public script (kept in step by a test). */
export const MATCH_JS = `function (t, v) {
  var url = String(v.url).toLowerCase(), i, ok;
  if (t.urlContains.length) {
    ok = false;
    for (i = 0; i < t.urlContains.length; i++) if (url.indexOf(t.urlContains[i].toLowerCase()) >= 0) ok = true;
    if (!ok) return false;
  }
  for (i = 0; i < t.urlExcludes.length; i++) if (url.indexOf(t.urlExcludes[i].toLowerCase()) >= 0) return false;
  if (t.device === 'mobile' && !v.mobile) return false;
  if (t.device === 'desktop' && v.mobile) return false;
  if (t.visitors === 'new' && v.returning) return false;
  if (t.visitors === 'returning' && !v.returning) return false;
  if (t.hideForSubscribers && v.knownSubscriber) return false;
  if (t.frequencyDays === 0) return !v.shownThisSession;
  if (v.lastShownAt !== null && v.now - v.lastShownAt < t.frequencyDays * 86400000) return false;
  return true;
}`;

// ---------------------------------------------------------------------------
// A/B split (deterministic)
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit of a string, as 0–9999. Same in the browser (BUCKET_JS). */
export function bucketOf(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 10_000;
}

export const BUCKET_JS = `function (s) {
  var h = 0x811c9dc5, i;
  for (i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % 10000;
}`;

/** Which arm a visitor gets: the holdout share first ("void"), then the versions by weight. */
export function assignArm(
  popupId: string,
  visitorId: string,
  variants: Array<Pick<PopupVariant, 'key' | 'weight'>>,
  holdoutPercent: number,
): PopupArm {
  const b = bucketOf(`${popupId}:${visitorId}`);
  const hold = Math.min(Math.max(holdoutPercent, 0), 50) * 100;
  if (b < hold || !variants.length) return 'void';
  const any = variants.some((v) => v.weight > 0);
  const total = variants.reduce((s, v) => s + Math.max(v.weight, 0), 0) || variants.length;
  const x = ((b - hold) / (10_000 - hold)) * total;
  let acc = 0;
  for (const v of variants) {
    acc += any ? Math.max(v.weight, 0) : 1;
    if (x < acc) return v.key;
  }
  return variants[variants.length - 1]!.key;
}

/** assignArm as ES5 for the script (b = BUCKET_JS of "popupId:visitorId"). */
export const ARM_JS = `function (b, variants, holdout) {
  var hold = Math.min(Math.max(holdout, 0), 50) * 100, total = 0, any = false, i, acc = 0, x;
  if (b < hold || !variants.length) return 'void';
  for (i = 0; i < variants.length; i++) { total += Math.max(variants[i].weight, 0); if (variants[i].weight > 0) any = true; }
  if (!total) total = variants.length;
  x = ((b - hold) / (10000 - hold)) * total;
  for (i = 0; i < variants.length; i++) {
    acc += !any ? 1 : Math.max(variants[i].weight, 0);
    if (x < acc) return variants[i].key;
  }
  return variants[variants.length - 1].key;
}`;

// ---------------------------------------------------------------------------
// Prize draw (server only)
// ---------------------------------------------------------------------------

/** mulberry32: a small seeded generator, numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface PrizeDraw {
  index: number;
  label: string;
  won: boolean;
  code: string | null;
  codePool: string | null;
}

/** One weighted draw. Slices with weight 0 are never drawn. */
export function drawPrize(prizes: PopupPrize[], random: () => number): PrizeDraw | null {
  const total = prizes.reduce((s, p) => s + Math.max(p.weight, 0), 0);
  if (!prizes.length || total <= 0) return null;
  const x = random() * total;
  let acc = 0;
  let idx = prizes.length - 1;
  for (let i = 0; i < prizes.length; i++) {
    const w = Math.max(prizes[i]!.weight, 0);
    if (!w) continue;
    acc += w;
    if (x < acc) {
      idx = i;
      break;
    }
  }
  while (idx > 0 && !(prizes[idx]!.weight > 0)) idx--;
  const p = prizes[idx]!;
  return {
    index: idx,
    label: p.label,
    won: Boolean(p.code || p.codePool),
    code: p.code,
    codePool: p.codePool,
  };
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

export type SignupPhone = { ok: true; e164: string } | { ok: false; error: string };

/** A WhatsApp number from the form. India by default: a 10-digit mobile (6–9…), with or without +91. */
export function normalizeSignupPhone(raw: unknown, international = false): SignupPhone {
  const s = typeof raw === 'string' ? raw.trim().slice(0, 32) : '';
  if (!s) return { ok: false, error: 'Enter your WhatsApp number.' };
  const p = normalizePhone(s, 'IN');
  if (!p.ok) return { ok: false, error: 'Enter a valid mobile number.' };
  if (!international && !/^\+91[6-9]\d{9}$/.test(p.e164))
    return { ok: false, error: 'Enter a 10-digit Indian mobile number.' };
  return { ok: true, e164: p.e164 };
}

export const VISITOR_ID_RE = /^[A-Za-z0-9]{12,40}$/;

/** Bot checks: a filled-in hidden field, or a form sent faster than a person can. */
export function botVerdict(input: {
  honeypot: unknown;
  elapsedMs: number | null;
}): 'ok' | 'honeypot' | 'too_fast' | 'stale' {
  if (typeof input.honeypot === 'string' && input.honeypot.trim()) return 'honeypot';
  if (input.elapsedMs === null) return 'ok';
  if (input.elapsedMs < 1500) return 'too_fast';
  if (input.elapsedMs > 6 * 3_600_000) return 'stale';
  return 'ok';
}

export interface ConsentRecord {
  channel: 'whatsapp' | 'email';
  purpose: 'marketing';
  /** The exact text next to the box the visitor ticked. */
  text: string;
}

/**
 * Consent from the ticks the visitor sent, with the texts from the stored pop-up (never from the
 * browser). Only ticked boxes count; a required WhatsApp box that is not ticked refuses the form.
 */
export function consentFromSubmission(
  c: PopupContent,
  ticks: { whatsapp: unknown; email: unknown },
  hasEmail: boolean,
): { ok: true; records: ConsentRecord[] } | { ok: false; error: string } {
  const wa = ticks.whatsapp === true;
  const em = ticks.email === true;
  if (c.requireWhatsAppConsent && !wa)
    return { ok: false, error: 'Tick the box to get messages on WhatsApp.' };
  const records: ConsentRecord[] = [];
  if (wa && c.consentWhatsApp)
    records.push({ channel: 'whatsapp', purpose: 'marketing', text: c.consentWhatsApp });
  if (em && hasEmail && c.emailField !== 'off' && c.consentEmail)
    records.push({ channel: 'email', purpose: 'marketing', text: c.consentEmail });
  return { ok: true, records };
}

/** The email field, by the version's setting. */
export function signupEmail(
  c: PopupContent,
  raw: unknown,
): { ok: true; email: string | null } | { ok: false; error: string } {
  if (c.emailField === 'off') return { ok: true, email: null };
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s)
    return c.emailField === 'required'
      ? { ok: false, error: 'Enter your email.' }
      : { ok: true, email: null };
  const e = normalizeEmail(s.slice(0, 200));
  return e ? { ok: true, email: e } : { ok: false, error: 'Enter a valid email.' };
}

// ---------------------------------------------------------------------------
// Public config (what the script gets)
// ---------------------------------------------------------------------------

export interface PublicPopup {
  id: string;
  kind: PopupKind;
  version: number;
  trigger: PopupTrigger;
  targeting: PopupTargeting;
  holdout: number;
  international: boolean;
  variants: Array<{
    key: PopupVariantKey;
    weight: number;
    content: PopupContent;
    design: PopupDesign;
  }>;
  /** Wheel slice labels only: never codes or odds. */
  wheel: string[];
}

export function publicPopup(id: string, version: number, def: PopupDefinition): PublicPopup {
  return {
    id,
    kind: def.kind,
    version,
    trigger: def.trigger,
    targeting: def.targeting,
    holdout: def.holdoutPercent,
    international: def.international,
    variants: def.variants.map((v) => ({
      key: v.key,
      weight: v.weight,
      content: v.content,
      design: v.design,
    })),
    wheel: def.kind === 'spin' ? def.prizes.map((p) => p.label) : [],
  };
}

/** One line for the brand's theme (when not installed through the Shopify app embed). */
export function popupSnippet(ingressBase: string, token: string): string {
  return `<script src="${ingressBase.replace(/\/+$/, '')}/popups/${token}.js" async></script>`;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface PopupArmStats {
  arm: PopupArm;
  views: number;
  signups: number;
  orders: number;
  revenue: number;
}

export interface PopupArmReport extends PopupArmStats {
  /** Sign-ups per view, 0–1 (null with no views). */
  conversion: number | null;
  revenuePerView: number | null;
  /** Relative change in conversion against version A. */
  liftVsA: number | null;
}

/** Per-arm numbers in A, B, C, void order. The void arm counts eligible visitors shown nothing. */
export function popupReport(rows: PopupArmStats[]): {
  arms: PopupArmReport[];
  total: PopupArmStats;
} {
  const order: PopupArm[] = ['A', 'B', 'C', 'void'];
  const by = new Map<PopupArm, PopupArmStats>();
  for (const r of rows) {
    const cur = by.get(r.arm) ?? { arm: r.arm, views: 0, signups: 0, orders: 0, revenue: 0 };
    cur.views += r.views;
    cur.signups += r.signups;
    cur.orders += r.orders;
    cur.revenue += r.revenue;
    by.set(r.arm, cur);
  }
  const a = by.get('A');
  const aConv = a && a.views ? a.signups / a.views : null;
  const arms = order
    .filter((k) => by.has(k))
    .map((k) => {
      const s = by.get(k)!;
      const conversion = s.views ? s.signups / s.views : null;
      return {
        ...s,
        revenue: Math.round(s.revenue * 100) / 100,
        conversion,
        revenuePerView: s.views ? Math.round((s.revenue / s.views) * 100) / 100 : null,
        liftVsA:
          k !== 'A' && k !== 'void' && conversion !== null && aConv
            ? (conversion - aConv) / aConv
            : null,
      };
    });
  const total = arms
    .filter((x) => x.arm !== 'void')
    .reduce(
      (t, x) => ({
        ...t,
        views: t.views + x.views,
        signups: t.signups + x.signups,
        orders: t.orders + x.orders,
        revenue: t.revenue + x.revenue,
      }),
      {
        arm: 'A' as PopupArm,
        views: 0,
        signups: 0,
        orders: 0,
        revenue: 0,
      },
    );
  return { arms, total };
}

/** Replies that confirm a double opt-in (a tapped quick-reply button, or typed words). */
export function isDoubleOptInYes(text: string | null | undefined, tappedButton: boolean): boolean {
  const t = (text ?? '').trim().toLowerCase();
  if (/\b(stop|no|nahi|nahin|don'?t|cancel|unsubscribe)\b/.test(t)) return false;
  if (tappedButton) return true;
  return /^(yes|y|yes please|haan|han|ha|ok|okay|confirm|subscribe|sure|👍)[.! ]*$/.test(t);
}
