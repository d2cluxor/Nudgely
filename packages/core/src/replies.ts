/**
 * Minimal inbound processing (doc 07 §4, FR-INB-*, FR-CNS-007). Opt-out keywords withdraw
 * consent; opt-in keywords re-subscribe; button and quick replies are stored against the
 * message they answer. No inbox, no composer (FR-INB-007).
 */
export type KeywordAction = 'optout_marketing' | 'optout_all' | 'optin_marketing';
export type KeywordMatch = 'exact' | 'prefix';
export type InboundIntent =
  'stop' | 'start' | 'button_reply' | 'quick_reply' | 'free_text' | 'other';

export interface KeywordRule {
  matchType: KeywordMatch;
  pattern: string;
  action: KeywordAction;
}

/**
 * Defaults from doc 07 §4 (HYPOTHESIS; editable per workspace). Single words match the whole
 * message only; phrases also match at the start ("stop sending these"). "Don't stop my
 * delivery" never opts out.
 */
export const DEFAULT_KEYWORD_RULES: KeywordRule[] = [
  ...['stop all', 'stop everything', 'सब बंद'].map((p) => ({
    matchType: 'exact' as const,
    pattern: p,
    action: 'optout_all' as const,
  })),
  ...[
    'stop',
    'unsubscribe',
    'opt out',
    'optout',
    'cancel alerts',
    'end',
    'quit',
    'रुको',
    'बंद करो',
    'बंद',
    'band karo',
    'band',
    'mat bhejo',
    'nahi chahiye',
  ].map((p) => ({ matchType: 'exact' as const, pattern: p, action: 'optout_marketing' as const })),
  ...['stop sending', 'please stop', 'stop promotions', 'stop messaging'].map((p) => ({
    matchType: 'prefix' as const,
    pattern: p,
    action: 'optout_marketing' as const,
  })),
  ...['start', 'subscribe', 'unstop', 'shuru'].map((p) => ({
    matchType: 'exact' as const,
    pattern: p,
    action: 'optin_marketing' as const,
  })),
];

/** Button payloads our templates use for the "Stop promotions" / "Resubscribe" quick replies. */
export const PAYLOAD_ACTIONS: Record<string, KeywordAction> = {
  'optout:marketing': 'optout_marketing',
  'optin:marketing': 'optin_marketing',
};

/** Lower-case, trimmed, punctuation and emoji stripped, spaces collapsed. */
export function normaliseKeyword(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function validKeywordPattern(p: string): string | null {
  const n = normaliseKeyword(p);
  return n.length >= 2 && n.length <= 64 ? n : null;
}

export interface InboundInput {
  type: 'text' | 'button' | 'interactive' | string;
  text?: string | null;
  /** Quick-reply button payload (or interactive reply id). */
  payload?: string | null;
}

export interface Classification {
  intent: InboundIntent;
  action: KeywordAction | null;
  matched: string | null;
}

/**
 * Decide what an inbound message means. Exact rules beat prefix rules; `optout_all` beats
 * `optout_marketing` when both match; custom rules are checked alongside the defaults.
 */
export function classifyInbound(msg: InboundInput, rules: KeywordRule[]): Classification {
  const isButton = msg.type === 'button' || msg.type === 'interactive';
  const payloadAction = msg.payload ? PAYLOAD_ACTIONS[msg.payload] : undefined;
  if (payloadAction)
    return {
      intent: payloadAction === 'optin_marketing' ? 'start' : 'stop',
      action: payloadAction,
      matched: msg.payload!,
    };

  const text = normaliseKeyword(msg.text ?? '');
  if (text) {
    const rank = (a: KeywordAction) => (a === 'optout_all' ? 0 : a === 'optout_marketing' ? 1 : 2);
    const hits = rules
      .map((r) => ({ r, p: normaliseKeyword(r.pattern) }))
      .filter(
        ({ r, p }) => p && (text === p || (r.matchType === 'prefix' && text.startsWith(`${p} `))),
      )
      .sort(
        (a, b) =>
          Number(b.p === text) - Number(a.p === text) || rank(a.r.action) - rank(b.r.action),
      );
    const hit = hits[0];
    if (hit)
      return {
        intent: hit.r.action === 'optin_marketing' ? 'start' : 'stop',
        action: hit.r.action,
        matched: hit.p,
      };
  }
  if (isButton)
    return {
      intent: msg.type === 'button' ? 'quick_reply' : 'button_reply',
      action: null,
      matched: null,
    };
  if (msg.type === 'text') return { intent: 'free_text', action: null, matched: null };
  return { intent: 'other', action: null, matched: null };
}

/**
 * Confirmation replies after an opt-out / opt-in keyword (FR-INB-003, doc 07 §4). Sent as a
 * free-form service message: the customer has just written, so the 24-hour window is open.
 * `{brand}` is the workspace name. Defaults are doc 07's text; merchants can edit or turn off.
 */
export const AUTO_REPLY_ACTIONS: KeywordAction[] = [
  'optout_marketing',
  'optout_all',
  'optin_marketing',
];
export const AUTO_REPLY_DEFAULTS: Record<KeywordAction, string> = {
  optout_marketing:
    "You won't get offers from {brand} on WhatsApp anymore. Order updates will still come. Reply START to subscribe again.",
  optout_all:
    "You won't get any more WhatsApp messages from {brand}, including order updates. Reply START to get offers again.",
  optin_marketing:
    "You're subscribed to offers from {brand} on WhatsApp again. Reply STOP any time to opt out.",
};
export const AUTO_REPLY_MAX = 600;

export interface AutoReplySettings {
  enabled: boolean;
  texts: Record<KeywordAction, string>;
}

/** Read the stored `messaging_policies.auto_replies` value, filling in defaults. */
export function autoReplySettings(raw: unknown): AutoReplySettings {
  const o =
    raw && typeof raw === 'object'
      ? (raw as { enabled?: unknown; texts?: Record<string, unknown> })
      : {};
  const texts = { ...AUTO_REPLY_DEFAULTS };
  for (const a of AUTO_REPLY_ACTIONS) {
    const t = o.texts?.[a];
    if (typeof t === 'string' && t.trim()) texts[a] = t.trim().slice(0, AUTO_REPLY_MAX);
  }
  return { enabled: o.enabled !== false, texts };
}

/** The text to send, or null when replies are off. */
export function autoReplyText(
  settings: AutoReplySettings,
  action: KeywordAction,
  brand: string,
): string | null {
  if (!settings.enabled) return null;
  return settings.texts[action].replace(/\{brand\}/g, brand.trim() || 'us');
}
