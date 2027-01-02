/**
 * WhatsApp template drafts: shape, limits, lint (doc 09 §9.3/§9.5), Meta component conversion
 * and WhatsApp-formatting tokens for the live preview. Framework-free; the builder runs the same
 * lint in the browser that the server runs before saving.
 *
 * Limits checked 2 Jan 2027 against developers.facebook.com/documentation/business-messaging/whatsapp/templates/components and the
 * limited-time-offer and carousel pages. Ours are stricter in places: button text 25 (Meta: 40,
 * but 25 on carousel cards), copy code 15 (Meta: 20, but 15 on offer templates). cardBodyMax 160,
 * sampleMax 200 and offerHoursMax 720 are not in public docs as of 2 Jan 2027.
 */
export const WA_LIMITS = {
  nameMax: 512,
  headerTextMax: 60,
  headerVarsMax: 1,
  bodyMax: 1024,
  footerMax: 60,
  buttonsMax: 10,
  urlButtonsMax: 2,
  phoneButtonsMax: 1,
  copyCodeButtonsMax: 1,
  buttonTextMax: 25,
  urlMax: 2000,
  sampleMax: 200,
  offerTextMax: 16,
  offerBodyMax: 600,
  offerHoursMax: 720,
  carouselCardsMin: 2,
  carouselCardsMax: 10,
  cardBodyMax: 160,
  cardButtonsMax: 2,
} as const;

export const TEMPLATE_CATEGORIES = ['marketing', 'utility', 'authentication'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

/** P1 languages (FR-TPL-005 hypothesis: English and Hindi), codes as Meta uses them. */
export const TEMPLATE_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'en_US', label: 'English (US)' },
  { code: 'hi', label: 'Hindi' },
] as const;

export type TemplateHeader =
  | { type: 'none' }
  | { type: 'text'; text: string }
  /** `mediaFileId`: the uploaded file Meta reviews and every send shows (media_files). */
  | { type: 'image' | 'video' | 'document'; mediaFileId?: string };

export type TemplateButton =
  | { type: 'quick_reply'; text: string }
  | { type: 'url'; text: string; url: string }
  | { type: 'phone'; text: string; phone: string }
  | { type: 'copy_code'; example: string }
  /** Opens one of the brand's forms (a published WhatsApp Flow) inside the chat. */
  | { type: 'form'; text: string; formId: string; flowId: string; screen?: string; live?: boolean }
  /** "Review and Pay": opens an order card the customer pays from inside WhatsApp (utility). */
  | { type: 'order_details' };

/** Meta fixes the label of the order-details button. */
export const ORDER_DETAILS_BUTTON_TEXT = 'Review and Pay';

/** A card of a media carousel (marketing): its own image or video, short text and 1–2 buttons. */
export interface CarouselCard {
  mediaFileId?: string;
  body: string;
  buttons: Array<Extract<TemplateButton, { type: 'quick_reply' | 'url' }>>;
}

/**
 * Limited-time offer (marketing): a highlighted offer line, optionally with a countdown that
 * ends `hours` after each message is sent.
 */
export interface TemplateOffer {
  text: string;
  hasExpiration: boolean;
  hours: number;
}

/** Internal keys kept in stored components; replaced or dropped before submission. */
const MEDIA_KEY = 'nudgely_media_file_id';
/** Our form id on a FLOW button (Meta only knows the Flow id). */
const FORM_KEY = 'nudgely_form_id';
const HOURS_KEY = 'nudgely_expiry_hours';
/** Send-time placeholder for a stored file; the worker swaps it for a Meta media id. */
export const MEDIA_REF_PREFIX = 'nudgely-media:';

/** What fills a variable at send time (FR-TPL-004). */
export const BINDING_SOURCES = [
  { value: 'contact.first_name', label: 'Contact first name', group: 'Contact' },
  { value: 'contact.full_name', label: 'Contact full name', group: 'Contact' },
  { value: 'order.name', label: 'Order number', group: 'Order' },
  { value: 'order.total', label: 'Order total', group: 'Order' },
  { value: 'order.payment_method', label: 'Payment method', group: 'Order' },
  { value: 'order.address_ask', label: 'What is missing from the address', group: 'Order' },
  { value: 'order.tracking_url', label: 'Tracking link', group: 'Order' },
  { value: 'order.courier', label: 'Courier name', group: 'Order' },
  { value: 'fulfillment.items', label: 'Items in this parcel', group: 'Order' },
  { value: 'payment.url', label: 'Payment link (pay online)', group: 'Order' },
  { value: 'payment.amount', label: 'Amount to pay online', group: 'Order' },
  { value: 'payment.saving', label: 'Saving for paying online', group: 'Order' },
  { value: 'checkout.recovery_url', label: 'Cart recovery link', group: 'Cart' },
  {
    value: 'product.title',
    label: 'Product name (viewed, back in stock or cheaper)',
    group: 'Product',
  },
  { value: 'product.url', label: 'Product link', group: 'Product' },
  { value: 'product.price', label: 'Product price now', group: 'Product' },
  { value: 'product.old_price', label: 'Price before the drop', group: 'Product' },
  { value: 'checkout.total', label: 'Cart total', group: 'Cart' },
  { value: 'checkout.first_item', label: 'First item in cart', group: 'Cart' },
  { value: 'loyalty.points', label: 'Points in this event', group: 'Loyalty' },
  { value: 'loyalty.balance', label: 'Points balance', group: 'Loyalty' },
  { value: 'loyalty.coupon_code', label: 'Loyalty coupon code', group: 'Loyalty' },
  { value: 'loyalty.expires_on', label: 'Points expiry date', group: 'Loyalty' },
  { value: 'loyalty.tier', label: 'Loyalty tier', group: 'Loyalty' },
  { value: 'loyalty.referral_link', label: 'Referral link', group: 'Loyalty' },
  { value: 'delivery.reason', label: 'Why delivery failed', group: 'Delivery' },
  { value: 'delivery.courier', label: 'Courier name', group: 'Delivery' },
  { value: 'delivery.awb', label: 'Tracking (AWB) number', group: 'Delivery' },
  { value: 'review.rating', label: 'Review stars (1–5)', group: 'Reviews' },
  { value: 'review.product', label: 'Reviewed product', group: 'Reviews' },
  { value: 'ticket.number', label: 'Support ticket number', group: 'Support' },
  { value: 'ticket.subject', label: 'Support ticket subject', group: 'Support' },
  { value: 'prediction.last_product', label: 'Last product they bought', group: 'Predictions' },
  { value: 'discount.code', label: 'Unique discount code (from a code pool)', group: 'Offers' },
  { value: 'reorder.url', label: 'One-tap reorder link', group: 'Offers' },
  { value: 'reorder.product', label: 'Product due for reorder', group: 'Offers' },
  { value: 'rec.1.title', label: 'Recommended product 1: name', group: 'Recommendations' },
  { value: 'rec.1.url', label: 'Recommended product 1: link', group: 'Recommendations' },
  { value: 'rec.2.title', label: 'Recommended product 2: name', group: 'Recommendations' },
  { value: 'rec.2.url', label: 'Recommended product 2: link', group: 'Recommendations' },
  { value: 'rec.3.title', label: 'Recommended product 3: name', group: 'Recommendations' },
  { value: 'rec.3.url', label: 'Recommended product 3: link', group: 'Recommendations' },
  { value: 'shop.name', label: 'Store name', group: 'Store' },
  { value: 'shop.welcome_code', label: 'Welcome code', group: 'Store' },
  { value: 'link.tracked', label: 'Tracked link (campaign destination)', group: 'Link' },
  { value: 'static', label: 'Fixed text', group: 'Other' },
] as const;
export type BindingSource = (typeof BINDING_SOURCES)[number]['value'];

export interface VariableSpec {
  /** Example value Meta reviews; also used in the preview. */
  sample: string;
  binding?: BindingSource;
  /** Used when the bound field is empty at send time (or the text for `static`). */
  fallback?: string;
}

export interface TemplateDraft {
  name: string;
  category: TemplateCategory;
  language: string;
  header: TemplateHeader;
  body: string;
  footer: string;
  buttons: TemplateButton[];
  /** Keyed by slot: "header.1", "body.1".."body.n", "button.<index>.1". */
  variables: Record<string, VariableSpec>;
  offer?: TemplateOffer;
  carousel?: { format: 'image' | 'video'; cards: CarouselCard[] };
}

export function emptyDraft(
  name = '',
  category: TemplateCategory = 'marketing',
  language = 'en',
): TemplateDraft {
  return {
    name,
    category,
    language,
    header: { type: 'none' },
    body: '',
    footer: '',
    buttons: [],
    variables: {},
  };
}

/** Lowercase letters, digits and underscores, as Meta requires for template names. */
export function slugTemplateName(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, WA_LIMITS.nameMax);
}

const VAR_RE = /\{\{\s*(\d+)\s*\}\}/g;

/** Variable numbers in order of appearance, e.g. "Hi {{1}}, {{2}}" → [1, 2]. */
export function variablesIn(text: string): number[] {
  return [...text.matchAll(VAR_RE)].map((m) => Number(m[1]));
}

/** Every variable slot the draft uses, in display order. */
export function variableSlots(d: TemplateDraft): Array<{ slot: string; label: string }> {
  const slots: Array<{ slot: string; label: string }> = [];
  if (d.header.type === 'text') {
    for (const n of new Set(variablesIn(d.header.text)))
      slots.push({ slot: `header.${n}`, label: `Header {{${n}}}` });
  }
  for (const n of [...new Set(variablesIn(d.body))].sort((a, b) => a - b))
    slots.push({ slot: `body.${n}`, label: `Body {{${n}}}` });
  d.buttons.forEach((b, i) => {
    if (b.type === 'url' && variablesIn(b.url).length)
      slots.push({ slot: `button.${i}.1`, label: `Button “${b.text || i + 1}” link {{1}}` });
  });
  return slots;
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------
export type LintSeverity = 'error' | 'warning' | 'info';
export interface LintIssue {
  code: string;
  severity: LintSeverity;
  /** Form field the issue points at: name, header, body, footer, buttons, button.<i>, variable.<slot>. */
  field: string;
  message: string;
}

/** A website button whose {{1}} is a Nudgely short-link code: https://<link domain>/l/{{1}}. */
export const TRACKED_URL_RE = /^https:\/\/[^/]+\/l\/\{\{\s*1\s*\}\}$/;

const PROMO_RE =
  /\b(sale|offer|discount|deal|off|coupon|cashback|free|hurry|limited time|buy now|shop now)\b|%\s*off|\d+\s*%/i;
const OPT_OUT_RE = /\b(stop|unsubscribe|opt[\s-]?out)\b/i;
const SHORTENERS = [
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'cutt.ly',
  'rb.gy',
  'is.gd',
  'ow.ly',
  'shorturl.at',
];

function checkVariables(
  text: string,
  field: string,
  issues: LintIssue[],
  opts: { maxVars?: number; label: string; edges?: boolean },
) {
  const vars = variablesIn(text);
  if (!vars.length) return;
  const unique = [...new Set(vars)].sort((a, b) => a - b);
  if (unique.some((n, i) => n !== i + 1)) {
    issues.push({
      code: 'vars_not_sequential',
      severity: 'error',
      field,
      message: `${opts.label}: number variables {{1}}, {{2}}, {{3}} in order with no gaps.`,
    });
  }
  if (opts.maxVars !== undefined && unique.length > opts.maxVars) {
    issues.push({
      code: 'too_many_vars',
      severity: 'error',
      field,
      message: `${opts.label} can have at most ${opts.maxVars} variable.`,
    });
  }
  if (/\}\}\s*\{\{/.test(text)) {
    issues.push({
      code: 'vars_adjacent',
      severity: 'error',
      field,
      message: `${opts.label}: put words between variables, not just a space.`,
    });
  }
  const trimmed = text.trim();
  if (
    opts.edges &&
    (/^\{\{\s*\d+\s*\}\}/.test(trimmed) || /\{\{\s*\d+\s*\}\}[.!?]?$/.test(trimmed))
  ) {
    issues.push({
      code: 'vars_at_edge',
      severity: 'error',
      field,
      message: `${opts.label} cannot start or end with a variable. Add text around it.`,
    });
  }
}

function len(s: string): number {
  return [...s].length;
}

export function lintTemplate(d: TemplateDraft): LintIssue[] {
  const issues: LintIssue[] = [];
  const L = WA_LIMITS;

  if (!d.name)
    issues.push({
      code: 'name_required',
      severity: 'error',
      field: 'name',
      message: 'Give the template a name.',
    });
  else if (!/^[a-z0-9_]+$/.test(d.name) || len(d.name) > L.nameMax) {
    issues.push({
      code: 'name_format',
      severity: 'error',
      field: 'name',
      message: 'Names use lowercase letters, numbers and underscores only.',
    });
  }

  if (d.header.type === 'text') {
    if (!d.header.text.trim())
      issues.push({
        code: 'header_empty',
        severity: 'error',
        field: 'header',
        message: 'Write the header text or choose no header.',
      });
    if (len(d.header.text) > L.headerTextMax)
      issues.push({
        code: 'header_long',
        severity: 'error',
        field: 'header',
        message: `Header is over ${L.headerTextMax} characters.`,
      });
    checkVariables(d.header.text, 'header', issues, { maxVars: L.headerVarsMax, label: 'Header' });
  }

  if (!d.body.trim())
    issues.push({
      code: 'body_required',
      severity: 'error',
      field: 'body',
      message: 'Write the message body.',
    });
  if (len(d.body) > L.bodyMax)
    issues.push({
      code: 'body_long',
      severity: 'error',
      field: 'body',
      message: `Body is over ${L.bodyMax.toLocaleString('en-IN')} characters.`,
    });
  checkVariables(d.body, 'body', issues, { label: 'Body', edges: true });

  if (len(d.footer) > L.footerMax)
    issues.push({
      code: 'footer_long',
      severity: 'error',
      field: 'footer',
      message: `Footer is over ${L.footerMax} characters.`,
    });
  if (variablesIn(d.footer).length)
    issues.push({
      code: 'footer_vars',
      severity: 'error',
      field: 'footer',
      message: 'The footer cannot have variables.',
    });

  // Buttons
  const count = (t: TemplateButton['type']) => d.buttons.filter((b) => b.type === t).length;
  if (d.buttons.length > L.buttonsMax)
    issues.push({
      code: 'buttons_many',
      severity: 'error',
      field: 'buttons',
      message: `Use at most ${L.buttonsMax} buttons.`,
    });
  if (count('url') > L.urlButtonsMax)
    issues.push({
      code: 'url_buttons_many',
      severity: 'error',
      field: 'buttons',
      message: `Use at most ${L.urlButtonsMax} website buttons.`,
    });
  if (count('phone') > L.phoneButtonsMax)
    issues.push({
      code: 'phone_buttons_many',
      severity: 'error',
      field: 'buttons',
      message: 'Use at most one call button.',
    });
  if (count('form') > 1)
    issues.push({
      code: 'form_buttons_many',
      severity: 'error',
      field: 'buttons',
      message: 'Use at most one form button.',
    });
  if (count('order_details') > 0) {
    if (d.buttons.length > 1)
      issues.push({
        code: 'order_button_alone',
        severity: 'error',
        field: 'buttons',
        message: 'A “Review and Pay” template has that one button only.',
      });
    if (d.category !== 'utility')
      issues.push({
        code: 'order_button_utility',
        severity: 'error',
        field: 'category',
        message: 'A “Review and Pay” template must be in the Utility category.',
      });
  }
  if (count('copy_code') > L.copyCodeButtonsMax)
    issues.push({
      code: 'copy_buttons_many',
      severity: 'error',
      field: 'buttons',
      message: 'Use at most one copy-code button.',
    });
  // Quick replies must sit together (all before or all after the call-to-action buttons).
  const kinds = d.buttons.map((b) => (b.type === 'quick_reply' ? 'q' : 'c')).join('');
  if (/q+c+q|c+q+c/.test(kinds)) {
    issues.push({
      code: 'buttons_mixed',
      severity: 'error',
      field: 'buttons',
      message: 'Keep quick replies together, before or after the other buttons.',
    });
  }
  d.buttons.forEach((b, i) => {
    const field = `button.${i}`;
    if (b.type === 'order_details') return;
    if (b.type === 'copy_code') {
      if (!b.example.trim())
        issues.push({
          code: 'code_example',
          severity: 'error',
          field,
          message: 'Add an example offer code.',
        });
      else if (len(b.example) > 15)
        issues.push({
          code: 'code_long',
          severity: 'error',
          field,
          message: 'Offer codes can be up to 15 characters.',
        });
      return;
    }
    if (b.type === 'form' && !/^\d{1,30}$/.test(b.flowId))
      issues.push({
        code: 'form_unpublished',
        severity: 'error',
        field,
        message: `Button ${i + 1}: publish the form first (Forms page).`,
      });
    if (!b.text.trim())
      issues.push({
        code: 'button_text',
        severity: 'error',
        field,
        message: `Button ${i + 1} needs a label.`,
      });
    if (len(b.text) > L.buttonTextMax)
      issues.push({
        code: 'button_long',
        severity: 'error',
        field,
        message: `Button ${i + 1} label is over ${L.buttonTextMax} characters.`,
      });
    if (b.type === 'url') {
      const vars = variablesIn(b.url);
      let host = '';
      try {
        const u = new URL(b.url.replace(VAR_RE, 'x'));
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
        host = u.hostname.toLowerCase();
      } catch {
        issues.push({
          code: 'url_invalid',
          severity: 'error',
          field,
          message: `Button ${i + 1}: enter a full web address starting with https://.`,
        });
      }
      if (vars.length > 1 || (vars.length === 1 && !/\{\{\s*1\s*\}\}$/.test(b.url))) {
        issues.push({
          code: 'url_var',
          severity: 'error',
          field,
          message: `Button ${i + 1}: a link can have one variable, {{1}}, at the very end.`,
        });
      }
      if (SHORTENERS.includes(host)) {
        issues.push({
          code: 'url_shortener',
          severity: 'warning',
          field,
          message: `Button ${i + 1}: link shorteners are often rejected and hide where the link goes. Use your own domain.`,
        });
      }
    }
    if (b.type === 'phone' && !/^\+[1-9]\d{7,14}$/.test(b.phone.replace(/[\s-]/g, ''))) {
      issues.push({
        code: 'phone_invalid',
        severity: 'error',
        field,
        message: `Button ${i + 1}: enter the number with country code, e.g. +91 98765 43210.`,
      });
    }
  });

  if (
    (d.header.type === 'image' || d.header.type === 'video' || d.header.type === 'document') &&
    !d.header.mediaFileId
  )
    issues.push({
      code: 'header_media',
      severity: 'error',
      field: 'header',
      message: `Upload the ${d.header.type} for the header. Meta reviews it and every message shows it.`,
    });
  if (d.offer) lintOffer(d, d.offer, issues);
  if (d.carousel) lintCarousel(d, d.carousel, issues);

  // Variables: samples and mapping
  for (const { slot, label } of variableSlots(d)) {
    const v = d.variables[slot];
    if (!v?.sample.trim())
      issues.push({
        code: 'sample_missing',
        severity: 'error',
        field: `variable.${slot}`,
        message: `${label}: add a sample value. Meta reviews the template with it.`,
      });
    else if (len(v.sample) > L.sampleMax)
      issues.push({
        code: 'sample_long',
        severity: 'error',
        field: `variable.${slot}`,
        message: `${label}: sample is too long.`,
      });
    if (!v?.binding)
      issues.push({
        code: 'binding_missing',
        severity: 'warning',
        field: `variable.${slot}`,
        message: `${label}: choose what fills it when the message is sent.`,
      });
    else if (v.binding === 'link.tracked' && !/^button\.\d+\.1$/.test(slot)) {
      issues.push({
        code: 'tracked_link_slot',
        severity: 'error',
        field: `variable.${slot}`,
        message: `${label}: a tracked link can only fill a website button.`,
      });
    } else if (v.binding === 'link.tracked') {
      const b = d.buttons[Number(slot.split('.')[1])];
      if (b?.type === 'url' && !TRACKED_URL_RE.test(b.url))
        issues.push({
          code: 'tracked_link_url',
          severity: 'error',
          field: `variable.${slot}`,
          message: `${label}: a tracked-link button must point to your tracked-link address ending in /l/{{1}}.`,
        });
    } else if (v.binding === 'static' && !v.fallback?.trim()) {
      issues.push({
        code: 'static_empty',
        severity: 'error',
        field: `variable.${slot}`,
        message: `${label}: write the fixed text.`,
      });
    }
  }

  // Content guidance
  const allText = [d.header.type === 'text' ? d.header.text : '', d.body, d.footer].join('\n');
  if (d.category === 'utility' && PROMO_RE.test(allText)) {
    issues.push({
      code: 'utility_promo',
      severity: 'warning',
      field: 'body',
      message:
        'This reads like a promotion. Meta may change the category to Marketing, which costs more and needs marketing consent.',
    });
  }
  const optOut =
    OPT_OUT_RE.test(d.footer) ||
    d.buttons.some((b) => b.type === 'quick_reply' && OPT_OUT_RE.test(b.text)) ||
    !!d.carousel?.cards.some((k) =>
      k.buttons.some((b) => b.type === 'quick_reply' && OPT_OUT_RE.test(b.text)),
    );
  // Offers and carousels cannot have a footer; the warning would only confuse.
  if (d.category === 'marketing' && !optOut && !d.offer && !d.carousel) {
    issues.push({
      code: 'no_opt_out',
      severity: 'warning',
      field: 'footer',
      message:
        'Marketing messages should say how to stop, e.g. footer “Reply STOP to unsubscribe”.',
    });
  }
  const letters = allText.replace(VAR_RE, '').replace(/[^A-Za-z]/g, '');
  if (letters.length >= 20 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.3) {
    issues.push({
      code: 'caps',
      severity: 'info',
      field: 'body',
      message: 'Lots of capital letters can read as shouting.',
    });
  }
  return issues;
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function lintOffer(d: TemplateDraft, o: TemplateOffer, issues: LintIssue[]) {
  const L = WA_LIMITS;
  const err = (code: string, field: string, message: string) =>
    issues.push({ code, severity: 'error', field, message });
  if (d.category !== 'marketing')
    err('offer_category', 'offer', 'Limited-time offers must be Marketing templates.');
  if (!o.text.trim()) err('offer_text', 'offer', 'Write the offer line, e.g. “Flat 20% off”.');
  else if (len(o.text) > L.offerTextMax)
    err('offer_text_long', 'offer', `The offer line can be up to ${L.offerTextMax} characters.`);
  if (variablesIn(o.text).length)
    err('offer_vars', 'offer', 'The offer line cannot have variables.');
  if (o.hasExpiration && (!Number.isInteger(o.hours) || o.hours < 1 || o.hours > L.offerHoursMax))
    err('offer_hours', 'offer', 'The countdown can run from 1 hour to 30 days.');
  if (d.footer.trim()) err('offer_footer', 'footer', 'Limited-time offers cannot have a footer.');
  if (d.header.type === 'text' || d.header.type === 'document')
    err(
      'offer_header',
      'header',
      'A limited-time offer can have an image or video header, or none.',
    );
  if (len(d.body) > L.offerBodyMax)
    err('offer_body_long', 'body', `Offer messages can be up to ${L.offerBodyMax} characters.`);
  if (!d.buttons.some((b) => b.type === 'url'))
    err('offer_url', 'buttons', 'Add a website button so customers can use the offer.');
  if (d.buttons.some((b) => b.type !== 'url' && b.type !== 'copy_code'))
    err(
      'offer_buttons',
      'buttons',
      'A limited-time offer takes an offer-code button and a website button only.',
    );
  const code = d.buttons.findIndex((b) => b.type === 'copy_code');
  if (code > 0) err('offer_code_first', 'buttons', 'Put the offer-code button first.');
  if (d.carousel)
    err('offer_carousel', 'offer', 'A template is either an offer or a carousel, not both.');
}

function lintCarousel(
  d: TemplateDraft,
  c: NonNullable<TemplateDraft['carousel']>,
  issues: LintIssue[],
) {
  const L = WA_LIMITS;
  const err = (code: string, field: string, message: string) =>
    issues.push({ code, severity: 'error', field, message });
  if (d.category !== 'marketing')
    err('carousel_category', 'carousel', 'Carousels must be Marketing templates.');
  if (d.header.type !== 'none')
    err(
      'carousel_header',
      'header',
      'A carousel has no header: each card has its own image or video.',
    );
  if (d.footer.trim()) err('carousel_footer', 'footer', 'A carousel cannot have a footer.');
  if (d.buttons.length)
    err('carousel_buttons', 'buttons', 'Put buttons on the cards, not under the message.');
  if (c.cards.length < L.carouselCardsMin || c.cards.length > L.carouselCardsMax)
    err('carousel_count', 'carousel', `Use ${L.carouselCardsMin} to ${L.carouselCardsMax} cards.`);
  const withBody = c.cards.filter((k) => k.body.trim()).length;
  if (withBody && withBody !== c.cards.length)
    err('card_body_all', 'carousel', 'Give every card a text, or none of them.');
  const shape = (k: CarouselCard) => k.buttons.map((b) => b.type).join(',');
  if (c.cards.some((k) => shape(k) !== shape(c.cards[0]!)))
    err('card_buttons_same', 'carousel', 'Every card needs the same buttons, in the same order.');
  c.cards.forEach((k, i) => {
    const field = `card.${i}`;
    const n = i + 1;
    if (!k.mediaFileId) err('card_media', field, `Card ${n}: upload its ${c.format}.`);
    if (len(k.body) > L.cardBodyMax)
      err('card_body_long', field, `Card ${n}: text can be up to ${L.cardBodyMax} characters.`);
    if (variablesIn(k.body).length)
      err('card_vars', field, `Card ${n}: card text cannot have variables.`);
    if (!k.buttons.length || k.buttons.length > L.cardButtonsMax)
      err('card_buttons', field, `Card ${n}: add 1 or 2 buttons.`);
    k.buttons.forEach((b, j) => {
      if (!b.text.trim())
        err('card_button_text', field, `Card ${n}: button ${j + 1} needs a label.`);
      if (len(b.text) > L.buttonTextMax)
        err(
          'card_button_long',
          field,
          `Card ${n}: button ${j + 1} label is over ${L.buttonTextMax} characters.`,
        );
      if (b.type === 'url') {
        const ok = isHttps(b.url);
        if (!ok || variablesIn(b.url).length)
          err(
            'card_url',
            field,
            `Card ${n}: button ${j + 1} needs a full https:// link (no variables).`,
          );
      }
    });
  });
}

export function hasErrors(issues: LintIssue[]): boolean {
  return issues.some((i) => i.severity === 'error');
}

// ---------------------------------------------------------------------------
// Meta components (stored in template_versions.components; submission sends these as-is)
// Shapes follow the WhatsApp Cloud API message_templates endpoint (checked 2 Jan 2027:
// developers.facebook.com/documentation/business-messaging/whatsapp/templates/components).
// ---------------------------------------------------------------------------
type Component = Record<string, unknown>;

function samplesFor(d: TemplateDraft, prefix: string, text: string): string[] {
  return [...new Set(variablesIn(text))]
    .sort((a, b) => a - b)
    .map((n) => d.variables[`${prefix}.${n}`]?.sample ?? '');
}

export function toMetaComponents(d: TemplateDraft): Component[] {
  const out: Component[] = [];
  if (d.header.type === 'text') {
    const ex = samplesFor(d, 'header', d.header.text);
    out.push({
      type: 'HEADER',
      format: 'TEXT',
      text: d.header.text,
      ...(ex.length ? { example: { header_text: ex } } : {}),
    });
  } else if (d.header.type !== 'none') {
    out.push({
      type: 'HEADER',
      format: d.header.type.toUpperCase(),
      ...(d.header.mediaFileId ? { [MEDIA_KEY]: d.header.mediaFileId } : {}),
    });
  }
  if (d.offer)
    out.push({
      type: 'LIMITED_TIME_OFFER',
      limited_time_offer: { text: d.offer.text, has_expiration: d.offer.hasExpiration },
      ...(d.offer.hasExpiration ? { [HOURS_KEY]: d.offer.hours } : {}),
    });
  const bodyEx = samplesFor(d, 'body', d.body);
  out.push({
    type: 'BODY',
    text: d.body,
    ...(bodyEx.length ? { example: { body_text: [bodyEx] } } : {}),
  });
  if (d.carousel) {
    const format = d.carousel.format.toUpperCase();
    out.push({
      type: 'CAROUSEL',
      cards: d.carousel.cards.map((k) => ({
        components: [
          { type: 'HEADER', format, ...(k.mediaFileId ? { [MEDIA_KEY]: k.mediaFileId } : {}) },
          ...(k.body.trim() ? [{ type: 'BODY', text: k.body }] : []),
          {
            type: 'BUTTONS',
            buttons: k.buttons.map((b) =>
              b.type === 'quick_reply'
                ? { type: 'QUICK_REPLY', text: b.text }
                : { type: 'URL', text: b.text, url: b.url },
            ),
          },
        ],
      })),
    });
  }
  if (d.footer.trim()) out.push({ type: 'FOOTER', text: d.footer });
  if (d.buttons.length) {
    out.push({
      type: 'BUTTONS',
      buttons: d.buttons.map((b, i) => {
        switch (b.type) {
          case 'quick_reply':
            return { type: 'QUICK_REPLY', text: b.text };
          case 'phone':
            return {
              type: 'PHONE_NUMBER',
              text: b.text,
              phone_number: b.phone.replace(/[\s-]/g, ''),
            };
          case 'copy_code':
            return { type: 'COPY_CODE', example: b.example };
          case 'order_details':
            return { type: 'ORDER_DETAILS', text: ORDER_DETAILS_BUTTON_TEXT };
          case 'form':
            return {
              type: 'FLOW',
              text: b.text,
              flow_id: b.flowId,
              ...(b.live
                ? { flow_action: 'data_exchange' }
                : { navigate_screen: b.screen ?? 'PAGE_A', flow_action: 'navigate' }),
              [FORM_KEY]: b.formId,
            };
          case 'url': {
            const sample = d.variables[`button.${i}.1`]?.sample;
            return {
              type: 'URL',
              text: b.text,
              url: b.url,
              ...(variablesIn(b.url).length
                ? { example: [b.url.replace(VAR_RE, sample ?? '')] }
                : {}),
            };
          }
        }
      }),
    });
  }
  return out;
}

/** Files the stored components point at (header and carousel cards), in order, unique. */
export function templateMediaIds(components: unknown): string[] {
  const ids: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const id = o[MEDIA_KEY];
      if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
      Object.values(o).forEach(walk);
    }
  };
  walk(components);
  return ids;
}

/**
 * Stored components → what Meta's message_templates endpoint takes: each file reference becomes
 * `example.header_handle` (from the Resumable Upload API) and internal keys are dropped.
 */
export function toSubmissionComponents(
  components: unknown[],
  handles: Record<string, string>,
): unknown[] {
  const map = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(map);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === HOURS_KEY || k === FORM_KEY) continue;
      if (k === MEDIA_KEY) {
        const h = typeof x === 'string' ? handles[x] : undefined;
        if (h) out.example = { header_handle: [h] };
        continue;
      }
      out[k] = map(x);
    }
    return out;
  };
  return components.map(map);
}

/** Replaces every `{ id: "nudgely-media:<file>" }` in send components with a Meta media id. */
export async function resolveSendMedia(
  components: unknown[],
  resolve: (fileId: string) => Promise<string>,
): Promise<unknown[]> {
  const map = async (v: unknown): Promise<unknown> => {
    if (Array.isArray(v)) return Promise.all(v.map(map));
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      out[k] =
        k === 'id' && typeof x === 'string' && x.startsWith(MEDIA_REF_PREFIX)
          ? await resolve(x.slice(MEDIA_REF_PREFIX.length))
          : await map(x);
    return out;
  };
  return (await map(components)) as unknown[];
}

/** Whether send components still hold a file placeholder (needs `resolveSendMedia`). */
export function hasSendMedia(components: unknown[]): boolean {
  return JSON.stringify(components).includes(`"${MEDIA_REF_PREFIX}`);
}

// ---------------------------------------------------------------------------
// Preview: WhatsApp formatting → tokens (rendered by React, never as HTML)
// ---------------------------------------------------------------------------
export interface TextToken {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  mono?: boolean;
  variable?: boolean;
}

/** Replaces {{n}} with sample values (or keeps names) and marks variables for highlighting. */
export function fillVariables(
  text: string,
  prefix: string,
  d: TemplateDraft,
  mode: 'samples' | 'names',
): Array<{ text: string; variable: boolean }> {
  const parts: Array<{ text: string; variable: boolean }> = [];
  let last = 0;
  for (const m of text.matchAll(VAR_RE)) {
    if (m.index! > last) parts.push({ text: text.slice(last, m.index), variable: false });
    const sample = d.variables[`${prefix}.${m[1]}`]?.sample;
    parts.push({ text: mode === 'samples' && sample ? sample : `{{${m[1]}}}`, variable: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), variable: false });
  return parts;
}

const MARKS: Array<[string, keyof TextToken]> = [
  ['```', 'mono'],
  ['*', 'bold'],
  ['_', 'italic'],
  ['~', 'strike'],
];

/** WhatsApp formatting: *bold*, _italic_, ~strike~, ```mono```. Unclosed markers stay literal. */
export function formatWhatsApp(parts: Array<{ text: string; variable: boolean }>): TextToken[] {
  // Work on a flat character stream so markers can span variables.
  const chars: Array<{ ch: string; variable: boolean }> = parts.flatMap((p) =>
    [...p.text].map((ch) => ({ ch, variable: p.variable })),
  );
  const state: Partial<Record<keyof TextToken, boolean>> = {};
  const out: TextToken[] = [];
  const push = (ch: string, variable: boolean) => {
    const prev = out.at(-1);
    const style = {
      bold: !!state.bold,
      italic: !!state.italic,
      strike: !!state.strike,
      mono: !!state.mono,
      variable,
    };
    if (
      prev &&
      prev.bold === style.bold &&
      prev.italic === style.italic &&
      prev.strike === style.strike &&
      prev.mono === style.mono &&
      !!prev.variable === variable
    ) {
      prev.text += ch;
    } else out.push({ text: ch, ...style });
  };
  // Index by code point (not UTF-16 unit) so emoji before a marker don't shift positions.
  const cps = chars.map((c) => c.ch);
  const at = (mark: string, from: number) => [...mark].every((m, k) => cps[from + k] === m);
  const find = (mark: string, from: number) => {
    for (let j = from; j < cps.length; j++) if (at(mark, j)) return j;
    return -1;
  };
  let i = 0;
  while (i < chars.length) {
    let matched = false;
    for (const [mark, key] of MARKS) {
      if (chars[i]!.variable || !at(mark, i)) continue;
      if (state[key]) {
        state[key] = false;
        i += mark.length;
        matched = true;
        break;
      }
      // Opening marker needs a closing one later on the same line, with text between.
      const close = find(mark, i + mark.length);
      const newline = find('\n', i);
      if (close > i + mark.length && (newline === -1 || close < newline || key === 'mono')) {
        state[key] = true;
        i += mark.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    push(chars[i]!.ch, chars[i]!.variable);
    i++;
  }
  return out;
}

/** Rebuilds an editable draft from stored Meta components + variable specs (also for WABA import). */
export function fromMetaComponents(
  components: Component[],
  variables: Record<string, VariableSpec>,
  meta: { name: string; category: TemplateCategory; language: string },
): TemplateDraft {
  const d = emptyDraft(meta.name, meta.category, meta.language);
  d.variables = { ...variables };
  for (const c of components) {
    const type = String(c.type ?? '').toUpperCase();
    if (type === 'HEADER') {
      const format = String(c.format ?? '').toUpperCase();
      if (format === 'TEXT') d.header = { type: 'text', text: String(c.text ?? '') };
      else if (format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT') {
        const id = c[MEDIA_KEY];
        d.header = {
          type: format.toLowerCase() as 'image',
          ...(typeof id === 'string' ? { mediaFileId: id } : {}),
        };
      }
    } else if (type === 'LIMITED_TIME_OFFER') {
      const o = (c.limited_time_offer ?? {}) as Record<string, unknown>;
      const hours = Number(c[HOURS_KEY] ?? 48);
      d.offer = {
        text: String(o.text ?? ''),
        hasExpiration: o.has_expiration === true,
        hours: Number.isFinite(hours) ? hours : 48,
      };
    } else if (type === 'CAROUSEL' && Array.isArray(c.cards)) {
      let format: 'image' | 'video' = 'image';
      const cards = (c.cards as Component[]).map((card): CarouselCard => {
        const comps = Array.isArray(card.components) ? (card.components as Component[]) : [];
        const k: CarouselCard = { body: '', buttons: [] };
        for (const x of comps) {
          const t = String(x.type ?? '').toUpperCase();
          if (t === 'HEADER') {
            if (String(x.format ?? '').toUpperCase() === 'VIDEO') format = 'video';
            if (typeof x[MEDIA_KEY] === 'string') k.mediaFileId = x[MEDIA_KEY] as string;
          } else if (t === 'BODY') k.body = String(x.text ?? '');
          else if (t === 'BUTTONS' && Array.isArray(x.buttons))
            k.buttons = (x.buttons as Component[]).flatMap((b): CarouselCard['buttons'] => {
              const bt = String(b.type ?? '').toUpperCase();
              if (bt === 'QUICK_REPLY')
                return [{ type: 'quick_reply', text: String(b.text ?? '') }];
              if (bt === 'URL')
                return [{ type: 'url', text: String(b.text ?? ''), url: String(b.url ?? '') }];
              return [];
            });
        }
        return k;
      });
      d.carousel = { format, cards };
    } else if (type === 'BODY') d.body = String(c.text ?? '');
    else if (type === 'FOOTER') d.footer = String(c.text ?? '');
    else if (type === 'BUTTONS' && Array.isArray(c.buttons)) {
      d.buttons = (c.buttons as Component[]).flatMap((b): TemplateButton[] => {
        const t = String(b.type ?? '').toUpperCase();
        if (t === 'QUICK_REPLY') return [{ type: 'quick_reply', text: String(b.text ?? '') }];
        if (t === 'URL')
          return [{ type: 'url', text: String(b.text ?? ''), url: String(b.url ?? '') }];
        if (t === 'PHONE_NUMBER')
          return [
            { type: 'phone', text: String(b.text ?? ''), phone: String(b.phone_number ?? '') },
          ];
        if (t === 'COPY_CODE') return [{ type: 'copy_code', example: String(b.example ?? '') }];
        if (t === 'ORDER_DETAILS') return [{ type: 'order_details' }];
        if (t === 'FLOW') {
          const screen = typeof b.navigate_screen === 'string' ? b.navigate_screen : undefined;
          return [
            {
              type: 'form',
              text: String(b.text ?? ''),
              formId: typeof b[FORM_KEY] === 'string' ? (b[FORM_KEY] as string) : '',
              flowId: String(b.flow_id ?? ''),
              ...(screen ? { screen } : {}),
              ...(b.flow_action === 'data_exchange' ? { live: true } : {}),
            },
          ];
        }
        return [];
      });
    }
  }
  return d;
}

/**
 * Shape check for untrusted input (server actions accept any serialisable value). Returns null
 * when the structure is wrong; content rules are lint's job. Hard caps stop oversized payloads.
 */
export function parseDraft(input: unknown): TemplateDraft | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  const str = (v: unknown, max: number) =>
    typeof v === 'string' && [...v].length <= max ? v : null;
  const name = str(o.name, WA_LIMITS.nameMax);
  const body = str(o.body, 4096);
  const footer = str(o.footer ?? '', 500);
  const language = str(o.language, 10);
  const category = TEMPLATE_CATEGORIES.find((c) => c === o.category);
  if (
    name === null ||
    body === null ||
    footer === null ||
    !language ||
    !/^[a-z]{2}(_[A-Z]{2})?$/.test(language) ||
    !category
  )
    return null;

  const h = (o.header ?? { type: 'none' }) as Record<string, unknown>;
  let header: TemplateHeader;
  if (h.type === 'none') header = { type: 'none' };
  else if (h.type === 'text') {
    const text = str(h.text, 500);
    if (text === null) return null;
    header = { type: 'text', text };
  } else if (h.type === 'image' || h.type === 'video' || h.type === 'document') {
    if (h.mediaFileId !== undefined && !isFileId(h.mediaFileId)) return null;
    header = { type: h.type, ...(isFileId(h.mediaFileId) ? { mediaFileId: h.mediaFileId } : {}) };
  } else return null;

  if (!Array.isArray(o.buttons) || o.buttons.length > 20) return null;
  const buttons: TemplateButton[] = [];
  for (const raw of o.buttons as Array<Record<string, unknown>>) {
    const text = str(raw?.text ?? '', 100);
    if (text === null) return null;
    if (raw.type === 'quick_reply') buttons.push({ type: 'quick_reply', text });
    else if (raw.type === 'url' && str(raw.url, WA_LIMITS.urlMax) !== null)
      buttons.push({ type: 'url', text, url: raw.url as string });
    else if (raw.type === 'phone' && str(raw.phone, 30) !== null)
      buttons.push({ type: 'phone', text, phone: raw.phone as string });
    else if (raw.type === 'copy_code' && str(raw.example, 50) !== null)
      buttons.push({ type: 'copy_code', example: raw.example as string });
    else if (raw.type === 'order_details') buttons.push({ type: 'order_details' });
    else if (
      raw.type === 'form' &&
      typeof raw.formId === 'string' &&
      /^[0-9a-f-]{36}$/i.test(raw.formId) &&
      typeof raw.flowId === 'string' &&
      raw.flowId.length <= 30
    )
      buttons.push({
        type: 'form',
        text,
        formId: raw.formId,
        flowId: raw.flowId,
        ...(typeof raw.screen === 'string' && /^[A-Z_]{1,20}$/.test(raw.screen)
          ? { screen: raw.screen }
          : {}),
        ...(raw.live === true ? { live: true } : {}),
      });
    else return null;
  }

  const variables: Record<string, VariableSpec> = {};
  const vars =
    o.variables && typeof o.variables === 'object'
      ? (o.variables as Record<string, Record<string, unknown>>)
      : {};
  if (Object.keys(vars).length > 50) return null;
  for (const [slot, v] of Object.entries(vars)) {
    if (!/^(header\.1|body\.\d{1,2}|button\.\d{1,2}\.1)$/.test(slot)) return null;
    const sample = str(v?.sample ?? '', 500);
    const fallback = str(v?.fallback ?? '', 500);
    const binding = BINDING_SOURCES.find((b) => b.value === v?.binding)?.value;
    if (sample === null || fallback === null) return null;
    variables[slot] = {
      sample,
      ...(binding ? { binding } : {}),
      ...(fallback ? { fallback } : {}),
    };
  }
  let offer: TemplateOffer | undefined;
  if (o.offer !== undefined && o.offer !== null) {
    const x = o.offer as Record<string, unknown>;
    const text = str(x.text, 100);
    const hours = Number(x.hours ?? 48);
    if (text === null || typeof x.hasExpiration !== 'boolean' || !Number.isFinite(hours))
      return null;
    offer = { text, hasExpiration: x.hasExpiration, hours: Math.trunc(hours) };
  }
  let carousel: TemplateDraft['carousel'];
  if (o.carousel !== undefined && o.carousel !== null) {
    const x = o.carousel as Record<string, unknown>;
    if (
      (x.format !== 'image' && x.format !== 'video') ||
      !Array.isArray(x.cards) ||
      x.cards.length > 12
    )
      return null;
    const cards: CarouselCard[] = [];
    for (const raw of x.cards as Array<Record<string, unknown>>) {
      const cardBody = str(raw?.body ?? '', 500);
      if (cardBody === null || !Array.isArray(raw.buttons) || raw.buttons.length > 3) return null;
      if (raw.mediaFileId !== undefined && !isFileId(raw.mediaFileId)) return null;
      const cb: CarouselCard['buttons'] = [];
      for (const b of raw.buttons as Array<Record<string, unknown>>) {
        const text = str(b?.text ?? '', 100);
        if (text === null) return null;
        if (b.type === 'quick_reply') cb.push({ type: 'quick_reply', text });
        else if (b.type === 'url' && str(b.url, WA_LIMITS.urlMax) !== null)
          cb.push({ type: 'url', text, url: b.url as string });
        else return null;
      }
      cards.push({
        body: cardBody,
        buttons: cb,
        ...(isFileId(raw.mediaFileId) ? { mediaFileId: raw.mediaFileId } : {}),
      });
    }
    carousel = { format: x.format, cards };
  }
  return {
    name,
    category,
    language,
    header,
    body,
    footer,
    buttons,
    variables,
    ...(offer ? { offer } : {}),
    ...(carousel ? { carousel } : {}),
  };
}

function isFileId(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
  );
}
