import { parseBirthday } from './product-journeys';

/**
 * WhatsApp Flows ("forms" in the product): a brand builds a form from simple fields, we turn it
 * into Flow JSON, Meta hosts it, and a customer fills it in without leaving the chat. When they
 * submit, WhatsApp sends an `nfm_reply` with the answers (`response_json`) and our flow token.
 *
 * Static forms only need Flow JSON. Forms with live data (dynamic) also need an endpoint; see
 * flow-endpoint helpers in @nudgely/crypto.
 * Limits, categories, statuses and versions follow Meta's Flows pages (Flow JSON 7.3 is the
 * recommended version; flow_message_version must be "3").
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/flows/guides/components)
 */

export const FLOW_JSON_VERSION = '7.3';
export const FLOW_MESSAGE_VERSION = '3';

/** Meta's Flow categories (at least one is required when creating a Flow). */
export const FLOW_CATEGORIES = [
  'SIGN_UP',
  'SIGN_IN',
  'APPOINTMENT_BOOKING',
  'LEAD_GENERATION',
  'CONTACT_US',
  'CUSTOMER_SUPPORT',
  'SURVEY',
  'OTHER',
] as const;
export type FlowCategory = (typeof FLOW_CATEGORIES)[number];
export const FLOW_CATEGORY_LABELS: Record<FlowCategory, string> = {
  SIGN_UP: 'Sign up',
  SIGN_IN: 'Sign in',
  APPOINTMENT_BOOKING: 'Booking',
  LEAD_GENERATION: 'Lead capture',
  CONTACT_US: 'Contact us',
  CUSTOMER_SUPPORT: 'Support',
  SURVEY: 'Survey',
  OTHER: 'Other',
};

/** Meta's Flow statuses, as we store them (lower case). */
export const FLOW_STATUSES = ['draft', 'published', 'deprecated', 'blocked', 'throttled'] as const;
export type FlowStatus = (typeof FLOW_STATUSES)[number];

export const FORM_FIELD_KINDS = [
  'short_text',
  'long_text',
  'email',
  'phone',
  'number',
  'date',
  'dropdown',
  'choice',
  'checkboxes',
  'opt_in',
] as const;
export type FormFieldKind = (typeof FORM_FIELD_KINDS)[number];
export const FORM_FIELD_LABELS: Record<FormFieldKind, string> = {
  short_text: 'Short answer',
  long_text: 'Long answer',
  email: 'Email address',
  phone: 'Phone number',
  number: 'Number',
  date: 'Date',
  dropdown: 'Dropdown',
  choice: 'Pick one',
  checkboxes: 'Pick any',
  opt_in: 'Tick box (agree)',
};
const WITH_OPTIONS: ReadonlySet<FormFieldKind> = new Set(['dropdown', 'choice', 'checkboxes']);

/** Where an answer is saved on the contact. Custom fields are `attr:<key>`. */
export const FORM_SAVE_TARGETS = [
  'first_name',
  'last_name',
  'email',
  'birthday',
  'marketing_opt_in',
] as const;
export type FormSaveTarget = (typeof FORM_SAVE_TARGETS)[number] | `attr:${string}`;
export const FORM_SAVE_LABELS: Record<(typeof FORM_SAVE_TARGETS)[number], string> = {
  first_name: 'First name',
  last_name: 'Last name',
  email: 'Email',
  birthday: 'Birthday',
  marketing_opt_in: 'WhatsApp marketing opt-in',
};

export interface FormField {
  /** Answer key: lower case letters, digits and underscores, starting with a letter. */
  id: string;
  kind: FormFieldKind;
  label: string;
  required: boolean;
  /** Dropdown, pick one and pick any. */
  options?: string[];
  helper?: string;
  saveTo?: FormSaveTarget | null;
  /** Live forms: a dropdown on the first page filled from the number's WhatsApp catalog. */
  optionsFrom?: 'catalog' | null;
}

export interface FormPage {
  title: string;
  /** Optional text shown above the fields. */
  intro?: string;
  fields: FormField[];
}

export interface FormDefinition {
  pages: FormPage[];
  /** Button on the last page. */
  submitLabel: string;
  /** Live forms: name questions on the first page start filled in with what we know. */
  prefill?: boolean;
}

/** A live form asks our endpoint for data when it opens (needs a key on the number). */
export function isLiveForm(def: FormDefinition): boolean {
  return (
    Boolean(def.prefill) || def.pages.some((p) => p.fields.some((f) => f.optionsFrom === 'catalog'))
  );
}

const isPrefillField = (f: FormField) => f.saveTo === 'first_name' || f.saveTo === 'last_name';

/** Limits we enforce (Meta's are similar or looser). */
export const FORM_LIMITS = {
  pages: 5,
  fieldsPerPage: 8,
  pageTitle: 30,
  intro: 400,
  label: 20,
  choiceLabel: 30,
  optInLabel: 120,
  helper: 80,
  options: 20,
  optionText: 30,
  footer: 30,
  cta: 30,
  messageBody: 1024,
} as const;
const L = FORM_LIMITS;

const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const ATTR_RE = /^attr:[a-z][a-z0-9_]{0,39}$/;
const RESERVED_IDS = new Set(['flow_token', 'screen', 'data', 'form']);

/** Meta: TextInput, TextArea and Dropdown labels 20; radio and checkbox groups 30; DatePicker 40. */
export function labelLimit(kind: FormFieldKind): number {
  if (kind === 'opt_in') return L.optInLabel;
  if (kind === 'choice' || kind === 'checkboxes' || kind === 'date') return L.choiceLabel;
  return L.label;
}

/** Problems a person can fix, in plain words; empty when the form can be published. */
export function validateForm(def: FormDefinition): string[] {
  const errs: string[] = [];
  const len = (v: string | undefined) => (v ?? '').trim().length;
  if (!Array.isArray(def.pages) || !def.pages.length) return ['Add at least one page.'];
  if (def.pages.length > L.pages) errs.push(`A form can have at most ${L.pages} pages.`);
  if (!len(def.submitLabel)) errs.push('The submit button needs a label.');
  if (len(def.submitLabel) > L.footer)
    errs.push(`Keep the submit button under ${L.footer} characters.`);
  const ids = new Set<string>();
  let fields = 0;
  def.pages.forEach((p, pi) => {
    const where = def.pages.length > 1 ? `Page ${pi + 1}: ` : '';
    if (!len(p.title)) errs.push(`${where}the page needs a title.`);
    if (len(p.title) > L.pageTitle)
      errs.push(`${where}keep the title under ${L.pageTitle} characters.`);
    if (len(p.intro) > L.intro) errs.push(`${where}keep the text under ${L.intro} characters.`);
    if (!p.fields.length) errs.push(`${where}add at least one question.`);
    if (p.fields.length > L.fieldsPerPage)
      errs.push(`${where}use at most ${L.fieldsPerPage} questions per page.`);
    for (const f of p.fields) {
      fields++;
      const name = f.label.trim() || f.id;
      if (!(FORM_FIELD_KINDS as readonly string[]).includes(f.kind))
        errs.push(`${where}“${name}” has an unknown type.`);
      if (!ID_RE.test(f.id) || RESERVED_IDS.has(f.id))
        errs.push(`${where}“${name}” needs a key of lower-case letters, digits and _.`);
      if (ids.has(f.id)) errs.push(`Two questions use the key “${f.id}”.`);
      ids.add(f.id);
      if (!len(f.label)) errs.push(`${where}a question has no label.`);
      if (len(f.label) > labelLimit(f.kind))
        errs.push(`${where}“${name}” is over ${labelLimit(f.kind)} characters.`);
      if (len(f.helper) > L.helper)
        errs.push(`${where}the hint on “${name}” is over ${L.helper} characters.`);
      if (f.optionsFrom && f.optionsFrom !== 'catalog')
        errs.push(`${where}“${name}” has an unknown option source.`);
      if (f.optionsFrom === 'catalog' && f.kind !== 'dropdown')
        errs.push(`${where}only a dropdown can list catalog products.`);
      if (f.optionsFrom === 'catalog' && pi > 0)
        errs.push(`${where}put the catalog dropdown “${name}” on the first page.`);
      if (WITH_OPTIONS.has(f.kind) && f.optionsFrom !== 'catalog') {
        const opts = (f.options ?? []).map((o) => o.trim()).filter(Boolean);
        if (opts.length < 2) errs.push(`${where}“${name}” needs at least 2 options.`);
        if (opts.length > L.options)
          errs.push(`${where}“${name}” can have at most ${L.options} options.`);
        if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length)
          errs.push(`${where}“${name}” has the same option twice.`);
        if (opts.some((o) => o.length > L.optionText))
          errs.push(`${where}options of “${name}” must be under ${L.optionText} characters.`);
      }
      if (f.saveTo) {
        const t = f.saveTo;
        const ok = (FORM_SAVE_TARGETS as readonly string[]).includes(t) || ATTR_RE.test(t);
        if (!ok) errs.push(`${where}“${name}” saves to an unknown contact field.`);
        if (t === 'marketing_opt_in' && f.kind !== 'opt_in')
          errs.push(`${where}only a tick box can record the opt-in.`);
        if (t === 'email' && f.kind !== 'email')
          errs.push(`${where}save an email address from an “Email address” question.`);
        if (t === 'birthday' && f.kind !== 'date')
          errs.push(`${where}save a birthday from a “Date” question.`);
        if ((t === 'first_name' || t === 'last_name') && f.kind !== 'short_text')
          errs.push(`${where}save a name from a “Short answer” question.`);
      }
    }
  });
  if (!fields) errs.push('Add at least one question.');
  const targets = def.pages.flatMap((p) => p.fields.map((f) => f.saveTo)).filter(Boolean);
  if (new Set(targets).size !== targets.length)
    errs.push('Two questions save to the same contact field.');
  return [...new Set(errs)];
}

/** Turns a label into an answer key: "Your email" → "your_email". */
export function fieldKey(label: string, taken: Iterable<string> = []): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, 'f_$1')
      .slice(0, 30) || 'answer';
  const used = new Set(taken);
  let k = RESERVED_IDS.has(base) ? `${base}_1` : base;
  for (let i = 2; used.has(k); i++) k = `${base}_${i}`;
  return k;
}

const screenId = (i: number) => `PAGE_${String.fromCharCode(65 + i)}`;
type Json = Record<string, unknown>;

function component(f: FormField, live = false): Json {
  const label = f.label.trim();
  const helper = f.helper?.trim() ? { 'helper-text': f.helper.trim() } : {};
  const source = () =>
    (f.options ?? [])
      .map((o) => o.trim())
      .filter(Boolean)
      .map((o) => ({ id: o, title: o }));
  switch (f.kind) {
    case 'short_text':
    case 'email':
    case 'phone':
    case 'number':
      return {
        type: 'TextInput',
        name: f.id,
        label,
        'input-type': f.kind === 'short_text' ? 'text' : f.kind,
        required: f.required,
        ...(live && isPrefillField(f) ? { 'init-value': `\${data.prefill_${f.id}}` } : {}),
        ...helper,
      };
    case 'long_text':
      return { type: 'TextArea', name: f.id, label, required: f.required, ...helper };
    case 'date':
      return { type: 'DatePicker', name: f.id, label, required: f.required, ...helper };
    case 'dropdown':
      return {
        type: 'Dropdown',
        name: f.id,
        label,
        required: f.required,
        'data-source': live && f.optionsFrom === 'catalog' ? `\${data.${f.id}_options}` : source(),
      };
    case 'choice':
      return {
        type: 'RadioButtonsGroup',
        name: f.id,
        label,
        required: f.required,
        'data-source': source(),
      };
    case 'checkboxes':
      return {
        type: 'CheckboxGroup',
        name: f.id,
        label,
        required: f.required,
        'data-source': source(),
      };
    case 'opt_in':
      return { type: 'OptIn', name: f.id, label, required: f.required };
  }
}

const dataType = (f: FormField): Json =>
  f.kind === 'checkboxes'
    ? { type: 'array', items: { type: 'string' }, __example__: [] }
    : f.kind === 'opt_in'
      ? { type: 'boolean', __example__: false }
      : { type: 'string', __example__: '' };

/**
 * Flow JSON for a static form: one screen per page. Answers from earlier pages travel in the
 * navigate payload; the last page completes with every answer. Values from this page are
 * `${form.key}`, earlier ones `${data.key}`.
 */
export function formToFlowJson(def: FormDefinition): Json {
  const live = isLiveForm(def);
  const screens = def.pages.map((p, i) => {
    const last = i === def.pages.length - 1;
    const earlier = def.pages.slice(0, i).flatMap((x) => x.fields);
    const here = p.fields;
    const carry: Json = {};
    for (const f of earlier) carry[f.id] = `\${data.${f.id}}`;
    for (const f of here) carry[f.id] = `\${form.${f.id}}`;
    const children: Json[] = [];
    if (p.intro?.trim()) children.push({ type: 'TextBody', text: p.intro.trim() });
    for (const f of here) children.push(component(f, live && i === 0));
    children.push({
      type: 'Footer',
      label: last ? def.submitLabel.trim() : 'Continue',
      'on-click-action': last
        ? { name: 'complete', payload: carry }
        : { name: 'navigate', next: { type: 'screen', name: screenId(i + 1) }, payload: carry },
    });
    const data: Json = {};
    for (const f of earlier) data[f.id] = dataType(f);
    if (live && i === 0)
      for (const f of here) {
        if (f.optionsFrom === 'catalog')
          data[`${f.id}_options`] = {
            type: 'array',
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, title: { type: 'string' } },
            },
            __example__: [{ id: 'sku_1', title: 'Example product' }],
          };
        else if (isPrefillField(f)) data[`prefill_${f.id}`] = { type: 'string', __example__: '' };
      }
    return {
      id: screenId(i),
      title: p.title.trim(),
      ...(Object.keys(data).length ? { data } : {}),
      ...(last ? { terminal: true, success: true } : {}),
      layout: { type: 'SingleColumnLayout', children },
    };
  });
  if (!live) return { version: FLOW_JSON_VERSION, screens };
  const routing: Record<string, string[]> = {};
  def.pages.forEach(
    (_, i) => (routing[screenId(i)] = i < def.pages.length - 1 ? [screenId(i + 1)] : []),
  );
  return { version: FLOW_JSON_VERSION, data_api_version: '3.0', routing_model: routing, screens };
}

/** What a live form's first page needs, from what the endpoint knows. */
export interface LiveFormContext {
  firstName?: string | null;
  lastName?: string | null;
  /** In-stock catalog products (retailer id, name, price). */
  products: Array<{ id: string; name: string; price?: string | null }>;
}

/** The INIT answer for a live form: the first screen and its data. */
export function liveFormInit(
  def: FormDefinition,
  c: LiveFormContext,
): { screen: string; data: Json } {
  const data: Json = {};
  for (const f of def.pages[0]?.fields ?? []) {
    if (f.optionsFrom === 'catalog') {
      const opts = c.products.slice(0, 200).map((x) => ({
        id: x.id.slice(0, 100),
        title: (x.price ? `${x.name} · ${x.price}` : x.name).slice(0, L.optionText),
      }));
      data[`${f.id}_options`] = opts.length
        ? opts
        : [{ id: 'none', title: 'Nothing in the catalog yet' }];
    } else if (isPrefillField(f)) {
      const v = f.saveTo === 'first_name' ? c.firstName : c.lastName;
      data[`prefill_${f.id}`] = def.prefill ? (v ?? '').slice(0, 80) : '';
    }
  }
  return { screen: screenId(0), data };
}

// ---------------------------------------------------------------------------
// Tokens and answers
// ---------------------------------------------------------------------------

/** Our flow token names the form, so a reply can be tied back to it: nf1.<formId>.<nonce>. */
export function flowToken(formId: string, nonce: string): string {
  return `nf1.${formId}.${nonce.replace(/[^A-Za-z0-9]/g, '').slice(0, 16)}`;
}
const TOKEN_RE =
  /^nf1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9]{1,16})$/i;
export function parseFlowToken(
  token: string | undefined | null,
): { formId: string; nonce: string } | null {
  const m = TOKEN_RE.exec(token ?? '');
  return m ? { formId: m[1]!.toLowerCase(), nonce: m[2]! } : null;
}

export type FormValue = string | string[] | boolean;

/** Parses nfm_reply.response_json: the token and the answers (unknown shapes dropped). */
export function parseFlowResponse(raw: string | undefined | null): {
  flowToken: string | null;
  values: Record<string, FormValue>;
} {
  let o: unknown;
  try {
    o = JSON.parse(raw ?? '');
  } catch {
    return { flowToken: null, values: {} };
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { flowToken: null, values: {} };
  const values: Record<string, FormValue> = {};
  let token: string | null = null;
  for (const [k, v] of Object.entries(o as Record<string, unknown>).slice(0, 100)) {
    if (k === 'flow_token') {
      token = typeof v === 'string' ? v.slice(0, 200) : null;
      continue;
    }
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(k)) continue;
    if (typeof v === 'string') values[k] = v.slice(0, 2000);
    else if (typeof v === 'boolean') values[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) values[k] = String(v);
    else if (Array.isArray(v))
      values[k] = v
        .filter((x): x is string => typeof x === 'string')
        .slice(0, 20)
        .map((x) => x.slice(0, 200));
  }
  return { flowToken: token, values };
}

export interface FormAnswer {
  key: string;
  label: string;
  /** Shown to people: lists joined with commas, ticks as Yes/No. */
  text: string;
}

export interface ContactUpdates {
  firstName?: string;
  lastName?: string;
  email?: string;
  birthday?: string;
  attributes: Record<string, string>;
  optIn: boolean;
}

/** A date picker answer as YYYY-MM-DD (newer Flows send that; older ones epoch milliseconds). */
export function flowDate(v: string): string | null {
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  if (/^\d{10,13}$/.test(t)) {
    const ms = Number(t.length === 10 ? `${t}000` : t);
    // Meta sends the picked day at midnight UTC; read it in India time to stay on that day.
    return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
  }
  return null;
}

const display = (v: FormValue | undefined): string =>
  v === undefined
    ? ''
    : typeof v === 'boolean'
      ? v
        ? 'Yes'
        : 'No'
      : Array.isArray(v)
        ? v.join(', ')
        : v.trim();

/** Answers in the form's order, with labels, plus what to save on the contact. */
export function readAnswers(
  def: FormDefinition,
  values: Record<string, FormValue>,
): { answers: FormAnswer[]; updates: ContactUpdates } {
  const answers: FormAnswer[] = [];
  const updates: ContactUpdates = { attributes: {}, optIn: false };
  const known = new Set<string>();
  for (const f of def.pages.flatMap((p) => p.fields)) {
    known.add(f.id);
    const v = values[f.id];
    const text = display(v);
    answers.push({ key: f.id, label: f.label, text });
    if (!f.saveTo || !text) continue;
    const t = f.saveTo;
    if (t === 'first_name') updates.firstName = text.slice(0, 100);
    else if (t === 'last_name') updates.lastName = text.slice(0, 100);
    else if (t === 'email') {
      if (/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(text)) updates.email = text.toLowerCase();
    } else if (t === 'birthday') {
      const iso = flowDate(text);
      if (iso && parseBirthday(iso)) updates.birthday = iso;
    } else if (t === 'marketing_opt_in') updates.optIn = v === true;
    else if (t.startsWith('attr:')) updates.attributes[t.slice(5)] = text.slice(0, 500);
  }
  // Answers the form no longer asks (it changed after sending) are kept under their key.
  for (const [k, v] of Object.entries(values))
    if (!known.has(k)) answers.push({ key: k, label: k, text: display(v) });
  return { answers, updates };
}

/** One line for the inbox and search: "Signed up: Name: Asha · Email: asha@…". */
export function answersPreview(formName: string, answers: FormAnswer[]): string {
  const parts = answers.filter((a) => a.text).map((a) => `${a.label}: ${a.text}`);
  return `📝 ${formName}${parts.length ? `\n${parts.join('\n')}` : ''}`.slice(0, 4000);
}

// ---------------------------------------------------------------------------
// Ready-made forms
// ---------------------------------------------------------------------------

export interface FormStarter {
  key: string;
  name: string;
  description: string;
  category: FlowCategory;
  /** Message text and button when sending it. */
  body: string;
  cta: string;
  definition: FormDefinition;
}

const f = (
  id: string,
  kind: FormFieldKind,
  label: string,
  extra: Partial<FormField> = {},
): FormField => ({ id, kind, label, required: true, ...extra });

export const FORM_STARTERS: FormStarter[] = [
  {
    key: 'signup',
    name: 'Join our VIP list',
    description: 'Name, email and birthday, with a tick box for offers on WhatsApp.',
    category: 'SIGN_UP',
    body: 'Join our VIP list for early access to sales and a birthday treat. It takes 20 seconds.',
    cta: 'Join now',
    definition: {
      submitLabel: 'Join',
      pages: [
        {
          title: 'Join the VIP list',
          intro: 'Tell us a little about you.',
          fields: [
            f('first_name', 'short_text', 'First name', { saveTo: 'first_name' }),
            f('email', 'email', 'Email', { required: false, saveTo: 'email' }),
            f('birthday', 'date', 'Birthday (for a treat)', {
              required: false,
              saveTo: 'birthday',
            }),
            f(
              'offers',
              'opt_in',
              'Send me offers and new arrivals on WhatsApp. I can reply STOP anytime.',
              { required: false, saveTo: 'marketing_opt_in' },
            ),
          ],
        },
      ],
    },
  },
  {
    key: 'feedback',
    name: 'Quick feedback',
    description: 'A 1–5 rating and what we could do better.',
    category: 'SURVEY',
    body: 'How was your order? Your feedback takes 15 seconds and helps us a lot.',
    cta: 'Give feedback',
    definition: {
      submitLabel: 'Send feedback',
      pages: [
        {
          title: 'Your feedback',
          fields: [
            f('rating', 'choice', 'How was your experience?', {
              options: ['5 – Loved it', '4 – Good', '3 – Okay', '2 – Not great', '1 – Bad'],
              saveTo: 'attr:last_rating',
            }),
            f('better', 'long_text', 'How can we improve?', { required: false }),
          ],
        },
      ],
    },
  },
  {
    key: 'callback',
    name: 'Book a callback',
    description: 'A day, a time slot and what it is about.',
    category: 'APPOINTMENT_BOOKING',
    body: 'Want to talk to our team? Pick a time and we will call you.',
    cta: 'Book a call',
    definition: {
      submitLabel: 'Book',
      pages: [
        {
          title: 'Book a callback',
          fields: [
            f('name', 'short_text', 'Your name', { saveTo: 'first_name' }),
            f('day', 'date', 'Day'),
            f('slot', 'dropdown', 'Time', {
              options: [
                '10 am – 12 pm',
                '12 pm – 2 pm',
                '2 pm – 4 pm',
                '4 pm – 6 pm',
                '6 pm – 8 pm',
              ],
            }),
            f('topic', 'long_text', 'What is it about?', { required: false }),
          ],
        },
      ],
    },
  },
  {
    key: 'product_finder',
    name: 'Find the right product',
    description: 'What they want, for whom and their budget, to recommend products.',
    category: 'LEAD_GENERATION',
    body: 'Not sure what to pick? Answer 3 quick questions and we will suggest the best match.',
    cta: 'Find my match',
    definition: {
      submitLabel: 'Show me',
      pages: [
        {
          title: 'Find your match',
          fields: [
            f('looking_for', 'dropdown', 'What do you need?', {
              options: ['A gift', 'Something for me', 'A bulk or corporate order'],
              saveTo: 'attr:looking_for',
            }),
            f('budget', 'choice', 'Budget', {
              options: ['Under ₹500', '₹500 – ₹1,500', '₹1,500 – ₹3,000', 'Over ₹3,000'],
              saveTo: 'attr:budget',
            }),
            f('notes', 'long_text', 'Anything else?', { required: false }),
          ],
        },
      ],
    },
  },
  {
    key: 'return_request',
    name: 'Return or exchange',
    description: 'Order number, reason and details, for the support team.',
    category: 'CUSTOMER_SUPPORT',
    body: 'Need to return or exchange something? Fill in this short form and our team will get back to you.',
    cta: 'Start a return',
    definition: {
      submitLabel: 'Submit',
      pages: [
        {
          title: 'Return or exchange',
          fields: [
            f('order_number', 'short_text', 'Order number', { helper: 'For example #1042' }),
            f('want', 'choice', 'What would you like?', {
              options: [
                'Return for a refund',
                'Exchange for another size',
                'Exchange for another item',
              ],
            }),
            f('reason', 'dropdown', 'Reason', {
              options: ['Wrong size', 'Damaged', 'Not as shown', 'Changed my mind', 'Other'],
            }),
            f('details', 'long_text', 'Details', { required: false }),
          ],
        },
      ],
    },
  },
  {
    key: 'address_update',
    name: 'Update delivery address',
    description: 'A new address and pincode, for COD orders that need a correction.',
    category: 'CUSTOMER_SUPPORT',
    body: 'Please share the correct delivery address for your order.',
    cta: 'Update address',
    definition: {
      submitLabel: 'Save address',
      pages: [
        {
          title: 'Delivery address',
          fields: [
            f('address', 'long_text', 'Full address'),
            f('landmark', 'short_text', 'Landmark', { required: false }),
            f('pincode', 'number', 'Pincode', { saveTo: 'attr:pincode' }),
          ],
        },
      ],
    },
  },
];

export const formStarter = (key: string): FormStarter | undefined =>
  FORM_STARTERS.find((s) => s.key === key);

/** Reads a stored definition (jsonb) back, dropping anything malformed. */
export function parseFormDefinition(raw: unknown): FormDefinition {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const s = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');
  const pages = Array.isArray(o.pages) ? o.pages.slice(0, 10) : [];
  return {
    submitLabel: s(o.submitLabel, 60) || 'Submit',
    pages: pages.map((p: Record<string, unknown>) => ({
      title: s(p?.title, 60),
      ...(s(p?.intro, 1000) ? { intro: s(p?.intro, 1000) } : {}),
      fields: (Array.isArray(p?.fields) ? p.fields.slice(0, 20) : []).map(
        (x: Record<string, unknown>) => ({
          id: s(x?.id, 60),
          kind: ((FORM_FIELD_KINDS as readonly string[]).includes(s(x?.kind))
            ? s(x?.kind)
            : 'short_text') as FormFieldKind,
          label: s(x?.label, 200),
          required: x?.required === true,
          ...(Array.isArray(x?.options)
            ? {
                options: (x.options as unknown[])
                  .filter((v): v is string => typeof v === 'string')
                  .slice(0, 30),
              }
            : {}),
          ...(s(x?.helper, 200) ? { helper: s(x?.helper, 200) } : {}),
          ...(s(x?.saveTo, 60) ? { saveTo: s(x?.saveTo, 60) as FormSaveTarget } : {}),
          ...(x?.optionsFrom === 'catalog' ? { optionsFrom: 'catalog' as const } : {}),
        }),
      ),
    })),
    ...(o.prefill === true ? { prefill: true } : {}),
  };
}
