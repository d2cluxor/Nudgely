/**
 * WhatsApp interactive session messages (inside the 24-hour window): reply buttons, a list,
 * or a single link button. Limits follow Meta's Cloud API reference
 * [EXT-VERIFY limits against Meta's interactive message reference before go-live].
 */

export const INTERACTIVE_LIMITS = {
  body: 1024,
  header: 60,
  footer: 60,
  buttonTitle: 20,
  maxButtons: 3,
  listButton: 20,
  rowTitle: 24,
  rowDescription: 72,
  sectionTitle: 24,
  maxRows: 10,
  maxSections: 10,
  id: 200,
} as const;

export interface ReplyButton {
  id: string;
  title: string;
}
export interface ListRow {
  id: string;
  title: string;
  description?: string;
}
export interface ListSection {
  title?: string;
  rows: ListRow[];
}

export type InteractiveMessage =
  | { kind: 'buttons'; body: string; header?: string; footer?: string; buttons: ReplyButton[] }
  | {
      kind: 'list';
      body: string;
      header?: string;
      footer?: string;
      button: string;
      sections: ListSection[];
    }
  | {
      kind: 'cta_url';
      body: string;
      header?: string;
      footer?: string;
      displayText: string;
      url: string;
    };

const L = INTERACTIVE_LIMITS;

/** Problems a person can fix, in plain words; empty when the message can be sent. */
export function validateInteractive(m: InteractiveMessage): string[] {
  const errs: string[] = [];
  const len = (v: string | undefined) => (v ?? '').trim().length;
  if (!len(m.body)) errs.push('The message text is empty.');
  if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
  if (len(m.header) > L.header) errs.push(`Keep the heading under ${L.header} characters.`);
  if (len(m.footer) > L.footer) errs.push(`Keep the footer under ${L.footer} characters.`);
  const ids = new Set<string>();
  const checkId = (id: string) => {
    if (!id || id.length > L.id) errs.push('Each option needs a short id.');
    if (ids.has(id)) errs.push('Two options have the same id.');
    ids.add(id);
  };
  if (m.kind === 'buttons') {
    if (m.buttons.length < 1 || m.buttons.length > L.maxButtons)
      errs.push(`Use 1 to ${L.maxButtons} buttons.`);
    const titles = new Set<string>();
    for (const b of m.buttons) {
      checkId(b.id);
      if (!len(b.title)) errs.push('A button has no text.');
      if (len(b.title) > L.buttonTitle)
        errs.push(`Button text “${b.title}” is over ${L.buttonTitle} characters.`);
      if (titles.has(b.title.trim().toLowerCase())) errs.push('Two buttons have the same text.');
      titles.add(b.title.trim().toLowerCase());
    }
  } else if (m.kind === 'list') {
    if (!len(m.button)) errs.push('The list needs a button label, like “See options”.');
    if (len(m.button) > L.listButton)
      errs.push(`Keep the list button under ${L.listButton} characters.`);
    if (m.sections.length < 1 || m.sections.length > L.maxSections)
      errs.push('The list needs at least one section.');
    const rows = m.sections.flatMap((s) => s.rows);
    if (rows.length < 1) errs.push('Add at least one option.');
    if (rows.length > L.maxRows) errs.push(`A list can have at most ${L.maxRows} options.`);
    if (m.sections.length > 1 && m.sections.some((s) => !len(s.title)))
      errs.push('With more than one section, each section needs a title.');
    for (const s of m.sections)
      if (len(s.title) > L.sectionTitle)
        errs.push(`Section titles must be under ${L.sectionTitle} characters.`);
    for (const r of rows) {
      checkId(r.id);
      if (!len(r.title)) errs.push('An option has no title.');
      if (len(r.title) > L.rowTitle)
        errs.push(`Option “${r.title}” is over ${L.rowTitle} characters.`);
      if (len(r.description) > L.rowDescription)
        errs.push(`The description of “${r.title}” is over ${L.rowDescription} characters.`);
    }
  } else {
    if (!len(m.displayText) || len(m.displayText) > L.buttonTitle)
      errs.push(`Link button text must be 1–${L.buttonTitle} characters.`);
    if (!/^https:\/\/[^\s]+$/.test(m.url)) errs.push('The link must start with https://');
  }
  return [...new Set(errs)];
}

const text = (t: string) => ({ text: t.trim() });

/** The `interactive` object for Meta's /messages call. */
export function toMetaInteractive(m: InteractiveMessage): Record<string, unknown> {
  const common = {
    ...(m.header?.trim() ? { header: { type: 'text', text: m.header.trim() } } : {}),
    body: text(m.body),
    ...(m.footer?.trim() ? { footer: text(m.footer) } : {}),
  };
  if (m.kind === 'buttons')
    return {
      type: 'button',
      ...common,
      action: {
        buttons: m.buttons.map((b) => ({
          type: 'reply',
          reply: { id: b.id, title: b.title.trim() },
        })),
      },
    };
  if (m.kind === 'list')
    return {
      type: 'list',
      ...common,
      action: {
        button: m.button.trim(),
        sections: m.sections.map((s) => ({
          ...(s.title?.trim() ? { title: s.title.trim() } : {}),
          rows: s.rows.map((r) => ({
            id: r.id,
            title: r.title.trim(),
            ...(r.description?.trim() ? { description: r.description.trim() } : {}),
          })),
        })),
      },
    };
  return {
    type: 'cta_url',
    ...common,
    action: { name: 'cta_url', parameters: { display_text: m.displayText.trim(), url: m.url } },
  };
}

/** Plain-text version for the inbox preview, AI history and search. */
export function interactivePreview(m: InteractiveMessage): string {
  if (m.kind === 'buttons')
    return `${m.body.trim()}\n${m.buttons.map((b) => `[${b.title}]`).join(' ')}`;
  if (m.kind === 'list')
    return `${m.body.trim()}\n${m.sections
      .flatMap((s) => s.rows)
      .map((r) => `• ${r.title}`)
      .join('\n')}`;
  return `${m.body.trim()}\n[${m.displayText}] ${m.url}`;
}

/** Reads a stored interactive message back (jsonb), or null if it is not one. */
export function parseInteractive(raw: unknown): InteractiveMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const opt = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const base = { body: s(o.body), header: opt(o.header), footer: opt(o.footer) };
  if (o.kind === 'buttons' && Array.isArray(o.buttons))
    return {
      kind: 'buttons',
      ...base,
      buttons: o.buttons.map((b) => ({ id: s(b?.id), title: s(b?.title) })),
    };
  if (o.kind === 'list' && Array.isArray(o.sections))
    return {
      kind: 'list',
      ...base,
      button: s(o.button),
      sections: o.sections.map((x) => ({
        title: opt(x?.title),
        rows: Array.isArray(x?.rows)
          ? x.rows.map((r: Record<string, unknown>) => ({
              id: s(r?.id),
              title: s(r?.title),
              description: opt(r?.description),
            }))
          : [],
      })),
    };
  if (o.kind === 'cta_url')
    return { kind: 'cta_url', ...base, displayText: s(o.displayText), url: s(o.url) };
  return null;
}
