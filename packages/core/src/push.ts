/**
 * Phone notifications for the team inbox (BUILD-PLAN B10). Each member chooses, per brand,
 * which chats ping their devices; this file holds the rules, the notification text and the
 * guard on where the worker may send a push.
 */

export interface PushPrefs {
  /** New messages in chats assigned to me, and chats someone assigns to me. */
  mine: boolean;
  /** New messages in chats nobody owns yet. */
  unassigned: boolean;
  /** Every new customer message, whoever owns the chat. */
  all: boolean;
  /** Only ping for unassigned/all chats while I am "Taking chats". */
  onlyWhenAvailable: boolean;
  /** Show the message text on the lock screen (otherwise only the customer's name). */
  showPreview: boolean;
}

export const DEFAULT_PUSH_PREFS: PushPrefs = {
  mine: true,
  unassigned: true,
  all: false,
  onlyWhenAvailable: true,
  showPreview: false,
};

/** How long to stay quiet about the same chat for the same person after a push. */
export const PUSH_CHAT_QUIET_SECONDS = 30;
/** Devices that fail this many times in a row are dropped. */
export const PUSH_MAX_FAILURES = 8;
/** Per member and brand. */
export const PUSH_MAX_DEVICES = 10;

export interface PushCandidate {
  userId: string;
  prefs: PushPrefs;
  /** "Taking chats" switch in the inbox. */
  available: boolean;
}

/**
 * Who hears about a new customer message. The chat's owner hears about their own chats whether
 * or not they take new ones; everyone else only while available (if they asked for that).
 */
export function messagePushRecipients(
  candidates: PushCandidate[],
  assignedUserId: string | null,
): string[] {
  const out: string[] = [];
  for (const c of candidates) {
    const awake = c.available || !c.prefs.onlyWhenAvailable;
    const mine = assignedUserId === c.userId;
    if (
      (mine && (c.prefs.mine || c.prefs.all)) ||
      (!assignedUserId && c.prefs.unassigned && awake) ||
      (!mine && c.prefs.all && awake)
    )
      out.push(c.userId);
  }
  return out;
}

/**
 * Push services the worker may POST to. A subscription's endpoint comes from the browser, so it
 * is checked against the services browsers actually use; anything else would let a member make
 * the server call an arbitrary URL. `extraOrigins` is for a local fake service in development.
 */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function isAllowedPushEndpoint(
  endpoint: string,
  extraOrigins: readonly string[] = [],
): boolean {
  if (endpoint.length > 1000) return false;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (extraOrigins.includes(u.origin)) return true;
  return (
    u.protocol === 'https:' &&
    (u.port === '' || u.port === '443') &&
    PUSH_HOSTS.some((r) => r.test(u.hostname))
  );
}

/** The JSON the service worker turns into a notification. Kept small (push bodies max ~4 KB). */
export interface PushPayload {
  title: string;
  body: string;
  /** Path inside the app to open on tap. */
  url: string;
  /** Same tag replaces the earlier notification (one per chat). */
  tag: string;
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function messagePushPayload(p: {
  slug: string;
  brand: string;
  contactId: string;
  contactName: string | null;
  /** Customer messages since the last push about this chat. */
  count: number;
  /** Text of the latest one (null for photos, buttons, carts…). */
  preview: string | null;
  kind?: 'text' | 'media' | 'order' | 'button' | 'form' | 'other';
  showPreview: boolean;
  /** Nobody owns the chat yet: say so, so someone picks it up. */
  unassigned: boolean;
}): PushPayload {
  const who = clip(p.contactName || 'A customer', 40);
  const what =
    p.showPreview && p.preview
      ? clip(p.preview, 140)
      : p.kind === 'order'
        ? 'Sent a cart'
        : p.kind === 'media'
          ? 'Sent a photo or file'
          : p.kind === 'form'
            ? 'Filled in a form'
            : p.count > 1
              ? `${p.count} new messages`
              : 'New message';
  return {
    title: `${who} · ${clip(p.brand, 30)}`,
    body:
      (p.showPreview && p.preview && p.count > 1 ? `(${p.count}) ${what}` : what) +
      (p.unassigned ? ' · nobody has this chat yet' : ''),
    url: `/w/${p.slug}/inbox?c=${p.contactId}`,
    tag: `chat-${p.contactId}`,
  };
}

export function assignedPushPayload(p: {
  slug: string;
  brand: string;
  contactId: string;
  contactName: string | null;
  byName: string | null;
}): PushPayload {
  return {
    title: `New chat for you · ${clip(p.brand, 30)}`,
    body: `${p.byName ? clip(p.byName, 30) : 'A teammate'} assigned you the chat with ${clip(p.contactName || 'a customer', 40)}`,
    url: `/w/${p.slug}/inbox?c=${p.contactId}`,
    tag: `chat-${p.contactId}`,
  };
}

/** A customer is calling the brand's WhatsApp number: open the inbox to answer. */
export function callPushPayload(p: {
  slug: string;
  brand: string;
  contactId: string;
  contactName: string | null;
}): PushPayload {
  return {
    title: `Incoming WhatsApp call · ${clip(p.brand, 30)}`,
    body: `${clip(p.contactName || 'A customer', 40)} is calling. Open the inbox to answer.`,
    url: `/w/${p.slug}/inbox?c=${p.contactId}`,
    tag: `call-${p.contactId}`,
  };
}

export function testPushPayload(slug: string, brand: string): PushPayload {
  return {
    title: `Notifications are on · ${clip(brand, 30)}`,
    body: 'This is how new WhatsApp chats will reach this device.',
    url: `/w/${slug}/settings/notifications`,
    tag: 'nudgely-test',
  };
}

/** What to do with a device after the push service answered. */
export function pushOutcome(status: number): 'ok' | 'gone' | 'retry' | 'drop' {
  if (status >= 200 && status < 300) return 'ok';
  // 404/410: the browser unsubscribed or the subscription expired.
  if (status === 404 || status === 410) return 'gone';
  // 401/403: keys don't match (e.g. VAPID keys changed); 400/413: our bug. Count as failures.
  if (status === 429 || status >= 500 || status === 0) return 'retry';
  return 'drop';
}

/** "Chrome on Android" style label from a user agent, for the devices list. */
export function deviceLabel(ua: string | null | undefined): string {
  const s = ua ?? '';
  const os = /iPhone|iPad|iPod/.test(s)
    ? /iPad/.test(s)
      ? 'iPad'
      : 'iPhone'
    : /Android/.test(s)
      ? 'Android'
      : /Windows/.test(s)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(s)
          ? 'Mac'
          : /Linux|CrOS/.test(s)
            ? /CrOS/.test(s)
              ? 'ChromeOS'
              : 'Linux'
            : null;
  const browser = /Edg\//.test(s)
    ? 'Edge'
    : /SamsungBrowser/.test(s)
      ? 'Samsung Internet'
      : /Firefox\//.test(s)
        ? 'Firefox'
        : /Chrome\//.test(s)
          ? 'Chrome'
          : /Safari\//.test(s)
            ? 'Safari'
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'This browser';
}

/** Reads stored prefs (jsonb or row), filling gaps with the defaults. */
export function pushPrefsFrom(raw: unknown): PushPrefs {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const b = (k: keyof PushPrefs) =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : DEFAULT_PUSH_PREFS[k];
  return {
    mine: b('mine'),
    unassigned: b('unassigned'),
    all: b('all'),
    onlyWhenAvailable: b('onlyWhenAvailable'),
    showPreview: b('showPreview'),
  };
}
