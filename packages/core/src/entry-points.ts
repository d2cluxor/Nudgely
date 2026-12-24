/**
 * Entry points: wa.me links, QR codes and the website chat button (migration 046).
 *
 * Each one opens WhatsApp with a pre-filled message ending in "(ref: CODE)". The customer sends
 * it from their own phone, so the chat proves who they are; the reference says where they came
 * from. An entry point that subscribes must say so in the message itself ("send me offers"), so
 * the customer's own words are the opt-in evidence.
 */

export const ENTRY_KINDS = ['link', 'qr', 'widget'] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const ENTRY_LIMITS = { name: 80, message: 500, code: 12, tag: 40 } as const;

const REF_RE = /\(\s*ref\s*[:-]?\s*([A-Za-z0-9]{2,12})\s*\)/i;

/** The reference a customer's message carries, upper-cased, or null. */
export function parseEntryRef(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = REF_RE.exec(text);
  return m ? m[1]!.toUpperCase() : null;
}

export function prefillText(message: string, code: string): string {
  return `${message.trim()} (ref: ${code})`;
}

/** https://wa.me/<digits>?text=… for a number in E.164. */
export function waMeLink(phoneE164: string, text: string): string {
  const digits = phoneE164.replace(/[^0-9]/g, '');
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

/** A code from a name: "Instagram bio" → "IGBIO"-style, upper-case letters and digits. */
export function suggestCode(name: string, taken: Iterable<string> = []): string {
  const used = new Set(Array.from(taken, (c) => c.toUpperCase()));
  const words = name
    .normalize('NFKD')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let base =
    words.length > 1
      ? words
          .map((w) => w.slice(0, 3))
          .join('')
          .slice(0, 8)
      : (words[0] ?? '').slice(0, 8);
  if (base.length < 2) base = 'LINK';
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const c = `${base.slice(0, 12 - String(i).length)}${i}`;
    if (!used.has(c)) return c;
  }
  return `${base.slice(0, 6)}${Date.now().toString(36).slice(-6).toUpperCase()}`;
}

/** Words that make an opt-in explicit (English and common Hinglish). */
const CONSENT_WORDS =
  /\b(offers?|deals?|updates?|discounts?|sales?|news|subscribe|coupons?|launch(es)?)\b/i;

/** The customer's own words ask for marketing messages (used as opt-in evidence). */
export function isExplicitOptIn(text: string | null | undefined): boolean {
  return (
    !!text &&
    CONSENT_WORDS.test(text) &&
    !/\b(no|don'?t|do not|stop|unsubscribe)\b/i.test(text.replace(REF_RE, ''))
  );
}

export interface EntryPointInput {
  name: string;
  code: string;
  kind: EntryKind;
  message: string;
  subscribes: boolean;
  tag: string | null;
}

export type EntryCheck = { ok: true; value: EntryPointInput } | { ok: false; error: string };

export function validateEntryPoint(raw: {
  name?: unknown;
  code?: unknown;
  kind?: unknown;
  message?: unknown;
  subscribes?: unknown;
  tag?: unknown;
}): EntryCheck {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return { ok: false, error: 'Give it a name, for example “Instagram bio”.' };
  if (name.length > ENTRY_LIMITS.name)
    return { ok: false, error: `Keep the name under ${ENTRY_LIMITS.name} characters.` };
  const code = typeof raw.code === 'string' ? raw.code.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{2,12}$/.test(code))
    return { ok: false, error: 'The code is 2 to 12 letters or digits.' };
  const kind = (ENTRY_KINDS as readonly string[]).includes(String(raw.kind))
    ? (raw.kind as EntryKind)
    : 'link';
  const message = typeof raw.message === 'string' ? raw.message.replace(/\s+/g, ' ').trim() : '';
  if (!message) return { ok: false, error: 'Write the message the customer will send.' };
  if (message.length > ENTRY_LIMITS.message)
    return { ok: false, error: `Keep the message under ${ENTRY_LIMITS.message} characters.` };
  if (parseEntryRef(message))
    return { ok: false, error: 'Leave out “(ref: …)”: it is added for you.' };
  const subscribes = raw.subscribes === true || raw.subscribes === 'on';
  if (subscribes && !CONSENT_WORDS.test(message))
    return {
      ok: false,
      error:
        'To subscribe people, the message must say what they sign up for, for example “Please send me offers and updates on WhatsApp”.',
    };
  const tagRaw =
    typeof raw.tag === 'string' ? raw.tag.trim().toLowerCase().replace(/\s+/g, '-') : '';
  if (tagRaw && !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(tagRaw))
    return { ok: false, error: 'A tag is up to 40 letters, digits, dashes or underscores.' };
  return { ok: true, value: { name, code, kind, message, subscribes, tag: tagRaw || null } };
}

export function defaultEntryMessage(brand: string, subscribes: boolean): string {
  return subscribes
    ? `Hi ${brand}! Please send me offers and updates on WhatsApp.`
    : `Hi ${brand}! I have a question.`;
}

// ---------------------------------------------------------------------------
// Website chat button
// ---------------------------------------------------------------------------

export interface WidgetSettings {
  enabled: boolean;
  entryPointId: string | null;
  greeting: string;
  buttonLabel: string;
  color: string;
  position: 'left' | 'right';
  popupEnabled: boolean;
  popupDelaySeconds: number;
  popupTitle: string;
  popupText: string;
}

export const DEFAULT_WIDGET: WidgetSettings = {
  enabled: false,
  entryPointId: null,
  greeting: 'Hi! 👋 Questions about an order or a product? Chat with us on WhatsApp.',
  buttonLabel: 'Chat with us',
  color: '#1f9d55',
  position: 'right',
  popupEnabled: false,
  popupDelaySeconds: 8,
  popupTitle: 'Get offers on WhatsApp',
  popupText: 'Early access to sales and new launches. Unsubscribe any time by sending STOP.',
};

export type WidgetCheck = { ok: true; value: WidgetSettings } | { ok: false; error: string };

export function validateWidget(raw: Partial<Record<keyof WidgetSettings, unknown>>): WidgetCheck {
  const s = (v: unknown, max: number) =>
    typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const enabled = raw.enabled === true || raw.enabled === 'on';
  const entryPointId =
    typeof raw.entryPointId === 'string' && /^[0-9a-f-]{36}$/i.test(raw.entryPointId)
      ? raw.entryPointId
      : null;
  if (enabled && !entryPointId) return { ok: false, error: 'Choose which link the button opens.' };
  const color =
    typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color)
      ? raw.color.toLowerCase()
      : DEFAULT_WIDGET.color;
  const buttonLabel = s(raw.buttonLabel, 30) || DEFAULT_WIDGET.buttonLabel;
  const delay = Math.round(Number(raw.popupDelaySeconds));
  const popupEnabled = raw.popupEnabled === true || raw.popupEnabled === 'on';
  const popupTitle = s(raw.popupTitle, 60);
  if (popupEnabled && !popupTitle) return { ok: false, error: 'Give the pop-up a title.' };
  return {
    ok: true,
    value: {
      enabled,
      entryPointId,
      greeting: s(raw.greeting, 200),
      buttonLabel,
      color,
      position: raw.position === 'left' ? 'left' : 'right',
      popupEnabled,
      popupDelaySeconds: Number.isFinite(delay)
        ? Math.min(Math.max(delay, 2), 120)
        : DEFAULT_WIDGET.popupDelaySeconds,
      popupTitle,
      popupText: s(raw.popupText, 200),
    },
  };
}

/** The snippet a brand pastes into their website (before </body>). */
export function widgetSnippet(ingressBase: string, token: string): string {
  const base = ingressBase.replace(/\/+$/, '');
  return `<script src="${base}/widget/${token}.js" async></script>`;
}
