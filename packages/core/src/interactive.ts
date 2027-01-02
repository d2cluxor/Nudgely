/**
 * WhatsApp interactive session messages (inside the 24-hour window): reply buttons, a list,
 * or a single link button. Limits follow Meta's Cloud API reference; a list body may be 4096 and
 * a reply button id 256, but we keep 1024 and 200 for all kinds
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-list-messages).
 */
import { formatPaise } from './billing';
import { MEDIA_REF_PREFIX } from './templates';
import {
  orderDetailsInteractive,
  orderStatusInteractive,
  orderStatusLabel,
  type OrderStatus,
} from './wa-payments';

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

/**
 * A photo, video or PDF above reply buttons. `fileId` is one of the brand's stored files (sent
 * as a "nudgely-media:" placeholder the worker swaps for a Meta media id); `link` a public https
 * address; `mediaId` an id Meta already gave us.
 */
export interface InteractiveHeaderMedia {
  kind: 'image' | 'video' | 'document';
  fileId?: string;
  link?: string;
  mediaId?: string;
}

export type InteractiveMessage =
  | {
      kind: 'buttons';
      body: string;
      header?: string;
      footer?: string;
      buttons: ReplyButton[];
      headerMedia?: InteractiveHeaderMedia;
    }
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
    }
  /** One product from the connected catalog (body optional; no header allowed). */
  | { kind: 'product'; body: string; footer?: string; catalogId: string; retailerId: string }
  /** 1–30 products in sections; a text header is required. */
  | {
      kind: 'product_list';
      body: string;
      header?: string;
      footer?: string;
      catalogId: string;
      sections: ProductSection[];
    }
  /** The whole catalog, with a "View catalog" button. */
  | { kind: 'catalog'; body: string; footer?: string; thumbnailRetailerId?: string }
  /** A WhatsApp Flow (form) opened by a button; the reply carries `flowToken`. */
  | {
      kind: 'flow';
      body: string;
      header?: string;
      footer?: string;
      flowId: string;
      flowCta: string;
      flowToken: string;
      /** First screen; Meta defaults to the Flow's entry screen. */
      screen?: string;
      /** A draft Flow can be sent for testing only in draft mode. */
      draft?: boolean;
      /** Our form's name, for previews. */
      formName?: string;
      /** A live form opens by asking our endpoint for its first screen. */
      live?: boolean;
    }
  /** "Review and pay": an order card the customer pays from inside WhatsApp. */
  | {
      kind: 'order_details';
      body: string;
      footer?: string;
      referenceId: string;
      totalPaise: number;
      itemCount: number;
      /** Meta's order_details parameters, built by orderDetailsParameters(). */
      parameters: Record<string, unknown>;
    }
  /** Ask the customer to allow WhatsApp calls from us (body optional; no header or footer). */
  | { kind: 'call_permission_request'; body: string }
  /** A "Call on WhatsApp" button: the customer calls us (free for the business). */
  | {
      kind: 'voice_call';
      body: string;
      buttonText: string;
      /** How long the button works, 1–43200 minutes (Meta's default when left out). */
      ttlMinutes?: number;
      /** Comes back with the call (cta_payload), e.g. to tell which message they called from. */
      payload?: string;
    }
  /** An update to the order card after payment (processing, shipped, ...). */
  | {
      kind: 'order_status';
      body: string;
      referenceId: string;
      status: Exclude<OrderStatus, 'pending'>;
      description?: string;
    };

/** voice_call button: how long it stays usable, in minutes. */
export const VOICE_CALL_TTL_MAX = 43_200;
const VOICE_CALL_PAYLOAD_MAX = 512;

export interface ProductSection {
  title: string;
  retailerIds: string[];
}
const PRODUCT_LIST_MAX = 30;

const L = INTERACTIVE_LIMITS;

/** Problems a person can fix, in plain words; empty when the message can be sent. */
export function validateInteractive(m: InteractiveMessage): string[] {
  const errs: string[] = [];
  const len = (v: string | undefined) => (v ?? '').trim().length;
  if (m.kind === 'product' || m.kind === 'product_list' || m.kind === 'catalog')
    return validateProductMessage(m, len);
  if (m.kind === 'call_permission_request') {
    if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
    return errs;
  }
  if (m.kind === 'voice_call') {
    if (!len(m.body)) errs.push('The message text is empty.');
    if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
    if (!len(m.buttonText) || len(m.buttonText) > L.buttonTitle)
      errs.push(`The call button text must be 1–${L.buttonTitle} characters.`);
    if (
      m.ttlMinutes !== undefined &&
      (!Number.isInteger(m.ttlMinutes) || m.ttlMinutes < 1 || m.ttlMinutes > VOICE_CALL_TTL_MAX)
    )
      errs.push(`The call button can work for 1 to ${VOICE_CALL_TTL_MAX} minutes (30 days).`);
    if (m.payload !== undefined && m.payload.length > VOICE_CALL_PAYLOAD_MAX)
      errs.push(`Keep the button data under ${VOICE_CALL_PAYLOAD_MAX} characters.`);
    return errs;
  }
  if (m.kind === 'order_details' || m.kind === 'order_status') {
    if (!len(m.body)) errs.push('The message text is empty.');
    if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
    if (!/^[A-Za-z0-9_.-]{1,35}$/.test(m.referenceId))
      errs.push('The payment reference is missing.');
    if (m.kind === 'order_details') {
      if (len(m.footer) > L.footer) errs.push(`Keep the footer under ${L.footer} characters.`);
      if (!Number.isInteger(m.totalPaise) || m.totalPaise <= 0)
        errs.push('The total must be more than ₹0.');
    }
    return errs;
  }
  if (m.kind === 'flow') {
    if (!len(m.body)) errs.push('The message text is empty.');
    if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
    if (len(m.header) > L.header) errs.push(`Keep the heading under ${L.header} characters.`);
    if (len(m.footer) > L.footer) errs.push(`Keep the footer under ${L.footer} characters.`);
    if (!len(m.flowCta) || len(m.flowCta) > 30) errs.push('The form button needs 1–30 characters.');
    if (!/^\d{1,30}$/.test(m.flowId)) errs.push('Publish the form first.');
    if (!m.flowToken || m.flowToken.length > 200) errs.push('The form link is missing.');
    return errs;
  }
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
    const hm = m.headerMedia;
    if (
      hm &&
      (!['image', 'video', 'document'].includes(hm.kind) ||
        !(
          hm.mediaId ||
          (hm.fileId && /^[0-9a-f-]{36}$/i.test(hm.fileId)) ||
          (hm.link && /^https:\/\/\S+$/.test(hm.link))
        ))
    )
      errs.push('The picture or video above the buttons is missing.');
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

function validateProductMessage(
  m: Extract<InteractiveMessage, { kind: 'product' | 'product_list' | 'catalog' }>,
  len: (v: string | undefined) => number,
): string[] {
  const errs: string[] = [];
  if (len(m.body) > L.body) errs.push(`Keep the message under ${L.body} characters.`);
  if (len(m.footer) > L.footer) errs.push(`Keep the footer under ${L.footer} characters.`);
  if (m.kind !== 'catalog' && !m.catalogId) errs.push('Connect a catalog first.');
  if (m.kind === 'product' && !m.retailerId) errs.push('Choose a product.');
  if (m.kind === 'catalog' && !len(m.body)) errs.push('The message text is empty.');
  if (m.kind === 'product_list') {
    if (!len(m.body)) errs.push('The message text is empty.');
    if (!len(m.header)) errs.push('A product list needs a heading.');
    if (len(m.header) > L.header) errs.push(`Keep the heading under ${L.header} characters.`);
    const ids = m.sections.flatMap((s) => s.retailerIds);
    if (!ids.length) errs.push('Choose at least one product.');
    if (ids.length > PRODUCT_LIST_MAX)
      errs.push(`A product list can have at most ${PRODUCT_LIST_MAX} products.`);
    if (new Set(ids).size !== ids.length) errs.push('A product is in the list twice.');
    if (!m.sections.length || m.sections.length > L.maxSections)
      errs.push(`Use 1 to ${L.maxSections} sections.`);
    for (const s of m.sections) {
      if (!len(s.title)) errs.push('Each section needs a title.');
      if (len(s.title) > L.sectionTitle)
        errs.push(`Section titles must be under ${L.sectionTitle} characters.`);
      if (!s.retailerIds.length) errs.push('A section has no products.');
    }
  }
  return [...new Set(errs)];
}

const text = (t: string) => ({ text: t.trim() });

/** The `interactive` object for Meta's /messages call. */
export function toMetaInteractive(m: InteractiveMessage): Record<string, unknown> {
  if (m.kind === 'order_details') return orderDetailsInteractive(m.body, m.parameters, m.footer);
  if (m.kind === 'order_status')
    return orderStatusInteractive(m.referenceId, m.status, m.body, m.description);
  if (m.kind === 'call_permission_request')
    return {
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
      ...(m.body.trim() ? { body: text(m.body) } : {}),
    };
  if (m.kind === 'voice_call')
    return {
      type: 'voice_call',
      body: text(m.body),
      action: {
        name: 'voice_call',
        parameters: {
          display_text: m.buttonText.trim(),
          ...(m.ttlMinutes !== undefined ? { ttl_minutes: m.ttlMinutes } : {}),
          ...(m.payload ? { payload: m.payload } : {}),
        },
      },
    };
  const header = 'header' in m ? m.header?.trim() : undefined;
  const common = {
    ...(header ? { header: { type: 'text', text: header } } : {}),
    body: text(m.body),
    ...(m.footer?.trim() ? { footer: text(m.footer) } : {}),
  };
  if (m.kind === 'product')
    return {
      type: 'product',
      ...(m.body.trim() ? { body: text(m.body) } : {}),
      ...(m.footer?.trim() ? { footer: text(m.footer) } : {}),
      action: { catalog_id: m.catalogId, product_retailer_id: m.retailerId },
    };
  if (m.kind === 'product_list')
    return {
      type: 'product_list',
      ...common,
      action: {
        catalog_id: m.catalogId,
        sections: m.sections.map((s) => ({
          title: s.title.trim(),
          product_items: s.retailerIds.map((id) => ({ product_retailer_id: id })),
        })),
      },
    };
  if (m.kind === 'catalog')
    return {
      type: 'catalog_message',
      body: text(m.body),
      ...(m.footer?.trim() ? { footer: text(m.footer) } : {}),
      action: {
        name: 'catalog_message',
        ...(m.thumbnailRetailerId
          ? { parameters: { thumbnail_product_retailer_id: m.thumbnailRetailerId } }
          : {}),
      },
    };
  if (m.kind === 'flow')
    return {
      type: 'flow',
      ...common,
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: m.flowId,
          flow_cta: m.flowCta.trim(),
          flow_token: m.flowToken,
          ...(m.draft ? { mode: 'draft' } : {}),
          ...(m.live
            ? { flow_action: 'data_exchange' }
            : {
                flow_action: 'navigate',
                ...(m.screen ? { flow_action_payload: { screen: m.screen } } : {}),
              }),
        },
      },
    };
  if (m.kind === 'buttons') {
    const hm = m.headerMedia;
    const ref = hm
      ? hm.mediaId
        ? { id: hm.mediaId }
        : hm.fileId
          ? { id: `${MEDIA_REF_PREFIX}${hm.fileId}` }
          : { link: hm.link ?? '' }
      : null;
    return {
      type: 'button',
      ...common,
      ...(hm && ref ? { header: { type: hm.kind, [hm.kind]: ref } } : {}),
      action: {
        buttons: m.buttons.map((b) => ({
          type: 'reply',
          reply: { id: b.id, title: b.title.trim() },
        })),
      },
    };
  }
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
    return `${m.headerMedia ? `${m.headerMedia.kind === 'video' ? '🎥' : m.headerMedia.kind === 'image' ? '📷' : '📄'} ` : ''}${m.body.trim()}\n${m.buttons.map((b) => `[${b.title}]`).join(' ')}`;
  if (m.kind === 'list')
    return `${m.body.trim()}\n${m.sections
      .flatMap((s) => s.rows)
      .map((r) => `• ${r.title}`)
      .join('\n')}`;
  if (m.kind === 'product')
    return `🛍️ Product ${m.retailerId}${m.body.trim() ? `\n${m.body.trim()}` : ''}`;
  if (m.kind === 'product_list') {
    const n = m.sections.reduce((k, s) => k + s.retailerIds.length, 0);
    return `🛍️ ${m.header ?? 'Products'} (${n} ${n === 1 ? 'product' : 'products'})\n${m.body.trim()}`;
  }
  if (m.kind === 'catalog') return `🛍️ Catalog\n${m.body.trim()}`;
  if (m.kind === 'flow') return `${m.body.trim()}\n[📝 ${m.flowCta}]`;
  if (m.kind === 'order_details')
    return `🧾 Payment request ${formatPaise(m.totalPaise)} (${m.itemCount} ${m.itemCount === 1 ? 'item' : 'items'})\n${m.body.trim()}\n[Review and pay]`;
  if (m.kind === 'order_status')
    return `📦 Order update: ${orderStatusLabel(m.status)}\n${m.body.trim()}`;
  if (m.kind === 'call_permission_request')
    return `📞 Call permission request${m.body.trim() ? `\n${m.body.trim()}` : ''}\n[Allow calls]`;
  if (m.kind === 'voice_call') return `${m.body.trim()}\n[📞 ${m.buttonText.trim()}]`;
  return `${m.body.trim()}\n[${m.displayText}] ${m.url}`;
}

/** Reads a stored interactive message back (jsonb), or null if it is not one. */
export function parseInteractive(raw: unknown): InteractiveMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const opt = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const base = { body: s(o.body), header: opt(o.header), footer: opt(o.footer) };
  if (o.kind === 'buttons' && Array.isArray(o.buttons)) {
    const hm = o.headerMedia as Record<string, unknown> | undefined;
    const kind =
      hm && ['image', 'video', 'document'].includes(String(hm.kind))
        ? (hm.kind as InteractiveHeaderMedia['kind'])
        : null;
    const headerMedia: InteractiveHeaderMedia | null = kind
      ? {
          kind,
          ...(opt(hm!.fileId) ? { fileId: opt(hm!.fileId)! } : {}),
          ...(opt(hm!.link) ? { link: opt(hm!.link)! } : {}),
          ...(opt(hm!.mediaId) ? { mediaId: opt(hm!.mediaId)! } : {}),
        }
      : null;
    return {
      kind: 'buttons',
      ...base,
      buttons: o.buttons.map((b) => ({ id: s(b?.id), title: s(b?.title) })),
      ...(headerMedia ? { headerMedia } : {}),
    };
  }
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
  const foot = opt(o.footer);
  if (o.kind === 'product')
    return {
      kind: 'product',
      body: s(o.body),
      ...(foot ? { footer: foot } : {}),
      catalogId: s(o.catalogId),
      retailerId: s(o.retailerId),
    };
  if (o.kind === 'product_list' && Array.isArray(o.sections))
    return {
      kind: 'product_list',
      ...base,
      catalogId: s(o.catalogId),
      sections: o.sections.slice(0, 10).map((x) => ({
        title: s(x?.title),
        retailerIds: Array.isArray(x?.retailerIds)
          ? (x.retailerIds as unknown[])
              .filter((v): v is string => typeof v === 'string')
              .slice(0, 30)
          : [],
      })),
    };
  if (o.kind === 'flow') {
    const screen = opt(o.screen);
    const formName = opt(o.formName);
    return {
      kind: 'flow',
      ...base,
      flowId: s(o.flowId),
      flowCta: s(o.flowCta),
      flowToken: s(o.flowToken),
      ...(screen ? { screen } : {}),
      ...(o.draft === true ? { draft: true } : {}),
      ...(formName ? { formName } : {}),
      ...(o.live === true ? { live: true } : {}),
    };
  }
  if (
    o.kind === 'order_details' &&
    o.parameters &&
    typeof o.parameters === 'object' &&
    !Array.isArray(o.parameters)
  )
    return {
      kind: 'order_details',
      body: s(o.body),
      ...(foot ? { footer: foot } : {}),
      referenceId: s(o.referenceId),
      totalPaise: Number(o.totalPaise) || 0,
      itemCount: Number(o.itemCount) || 0,
      parameters: o.parameters as Record<string, unknown>,
    };
  if (o.kind === 'order_status') {
    const st = s(o.status);
    if (!['processing', 'partially_shipped', 'shipped', 'completed', 'canceled'].includes(st))
      return null;
    const desc = opt(o.description);
    return {
      kind: 'order_status',
      body: s(o.body),
      referenceId: s(o.referenceId),
      status: st as Exclude<OrderStatus, 'pending'>,
      ...(desc ? { description: desc } : {}),
    };
  }
  if (o.kind === 'call_permission_request')
    return { kind: 'call_permission_request', body: s(o.body) };
  if (o.kind === 'voice_call') {
    const ttl = Number(o.ttlMinutes);
    const payload = opt(o.payload);
    return {
      kind: 'voice_call',
      body: s(o.body),
      buttonText: s(o.buttonText),
      ...(o.ttlMinutes !== undefined && o.ttlMinutes !== null && Number.isFinite(ttl)
        ? { ttlMinutes: ttl }
        : {}),
      ...(payload ? { payload } : {}),
    };
  }
  if (o.kind === 'catalog') {
    const thumb = opt(o.thumbnailRetailerId);
    return {
      kind: 'catalog',
      body: s(o.body),
      ...(foot ? { footer: foot } : {}),
      ...(thumb ? { thumbnailRetailerId: thumb } : {}),
    };
  }
  return null;
}
