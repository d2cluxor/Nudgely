/**
 * Release notes (E9, migration 088): the rules that need no database. A small, safe markdown
 * subset for the note body, the form checks the console uses, and the email and push a brand
 * owner gets when staff choose to send a notice.
 *
 * The markdown is parsed into a tree of plain text pieces; nothing in the body is ever passed
 * through as HTML. The web app renders the tree as React elements, and `releaseMarkdownToHtml`
 * (emails, tests) escapes every piece of text.
 */

export const RELEASE_CATEGORIES = ['new', 'improved', 'fixed', 'action_needed'] as const;
export type ReleaseCategory = (typeof RELEASE_CATEGORIES)[number];

export const RELEASE_CATEGORY_LABELS: Record<ReleaseCategory, string> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
  action_needed: 'Action needed',
};

export const RELEASE_STATUSES = ['draft', 'scheduled', 'published', 'unpublished'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

/** Plan codes a note can be limited to ('trial' = brands on the free trial). */
export const RELEASE_PLAN_CODES = ['trial', 'starter', 'growth', 'scale', 'enterprise'] as const;
export type ReleasePlanCode = (typeof RELEASE_PLAN_CODES)[number];

export const RELEASE_LIMITS = { title: 140, summary: 300, body: 20_000, docsUrl: 500 } as const;

// ---------------------------------------------------------------------------------------------
// Markdown subset: # headings, - / * / 1. lists, **bold**, `code`, [text](link), paragraphs.
// ---------------------------------------------------------------------------------------------

export type MdInline =
  | { t: 'text'; v: string }
  | { t: 'bold'; c: MdInline[] }
  | { t: 'code'; v: string }
  | { t: 'link'; href: string; c: MdInline[] };

export type MdBlock =
  | { t: 'h'; level: 2 | 3 | 4; c: MdInline[] }
  | { t: 'p'; c: MdInline[] }
  | { t: 'ul' | 'ol'; items: MdInline[][] };

/** Attributes every rendered link gets (opens in a new tab, no window.opener, no referrer). */
export const MD_LINK_REL = 'noopener noreferrer nofollow';

/**
 * A link target we allow: https/http, mailto, or a path on this site ("/..." but not "//...").
 * Anything else (javascript:, data:, vbscript:, protocol-relative) is shown as plain text.
 */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href || href.length > 500 || /[\s<>"'`\\]/.test(href)) return null;
  // Control characters can hide a scheme ("java\tscript:"), so refuse them outright.
  for (const ch of href) if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) return null;
  if (/^https?:\/\/[^/]/i.test(href)) return href;
  if (/^mailto:[^/]/i.test(href)) return href;
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  return null;
}

function pushText(out: MdInline[], v: string) {
  if (!v) return;
  const last = out[out.length - 1];
  if (last && last.t === 'text') last.v += v;
  else out.push({ t: 'text', v });
}

export function parseInline(s: string, depth = 0): MdInline[] {
  const out: MdInline[] = [];
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    if (rest.startsWith('`')) {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        out.push({ t: 'code', v: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (rest.startsWith('**') && depth < 3) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        out.push({ t: 'bold', c: parseInline(s.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }
    if (rest.startsWith('[') && depth < 3) {
      const m = /^\[([^\]\n]{1,300})\]\(((?:[^()\s]|\([^()\s]*\)){1,500})\)/.exec(rest);
      if (m) {
        const href = safeHref(m[2]!);
        if (href) out.push({ t: 'link', href, c: parseInline(m[1]!, depth + 1) });
        else pushText(out, m[1]!);
        i += m[0].length;
        continue;
      }
    }
    pushText(out, s[i]!);
    i++;
  }
  return out;
}

/** Parses the body into blocks. Never throws; unknown syntax stays as text. */
export function parseReleaseMarkdown(md: string): MdBlock[] {
  const lines = md.replace(/\r\n?/g, '\n').slice(0, RELEASE_LIMITS.body).split('\n');
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  let list: { t: 'ul' | 'ol'; items: MdInline[][] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ t: 'p', c: parseInline(para.join(' ')) });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushPara();
      flushList();
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({
        t: 'h',
        level: (h[1]!.length + 1) as 2 | 3 | 4,
        c: parseInline(h[2]!.replace(/\s+#+$/, '')),
      });
      continue;
    }
    const ul = /^[-*]\s+(.+)$/.exec(line);
    const ol = /^\d{1,3}[.)]\s+(.+)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const t = ul ? 'ul' : 'ol';
      if (!list || list.t !== t) {
        flushList();
        list = { t, items: [] };
      }
      list.items.push(parseInline((ul ?? ol)![1]!));
      continue;
    }
    if (list) flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

export function escapeHtmlText(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function inlineHtml(c: MdInline[]): string {
  return c
    .map((x) => {
      switch (x.t) {
        case 'text':
          return escapeHtmlText(x.v);
        case 'code':
          return `<code>${escapeHtmlText(x.v)}</code>`;
        case 'bold':
          return `<strong>${inlineHtml(x.c)}</strong>`;
        case 'link':
          return `<a href="${escapeHtmlText(x.href)}" rel="${MD_LINK_REL}" target="_blank">${inlineHtml(x.c)}</a>`;
      }
    })
    .join('');
}

/** HTML for the body: every piece of text escaped, only the tags above. */
export function releaseMarkdownToHtml(md: string): string {
  return parseReleaseMarkdown(md)
    .map((b) => {
      if (b.t === 'h') return `<h${b.level}>${inlineHtml(b.c)}</h${b.level}>`;
      if (b.t === 'p') return `<p>${inlineHtml(b.c)}</p>`;
      return `<${b.t}>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</${b.t}>`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// Console form
// ---------------------------------------------------------------------------------------------

export class ReleaseNoteError extends Error {
  constructor(
    public readonly code: 'invalid' | 'forbidden' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ReleaseNoteError';
  }
}

export interface ReleaseNoteInput {
  title?: unknown;
  noteDate?: unknown;
  category?: unknown;
  summary?: unknown;
  body?: unknown;
  docsUrl?: unknown;
  audience?: unknown;
  audiencePlans?: unknown;
  isPublic?: unknown;
}

export interface CleanReleaseNote {
  title: string;
  noteDate: string | null;
  category: ReleaseCategory;
  summary: string;
  body: string;
  docsUrl: string;
  audience: 'all' | 'plans';
  audiencePlans: ReleasePlanCode[];
  isPublic: boolean;
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Checks and normalises the console form, with plain reasons. */
export function cleanReleaseNote(input: ReleaseNoteInput): CleanReleaseNote {
  const title = str(input.title, RELEASE_LIMITS.title);
  const summary = str(input.summary, RELEASE_LIMITS.summary);
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trim() : '';
  const category = str(input.category, 20) as ReleaseCategory;
  if (title.length < 3)
    throw new ReleaseNoteError('invalid', 'Give the note a title (3 characters or more).');
  if (summary.length < 3) throw new ReleaseNoteError('invalid', 'Write a one or two line summary.');
  if (body.length > RELEASE_LIMITS.body)
    throw new ReleaseNoteError(
      'invalid',
      'The details are too long. Keep them under 20,000 characters.',
    );
  if (!RELEASE_CATEGORIES.includes(category))
    throw new ReleaseNoteError('invalid', 'Choose a category.');
  const docsUrl = str(input.docsUrl, RELEASE_LIMITS.docsUrl + 1);
  if (docsUrl && (!/^https:\/\/\S+$/.test(docsUrl) || docsUrl.length > RELEASE_LIMITS.docsUrl))
    throw new ReleaseNoteError('invalid', 'The docs link must start with https://');
  const noteDate = str(input.noteDate, 10);
  if (noteDate && (!/^\d{4}-\d{2}-\d{2}$/.test(noteDate) || Number.isNaN(Date.parse(noteDate))))
    throw new ReleaseNoteError('invalid', 'Enter a valid date.');
  const audience = input.audience === 'plans' ? 'plans' : 'all';
  const rawPlans = Array.isArray(input.audiencePlans) ? input.audiencePlans : [input.audiencePlans];
  const audiencePlans = RELEASE_PLAN_CODES.filter((p) => rawPlans.includes(p));
  if (audience === 'plans' && !audiencePlans.length)
    throw new ReleaseNoteError('invalid', 'Choose at least one plan, or send it to all brands.');
  const isPublic = input.isPublic === true || input.isPublic === 'on' || input.isPublic === 'true';
  if (isPublic && audience !== 'all')
    throw new ReleaseNoteError(
      'invalid',
      'Only notes for all brands can go on the public changelog.',
    );
  return {
    title,
    noteDate: noteDate || null,
    category,
    summary,
    body,
    docsUrl,
    audience,
    audiencePlans: audience === 'plans' ? audiencePlans : [],
    isPublic,
  };
}

/**
 * The publish time from the form: empty = now. A datetime-local value is read as India time.
 * Returns null for "now", or an ISO string; throws for a time in the past or over a year ahead.
 */
export function parsePublishAt(raw: unknown, now = new Date()): string | null {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(v);
  const at = m ? new Date(`${m[1]}T${m[2]}:00+05:30`) : new Date(v);
  if (Number.isNaN(at.getTime()))
    throw new ReleaseNoteError('invalid', 'Enter a valid publish time.');
  if (at.getTime() <= now.getTime() + 60_000) return null;
  if (at.getTime() > now.getTime() + 365 * 86_400_000)
    throw new ReleaseNoteError('invalid', 'Schedule it within the next year.');
  return at.toISOString();
}

// ---------------------------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------------------------

export interface ReleaseNoticeNote {
  id: string;
  title: string;
  summary: string;
  category: ReleaseCategory;
  docsUrl: string | null;
}

/** Where a brand reads its notes. */
export const whatsNewPath = (slug: string, noteId?: string) =>
  `/w/${slug}/whats-new${noteId ? `#note-${noteId}` : ''}`;

/** The product-update email: one per note and person, with a link to turn these emails off. */
export function releaseNoteEmail(input: {
  to: string;
  name: string | null;
  brandName: string;
  note: ReleaseNoticeNote;
  readUrl: string;
  unsubscribeUrl: string;
}): { to: string; subject: string; text: string; html: string } {
  const { note } = input;
  const label = RELEASE_CATEGORY_LABELS[note.category];
  const subject =
    note.category === 'action_needed'
      ? `Action needed: ${note.title}`
      : `What's new in Nudgely: ${note.title}`;
  const hello = input.name ? `Hi ${input.name.split(/\s+/)[0]},` : 'Hi,';
  const why = `You get this because you are an owner or admin of ${input.brandName} on Nudgely.`;
  const lines = [hello, note.summary];
  const text = [
    ...lines,
    `Read more: ${input.readUrl}`,
    ...(note.docsUrl ? [`Docs: ${note.docsUrl}`] : []),
    `${why} Turn off product update emails: ${input.unsubscribeUrl}`,
  ].join('\n\n');
  const e = escapeHtmlText;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<p style="margin:0 0 8px;font-size:13px;font-weight:600;color:${note.category === 'action_needed' ? '#b45309' : '#4338ca'}">${e(label)}</p>
<h1 style="font-size:22px;line-height:30px;margin:0 0 16px">${e(note.title)}</h1>
${lines.map((t) => `<p style="margin:0 0 16px">${e(t)}</p>`).join('')}
<p style="margin:24px 0"><a href="${e(input.readUrl)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Read more</a></p>
${note.docsUrl ? `<p style="margin:0;font-size:14px"><a href="${e(note.docsUrl)}" style="color:#4338ca">Read the docs</a></p>` : ''}
</div><p style="font-size:13px;color:#475569;margin:16px 0 0">${e(why)} <a href="${e(input.unsubscribeUrl)}" style="color:#475569">Turn off product update emails</a>.</p></div></body></html>`;
  return { to: input.to, subject, text, html };
}

/** The push a brand owner's devices get (same shape as the inbox pushes). */
export function releaseNotePushPayload(p: { slug: string; note: ReleaseNoticeNote }) {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  return {
    title: clip(
      p.note.category === 'action_needed'
        ? `Action needed: ${p.note.title}`
        : `New in Nudgely: ${p.note.title}`,
      80,
    ),
    body: clip(p.note.summary.replace(/\s+/g, ' '), 160),
    url: whatsNewPath(p.slug, p.note.id),
    tag: `release-${p.note.id}`,
  };
}
