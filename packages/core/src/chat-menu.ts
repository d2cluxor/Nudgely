/**
 * The chat menu: when a customer writes "hi" or "menu", WhatsApp shows a list of choices
 * (track my order, returns, talk to a person, ...). Choosing one sends an answer at once.
 */
import type { InteractiveMessage } from './interactive';
import { INTERACTIVE_LIMITS } from './interactive';

export const MENU_ACTIONS = ['track_order', 'returns', 'human', 'reply'] as const;
export type MenuAction = (typeof MENU_ACTIONS)[number];

export const MENU_ACTION_LABELS: Record<MenuAction, string> = {
  track_order: 'Show their latest order and tracking',
  returns: 'Send the returns text',
  human: 'Hand the chat to the team',
  reply: 'Send a fixed reply',
};

export interface MenuItem {
  id: string;
  title: string;
  description?: string;
  action: MenuAction;
  /** For action 'reply'. */
  reply?: string;
}

export interface ChatMenuSettings {
  enabled: boolean;
  greeting: string;
  buttonLabel: string;
  /** Messages that open the menu (compared after trimming, lower case, no punctuation). */
  triggers: string[];
  items: MenuItem[];
  returnsText: string;
  humanText: string;
  noOrderText: string;
}

export const MENU_PAYLOAD_PREFIX = 'menu:';
export const MENU_TEXT_MAX = 1000;
/** STOP/START words belong to consent and are never menu triggers. */
const RESERVED = new Set(['stop', 'start', 'unsubscribe', 'stop all', 'subscribe']);

export const DEFAULT_CHAT_MENU: ChatMenuSettings = {
  enabled: false,
  greeting: 'Hi! 👋 How can we help you today? Tap “See options” and choose one.',
  buttonLabel: 'See options',
  triggers: ['hi', 'hello', 'hey', 'menu', 'help', 'hii', 'namaste'],
  items: [
    {
      id: 'track',
      title: 'Track my order',
      description: 'Status and tracking link',
      action: 'track_order',
    },
    {
      id: 'returns',
      title: 'Returns & exchange',
      description: 'How to return or exchange',
      action: 'returns',
    },
    {
      id: 'human',
      title: 'Talk to a person',
      description: 'Our team replies soon',
      action: 'human',
    },
  ],
  returnsText:
    'You can return or exchange most items within 7 days of delivery. Reply with your order number and the reason, and we will arrange a pickup.',
  humanText: 'Thanks! Someone from our team will reply here shortly.',
  noOrderText:
    'We could not find an order for this number. Reply with your order number and we will check.',
};

const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

const clip = (v: unknown, max: number, fallback: string) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback;

/** Normalise stored settings (jsonb) over the defaults. */
export function chatMenuSettings(raw: unknown): ChatMenuSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_CHAT_MENU;
  const items = Array.isArray(o.items)
    ? (o.items as Array<Record<string, unknown>>)
        .map((x, i): MenuItem | null => {
          const action = MENU_ACTIONS.includes(x?.action as MenuAction)
            ? (x.action as MenuAction)
            : null;
          const title = clip(x?.title, INTERACTIVE_LIMITS.rowTitle, '');
          if (!action || !title) return null;
          const id =
            typeof x.id === 'string' && /^[a-z0-9_-]{1,32}$/.test(x.id) ? x.id : `item${i + 1}`;
          const description = clip(x?.description, INTERACTIVE_LIMITS.rowDescription, '');
          const reply = clip(x?.reply, MENU_TEXT_MAX, '');
          return {
            id,
            title,
            action,
            ...(description ? { description } : {}),
            ...(reply ? { reply } : {}),
          };
        })
        .filter((x): x is MenuItem => !!x)
        .slice(0, INTERACTIVE_LIMITS.maxRows)
    : d.items;
  const triggers = Array.isArray(o.triggers)
    ? [
        ...new Set(
          (o.triggers as unknown[])
            .map((t) => (typeof t === 'string' ? norm(t) : ''))
            .filter((t) => t && !RESERVED.has(t)),
        ),
      ].slice(0, 20)
    : d.triggers;
  return {
    enabled: o.enabled === true,
    greeting: clip(o.greeting, INTERACTIVE_LIMITS.body, d.greeting),
    buttonLabel: clip(o.buttonLabel, INTERACTIVE_LIMITS.listButton, d.buttonLabel),
    triggers,
    items: items.length ? items : d.items,
    returnsText: clip(o.returnsText, MENU_TEXT_MAX, d.returnsText),
    humanText: clip(o.humanText, MENU_TEXT_MAX, d.humanText),
    noOrderText: clip(o.noOrderText, MENU_TEXT_MAX, d.noOrderText),
  };
}

/** Problems with settings a person typed (empty when they can be saved). */
export function validateChatMenu(s: ChatMenuSettings): string[] {
  const errs: string[] = [];
  if (!s.items.length) errs.push('Add at least one option.');
  for (const i of s.items)
    if (i.action === 'reply' && !i.reply) errs.push(`“${i.title}” sends a fixed reply: write it.`);
  const ids = new Set(s.items.map((i) => i.id));
  if (ids.size !== s.items.length) errs.push('Two options have the same id.');
  if (s.enabled && !s.triggers.length)
    errs.push('Add at least one word that opens the menu, like “menu”.');
  return errs;
}

export function isMenuTrigger(text: string | null | undefined, s: ChatMenuSettings): boolean {
  if (!s.enabled || !text) return false;
  return s.triggers.includes(norm(text));
}

/** The list message that shows the menu. */
export function menuMessage(s: ChatMenuSettings, brandName?: string): InteractiveMessage {
  return {
    kind: 'list',
    ...(brandName ? { header: brandName.slice(0, INTERACTIVE_LIMITS.header) } : {}),
    body: s.greeting,
    button: s.buttonLabel,
    sections: [
      {
        rows: s.items.map((i) => ({
          id: `${MENU_PAYLOAD_PREFIX}${i.id}`,
          title: i.title,
          ...(i.description ? { description: i.description } : {}),
        })),
      },
    ],
  };
}

/** The menu item a list reply chose, if it came from the menu. */
export function menuItemForPayload(
  payload: string | null | undefined,
  s: ChatMenuSettings,
): MenuItem | null {
  if (!payload?.startsWith(MENU_PAYLOAD_PREFIX)) return null;
  const id = payload.slice(MENU_PAYLOAD_PREFIX.length);
  return s.items.find((i) => i.id === id) ?? null;
}

export interface MenuOrder {
  name: string;
  status: string;
  trackingUrl?: string | null;
  carrier?: string | null;
}

/** Text answer for "track my order". */
export function orderStatusText(order: MenuOrder | null, s: ChatMenuSettings): string {
  if (!order) return s.noOrderText;
  const lines = [`Your order ${order.name}: ${order.status}.`];
  if (order.trackingUrl)
    lines.push(`Track it${order.carrier ? ` with ${order.carrier}` : ''}: ${order.trackingUrl}`);
  lines.push('Reply “menu” for more options.');
  return lines.join('\n');
}
