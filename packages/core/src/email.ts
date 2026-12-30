/**
 * Marketing and order email (BUILD-PLAN A7, doc 03 F-06, doc 07 §5). Pure helpers: block
 * templates, rendering to HTML and plain text with the footer the bulk-sender rules need,
 * sender-domain checks, and starter templates. Sending lives behind the EmailProvider port.
 */

export const EMAIL_BLOCK_TYPES = [
  'heading',
  'text',
  'button',
  'image',
  'divider',
  'spacer',
  'products',
] as const;
export type EmailBlockType = (typeof EMAIL_BLOCK_TYPES)[number];

export type EmailBlock =
  | { type: 'heading'; text: string }
  | { type: 'text'; text: string }
  | { type: 'button'; text: string; url: string }
  | { type: 'image'; src: string; alt: string; href?: string }
  | { type: 'divider' }
  | { type: 'spacer' }
  /** G4: product cards filled per recipient (recommendations), up to `count`. */
  | { type: 'products'; title: string; count: number; button: string };

/** One product card in a products block (picked for the recipient at send time). */
export interface EmailProductCard {
  title: string;
  url: string | null;
  imageUrl: string | null;
  /** Formatted, e.g. "₹499". */
  price: string | null;
}

export type EmailPurpose = 'marketing' | 'transactional';

export interface EmailTemplateDraft {
  name: string;
  purpose: EmailPurpose;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

export const EMAIL_LIMITS = {
  blocks: 40,
  subject: 150,
  preheader: 200,
  text: 5000,
  name: 80,
} as const;

/** Placeholders a template may use; anything else is shown to the merchant as a problem. */
export const EMAIL_VARIABLES = {
  first_name: 'Customer’s first name (or “there”)',
  shop_name: 'Your brand name',
  shop_url: 'Your store’s address',
  order_name: 'Order number (order emails)',
  order_total: 'Order total (order emails)',
  checkout_url: 'Link back to the cart (cart emails)',
  welcome_code: 'Your welcome discount code',
  discount_code: 'Their own discount code (from the code pool chosen for the send)',
  reorder_url: 'One-tap reorder link (reorder journeys)',
  reorder_product: 'Product due for reorder (reorder journeys)',
  rec_1_title: 'Recommended product 1: name',
  rec_1_url: 'Recommended product 1: link',
  rec_2_title: 'Recommended product 2: name',
  rec_2_url: 'Recommended product 2: link',
  rec_3_title: 'Recommended product 3: name',
  rec_3_url: 'Recommended product 3: link',
} as const;
export type EmailVariable = keyof typeof EMAIL_VARIABLES;

const VAR_RE = /\{\{\s*([a-z0-9_]+)\s*\}\}/g;
const isHttps = (u: string) => /^https:\/\/[^\s<>"']+$/i.test(u);
/** A link may also be a placeholder that becomes a URL ({{checkout_url}}, {{shop_url}}). */
const isLinkValue = (u: string) =>
  isHttps(u) || /^\{\{\s*(checkout_url|shop_url|reorder_url|rec_[1-3]_url)\s*\}\}$/.test(u.trim());

export function parseEmailBlocks(raw: unknown): EmailBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: EmailBlock[] = [];
  for (const b of raw.slice(0, EMAIL_LIMITS.blocks)) {
    if (!b || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    const s = (k: string, max: number = EMAIL_LIMITS.text) =>
      typeof o[k] === 'string' ? (o[k] as string).slice(0, max) : '';
    switch (o.type) {
      case 'heading':
        out.push({ type: 'heading', text: s('text', 200) });
        break;
      case 'text':
        out.push({ type: 'text', text: s('text') });
        break;
      case 'button':
        out.push({ type: 'button', text: s('text', 60), url: s('url', 2000).trim() });
        break;
      case 'image': {
        const href = s('href', 2000).trim();
        out.push({
          type: 'image',
          src: s('src', 2000).trim(),
          alt: s('alt', 200),
          ...(href ? { href } : {}),
        });
        break;
      }
      case 'divider':
      case 'spacer':
        out.push({ type: o.type });
        break;
      case 'products': {
        const n = Math.trunc(Number(o.count));
        out.push({
          type: 'products',
          title: s('title', 200),
          count: Number.isFinite(n) ? Math.min(Math.max(n, 1), 6) : 3,
          button: s('button', 40),
        });
        break;
      }
    }
  }
  return out;
}

/** Problems that stop a template being saved, in plain words. */
export function validateEmailTemplate(t: EmailTemplateDraft): string[] {
  const p: string[] = [];
  if (!t.name.trim()) p.push('Give the email a name.');
  if (!t.subject.trim()) p.push('Write a subject line.');
  if (t.subject.length > EMAIL_LIMITS.subject)
    p.push(`Keep the subject under ${EMAIL_LIMITS.subject} characters.`);
  if (t.preheader.length > EMAIL_LIMITS.preheader)
    p.push(`Keep the preview text under ${EMAIL_LIMITS.preheader} characters.`);
  if (
    !t.blocks.some(
      (b) =>
        ((b.type === 'text' || b.type === 'heading') && b.text.trim()) || b.type === 'products',
    )
  )
    p.push('Add some text to the email.');
  t.blocks.forEach((b, i) => {
    const n = `Block ${i + 1}`;
    if (b.type === 'button') {
      if (!b.text.trim()) p.push(`${n}: the button needs a label.`);
      if (!isLinkValue(b.url)) p.push(`${n}: the button link must start with https://.`);
    }
    if (b.type === 'image') {
      if (!isHttps(b.src)) p.push(`${n}: the image address must start with https://.`);
      if (!b.alt.trim())
        p.push(`${n}: describe the image (shown when images are off, and read by screen readers).`);
      if (b.href && !isLinkValue(b.href)) p.push(`${n}: the image link must start with https://.`);
    }
  });
  const unknown = new Set<string>();
  for (const text of [t.subject, t.preheader, ...t.blocks.flatMap(blockTexts)])
    for (const m of text.matchAll(VAR_RE)) if (!(m[1]! in EMAIL_VARIABLES)) unknown.add(m[1]!);
  if (unknown.size)
    p.push(`Unknown placeholders: ${[...unknown].map((v) => `{{${v}}}`).join(', ')}.`);
  return p;
}

function blockTexts(b: EmailBlock): string[] {
  switch (b.type) {
    case 'heading':
    case 'text':
      return [b.text];
    case 'button':
      return [b.text, b.url];
    case 'image':
      return [b.alt, b.href ?? ''];
    case 'products':
      return [b.title, b.button];
    default:
      return [];
  }
}

/** Placeholders used by a template (to warn when a campaign cannot fill order or cart ones). */
export function emailVariablesUsed(
  t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks'>,
): EmailVariable[] {
  const used = new Set<EmailVariable>();
  for (const text of [t.subject, t.preheader, ...t.blocks.flatMap(blockTexts)])
    for (const m of text.matchAll(VAR_RE))
      if (m[1]! in EMAIL_VARIABLES) used.add(m[1] as EmailVariable);
  return [...used];
}

/** Variables a one-off campaign has no data for. */
export const CAMPAIGN_UNFILLABLE: EmailVariable[] = [
  'order_name',
  'order_total',
  'checkout_url',
  'reorder_url',
  'reorder_product',
];

/** What an email needs from the shop at send time (G2–G4). */
export function emailCommerceNeeds(
  t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks'>,
): {
  discount: boolean;
  recs: number;
  reorder: boolean;
} {
  const used = emailVariablesUsed(t);
  return {
    discount: used.includes('discount_code'),
    recs: emailRecCount(t),
    reorder: used.includes('reorder_url'),
  };
}

/** Does the template show recommended products (a products block or rec_N variables)? */
export function emailRecCount(
  t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks'>,
): number {
  let n = 0;
  for (const b of t.blocks) if (b.type === 'products') n = Math.max(n, b.count);
  for (const v of emailVariablesUsed(t)) {
    const m = /^rec_(\d)_/.exec(v);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return n;
}

export type EmailValues = Partial<Record<EmailVariable, string | null>>;

function fill(text: string, values: EmailValues): string {
  return text.replace(VAR_RE, (_, k: string) => {
    if (k === 'first_name') return values.first_name?.trim() || 'there';
    return values[k as EmailVariable]?.trim() ?? '';
  });
}

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

export interface EmailFooter {
  brand: string;
  /** Postal address (bulk-sender rules and Indian e-commerce rules ask for it). */
  address: string | null;
  /** Marketing: one-click unsubscribe link. Order email: none (a preferences note instead). */
  unsubscribeUrl: string | null;
  privacyUrl?: string | null;
}

export interface RenderedEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  /** Headers for the provider: List-Unsubscribe and the RFC 8058 one-click header (marketing only). */
  headers: Record<string, string>;
}

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;

/**
 * Renders a template for one recipient. `link` rewrites each button or image link (for click
 * tracking); it receives the filled URL. Table layout with inline styles: what email clients
 * render reliably.
 */
export function renderEmail(
  t: Pick<EmailTemplateDraft, 'subject' | 'preheader' | 'blocks' | 'purpose'>,
  values: EmailValues,
  footer: EmailFooter,
  opts: {
    link?: (url: string, index: number) => string;
    accent?: string;
    /** Cards for a products block (G4); the block is left out when there are none. */
    products?: EmailProductCard[];
  } = {},
): RenderedEmail {
  const accent = /^#[0-9a-f]{6}$/i.test(opts.accent ?? '') ? opts.accent! : '#4338ca';
  const subject = fill(t.subject, values).replace(/\s+/g, ' ').trim();
  const preheader = fill(t.preheader, values).replace(/\s+/g, ' ').trim();
  let linkIndex = 0;
  const href = (raw: string) => {
    const url = fill(raw, values).trim();
    if (!isHttps(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) return null;
    return opts.link ? opts.link(url, linkIndex++) : url;
  };
  const html: string[] = [];
  const text: string[] = [];
  for (const b of t.blocks) {
    switch (b.type) {
      case 'heading': {
        const s = fill(b.text, values).trim();
        if (!s) break;
        html.push(
          `<tr><td style="padding:8px 32px 4px;font:700 24px/1.3 ${FONT};color:#111827">${escapeHtml(s)}</td></tr>`,
        );
        text.push(s.toUpperCase());
        break;
      }
      case 'text': {
        const s = fill(b.text, values).trim();
        if (!s) break;
        const paras = s.split(/\n{2,}/).map((p) => escapeHtml(p).replace(/\n/g, '<br>'));
        for (const p of paras)
          html.push(
            `<tr><td style="padding:6px 32px;font:400 16px/1.6 ${FONT};color:#374151">${p}</td></tr>`,
          );
        text.push(s);
        break;
      }
      case 'button': {
        const label = fill(b.text, values).trim();
        const url = href(b.url);
        if (!label || !url) break;
        html.push(
          `<tr><td style="padding:16px 32px"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="border-radius:8px;background:${accent}">` +
            `<a href="${escapeHtml(url)}" style="display:inline-block;padding:14px 28px;font:600 16px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:8px">${escapeHtml(label)}</a>` +
            `</td></tr></table></td></tr>`,
        );
        text.push(`${label}: ${url}`);
        break;
      }
      case 'image': {
        if (!isHttps(b.src)) break;
        const img = `<img src="${escapeHtml(b.src)}" alt="${escapeHtml(fill(b.alt, values))}" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:8px">`;
        const url = b.href ? href(b.href) : null;
        html.push(
          `<tr><td style="padding:8px 32px">${url ? `<a href="${escapeHtml(url)}">${img}</a>` : img}</td></tr>`,
        );
        if (url) text.push(`${fill(b.alt, values)}: ${url}`);
        break;
      }
      case 'divider':
        html.push(
          `<tr><td style="padding:16px 32px"><div style="border-top:1px solid #e5e7eb;height:1px;line-height:1px">&nbsp;</div></td></tr>`,
        );
        text.push('---');
        break;
      case 'spacer':
        html.push(`<tr><td style="height:24px;line-height:24px">&nbsp;</td></tr>`);
        break;
      case 'products': {
        const cards = (opts.products ?? []).slice(0, b.count);
        if (!cards.length) break;
        const title = fill(b.title, values).trim();
        if (title) {
          html.push(
            `<tr><td style="padding:16px 32px 4px;font:700 18px/1.3 ${FONT};color:#111827">${escapeHtml(title)}</td></tr>`,
          );
          text.push(title);
        }
        const label = fill(b.button, values).trim() || 'Shop now';
        const cells: string[] = [];
        for (const c of cards) {
          const url = c.url ? href(c.url) : null;
          const img =
            c.imageUrl && isHttps(c.imageUrl)
              ? `<img src="${escapeHtml(c.imageUrl)}" alt="${escapeHtml(c.title)}" width="160" style="display:block;width:100%;max-width:160px;height:auto;border:0;border-radius:6px">`
              : '';
          const name = `<div style="padding-top:8px;font:600 14px/1.4 ${FONT};color:#111827">${escapeHtml(c.title)}</div>`;
          const price = c.price
            ? `<div style="font:400 14px/1.4 ${FONT};color:#374151">${escapeHtml(c.price)}</div>`
            : '';
          const cta = url
            ? `<div style="padding-top:8px"><a href="${escapeHtml(url)}" style="font:600 14px/1 ${FONT};color:${accent};text-decoration:none">${escapeHtml(label)} &rarr;</a></div>`
            : '';
          const pic = url && img ? `<a href="${escapeHtml(url)}">${img}</a>` : img;
          cells.push(
            `<td valign="top" width="33%" style="padding:8px;width:33%">${pic}${name}${price}${cta}</td>`,
          );
          text.push(`${c.title}${c.price ? ` (${c.price})` : ''}${url ? `: ${url}` : ''}`);
        }
        // Three cards per row.
        const rows: string[] = [];
        for (let i = 0; i < cells.length; i += 3)
          rows.push(`<tr>${cells.slice(i, i + 3).join('')}</tr>`);
        html.push(
          `<tr><td style="padding:4px 24px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows.join('')}</table></td></tr>`,
        );
        break;
      }
    }
  }
  const brand = footer.brand.trim() || 'this store';
  const why =
    t.purpose === 'marketing'
      ? `You’re getting this because you agreed to hear from ${brand}.`
      : `This is about your order with ${brand}.`;
  const fParts = [escapeHtml(why)];
  const tParts = [why];
  if (footer.address?.trim()) {
    fParts.push(escapeHtml(footer.address.trim()));
    tParts.push(footer.address.trim());
  }
  const links: string[] = [];
  const tLinks: string[] = [];
  if (footer.unsubscribeUrl) {
    links.push(
      `<a href="${escapeHtml(footer.unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a>`,
    );
    tLinks.push(`Unsubscribe: ${footer.unsubscribeUrl}`);
  }
  if (footer.privacyUrl && isHttps(footer.privacyUrl)) {
    links.push(
      `<a href="${escapeHtml(footer.privacyUrl)}" style="color:#6b7280">Privacy notice</a>`,
    );
    tLinks.push(`Privacy notice: ${footer.privacyUrl}`);
  }
  if (links.length) fParts.push(links.join(' · '));
  tParts.push(...tLinks);

  const doc =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><title>${escapeHtml(subject)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f3f4f6">` +
    (preheader
      ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(preheader)}${'&#847;&zwnj;&nbsp;'.repeat(30)}</div>`
      : '') +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:12px">` +
    `<tr><td style="padding:28px 32px 8px;font:700 18px/1.2 ${FONT};color:${accent}">${escapeHtml(brand)}</td></tr>` +
    html.join('') +
    `<tr><td style="height:24px">&nbsp;</td></tr></table>` +
    `<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px">` +
    `<tr><td style="padding:16px 32px;font:400 12px/1.6 ${FONT};color:#6b7280;text-align:center">${fParts.join('<br>')}</td></tr></table>` +
    `</td></tr></table></body></html>`;

  const headers: Record<string, string> = {};
  if (t.purpose === 'marketing' && footer.unsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${footer.unsubscribeUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }
  return {
    subject,
    preheader,
    html: doc,
    text: [...text, '', '—', ...tParts].join('\n\n').replace(/\n{3,}/g, '\n\n'),
    headers,
  };
}

// ---------------------------------------------------------------------------
// Sender domains
// ---------------------------------------------------------------------------

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A domain from what the merchant typed ("https://Mail.Brand.in/" → "mail.brand.in"), or null. */
export function normaliseDomain(input: string): string | null {
  const d = input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
  if (!DOMAIN_RE.test(d)) return null;
  if (/(^|\.)(gmail|yahoo|outlook|hotmail|rediffmail|icloud|live)\.(com|in|co\.in)$/.test(d))
    return null;
  return d;
}

/** The organisational domain (where DMARC lives): mail.brand.co.in → brand.co.in. */
export function organisationalDomain(domain: string): string {
  const parts = domain.split('.');
  const twoLevel = /^(co|net|org|gov|ac|edu|firm|gen|ind)\.(in|uk)$|^com\.(au|br|sg)$/;
  const last2 = parts.slice(-2).join('.');
  return twoLevel.test(last2) && parts.length >= 3 ? parts.slice(-3).join('.') : last2;
}

/** A subdomain keeps marketing reputation apart from the brand's everyday mail. */
export function isSubdomain(domain: string): boolean {
  return domain !== organisationalDomain(domain);
}

export interface DmarcState {
  present: boolean;
  policy: 'none' | 'quarantine' | 'reject' | null;
}

/** Reads the DMARC TXT record(s) published at _dmarc.<organisational domain>. */
export function parseDmarc(txtRecords: string[][]): DmarcState {
  const rec = txtRecords
    .map((chunks) => chunks.join(''))
    .find((r) => /^v=DMARC1\b/i.test(r.trim()));
  if (!rec) return { present: false, policy: null };
  const p = /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)/i.exec(rec)?.[1]?.toLowerCase();
  return { present: true, policy: (p as DmarcState['policy']) ?? null };
}

export const SUGGESTED_DMARC = (orgDomain: string) => ({
  type: 'TXT' as const,
  name: `_dmarc.${orgDomain}`,
  value: `v=DMARC1; p=none; rua=mailto:dmarc@${orgDomain}`,
});

export interface DnsRecord {
  /** What it is for, in plain words. */
  purpose: 'DKIM' | 'SPF' | 'Return path' | 'DMARC' | 'Tracking' | string;
  type: 'TXT' | 'CNAME' | 'MX';
  name: string;
  value: string;
  priority?: number;
  status: 'verified' | 'pending' | 'failed' | 'not_started';
}

/**
 * Doc 07 §5.2: sendable only when DKIM is verified, SPF (return path) is verified, and a DMARC
 * record exists on the organisational domain.
 */
export function domainSendable(
  records: DnsRecord[],
  dmarc: DmarcState,
): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const dkim = records.filter((r) => r.purpose === 'DKIM');
  const spf = records.filter((r) => r.purpose === 'SPF');
  if (!dkim.length || dkim.some((r) => r.status !== 'verified')) missing.push('DKIM');
  if (!spf.length || spf.some((r) => r.status !== 'verified')) missing.push('SPF');
  if (!dmarc.present) missing.push('DMARC');
  return { ok: missing.length === 0, missing };
}

/**
 * Warm-up for a new sending domain (doc 07 §5.6): 500 marketing emails on day one, doubling
 * each day, no cap after two weeks.
 */
export function warmupDailyCap(connectedAt: Date | null, now: Date = new Date()): number | null {
  if (!connectedAt) return 500;
  const days = Math.floor((now.getTime() - connectedAt.getTime()) / 86_400_000);
  if (days >= 14) return null;
  return 500 * 2 ** Math.max(0, days);
}

/** Complaint rate over 7 days that pauses marketing email (doc 07 §5.6), with a minimum sample. */
export const COMPLAINT_PAUSE = { rate: 0.002, minDelivered: 500, warnRate: 0.001 } as const;

export function complaintVerdict(delivered: number, complaints: number): 'ok' | 'warn' | 'pause' {
  if (delivered < COMPLAINT_PAUSE.minDelivered) return complaints >= 3 ? 'warn' : 'ok';
  const rate = complaints / delivered;
  if (rate > COMPLAINT_PAUSE.rate) return 'pause';
  if (rate > COMPLAINT_PAUSE.warnRate) return 'warn';
  return 'ok';
}

/** "Brand <hello@mail.brand.in>" with the display name made header-safe. */
export function formatFrom(name: string, address: string): string {
  const n = name
    .replace(/[\r\n"<>]/g, '')
    .trim()
    .slice(0, 60);
  return n ? `"${n}" <${address}>` : address;
}

export function isEmailAddress(s: string): boolean {
  return /^[^\s@<>"',;]{1,64}@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(s.trim()) && s.length <= 254;
}

// ---------------------------------------------------------------------------
// Starter templates
// ---------------------------------------------------------------------------

export const STARTER_EMAILS: Array<EmailTemplateDraft & { key: string; pitch: string }> = [
  {
    key: 'welcome',
    name: 'Welcome',
    pitch: 'Say hello to new subscribers and give them their welcome code.',
    purpose: 'marketing',
    subject: 'Welcome to {{shop_name}}, {{first_name}}',
    preheader: 'A little something for your first order inside.',
    blocks: [
      { type: 'heading', text: 'Welcome, {{first_name}}!' },
      {
        type: 'text',
        text: 'Thanks for joining {{shop_name}}. You’ll be the first to hear about new launches, restocks and offers.\n\nHere’s a code for your first order: {{welcome_code}}',
      },
      { type: 'button', text: 'Start shopping', url: '{{shop_url}}' },
    ],
  },
  {
    key: 'new_launch',
    name: 'New launch',
    pitch: 'Announce a new product or collection to your subscribers.',
    purpose: 'marketing',
    subject: 'Just landed at {{shop_name}}',
    preheader: 'Be the first to see what’s new.',
    blocks: [
      { type: 'heading', text: 'Something new is here' },
      {
        type: 'text',
        text: 'Hi {{first_name}}, our newest collection is live. It sold out last time, so take a look while sizes last.',
      },
      { type: 'button', text: 'See what’s new', url: '{{shop_url}}' },
    ],
  },
  {
    key: 'cart_reminder',
    name: 'Cart reminder',
    pitch: 'For the abandoned-cart journey: bring shoppers back to their cart.',
    purpose: 'marketing',
    subject: '{{first_name}}, you left something behind',
    preheader: 'Your cart is saved for you.',
    blocks: [
      { type: 'heading', text: 'Still thinking it over?' },
      {
        type: 'text',
        text: 'Your cart at {{shop_name}} is saved. Pick up where you left off, before your items sell out.',
      },
      { type: 'button', text: 'Back to my cart', url: '{{checkout_url}}' },
    ],
  },
  {
    key: 'order_confirmation',
    name: 'Order confirmation',
    pitch:
      'An order email: confirm what they bought (sent to customers who agreed to order updates).',
    purpose: 'transactional',
    subject: 'Order {{order_name}} confirmed',
    preheader: 'Thanks for shopping with {{shop_name}}.',
    blocks: [
      { type: 'heading', text: 'Thanks for your order, {{first_name}}' },
      {
        type: 'text',
        text: 'We’ve got your order {{order_name}} for {{order_total}}. We’ll email you again when it ships.',
      },
      { type: 'button', text: 'Visit the store', url: '{{shop_url}}' },
    ],
  },
];
