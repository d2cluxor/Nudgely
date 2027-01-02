/**
 * SMS in India through DLT (BUILD-PLAN C2, doc 07 §6).
 *
 * Every SMS must match a content template the brand registered on a DLT portal, sent under one of
 * its registered headers (sender ids) with its Principal Entity id. We let the brand write the
 * message with our {{tokens}}, generate the exact DLT text with `{#var#}` placeholders for them to
 * register, and fill the values at send time. Rules: TRAI TCCCPR 2018 as amended 12 Feb 2025 and
 * 18 Sep 2026 (checked 2 Jan 2027: trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf,
 * trai.gov.in/sites/default/files/2026-09/Regulation_18092026.pdf). Headers now carry a
 * -P/-S/-T/-G suffix (promotional/service/transactional/government). Service messages on
 * explicit consent still exist but the consent lasts only seven days, so we register service
 * templates as implicit; transactional means a reply to the customer's own transaction within
 * 30 minutes (OTPs, confirmations).
 */

export type SmsPurpose = 'transactional' | 'marketing';
export type DltCategory = 'promotional' | 'service_implicit' | 'transactional';

/** Our purpose → the DLT category the template must be registered under. */
export const DLT_CATEGORY: Record<SmsPurpose, DltCategory> = {
  marketing: 'promotional',
  transactional: 'service_implicit',
};

export const DLT_CATEGORY_LABEL: Record<DltCategory, string> = {
  promotional: 'Promotional',
  service_implicit: 'Service (implicit)',
  transactional: 'Transactional',
};

/**
 * Promotional SMS only between these hours, India time: TRAI's time bands 00–06, 06–08, 08–10 and
 * 21–24 are off by default for every customer (TCCCPR 2018 Schedule-II; checked 2 Jan 2027:
 * trai.gov.in/sites/default/files/2025-01/RegulationUcc19072018.pdf).
 */
export const SMS_PROMO_WINDOW = { startHour: 10, endHour: 21 } as const;

export const SMS_LIMITS = {
  text: 1000,
  name: 80,
  /**
   * DLT `{#var#}`: at most 30 characters per value. MSG91 allows 40 (checked 2 Jan 2027:
   * msg91.com/help/dlt-registration-in-india/error-description-sms-not-matched-with-dlt-template);
   * we keep the lower 30 that other aggregators quote.
   */
  varLength: 30,
  /** `{#url#}` values may be longer; the domain must be whitelisted on DLT. */
  urlLength: 200,
  templates: 100,
} as const;

/** Tokens a brand can put in an SMS, with the DLT placeholder each becomes and a sample value. */
export const SMS_TOKENS = {
  first_name: { label: 'First name', dlt: '{#var#}', sample: 'Aanya' },
  brand_name: { label: 'Brand name', dlt: '{#var#}', sample: 'Rose & Co' },
  order_name: { label: 'Order number', dlt: '{#var#}', sample: '#1042' },
  order_total: { label: 'Order total', dlt: '{#var#}', sample: '₹1,499' },
  tracking_url: { label: 'Tracking link', dlt: '{#url#}', sample: 'https://track.example/AB12' },
  checkout_url: { label: 'Cart link', dlt: '{#url#}', sample: 'https://shop.example/cart/c1' },
  payment_url: { label: 'Payment link', dlt: '{#url#}', sample: 'https://pay.example/p/9f' },
} as const;
export type SmsToken = keyof typeof SMS_TOKENS;
export const SMS_TOKEN_KEYS = Object.keys(SMS_TOKENS) as SmsToken[];

const TOKEN_RE = /\{\{\s*([a-z_]+)\s*\}\}/g;

/** Tokens used in a template body, in order (repeats included: each is its own DLT variable). */
export function smsTokensIn(body: string): string[] {
  return [...body.matchAll(TOKEN_RE)].map((m) => m[1]!);
}

/** The exact text to register on DLT: every {{token}} becomes its `{#var#}` / `{#url#}` placeholder. */
export function dltText(body: string): string {
  return body.replace(
    TOKEN_RE,
    (_, k: string) => (SMS_TOKENS as Record<string, { dlt: string }>)[k]?.dlt ?? '{#var#}',
  );
}

/** Fill a template with values. Missing values are reported; over-long values are an error, never cut silently. */
export function fillSms(
  body: string,
  values: Partial<Record<string, string | null | undefined>>,
): { text: string; missing: string[]; tooLong: string[] } {
  const missing: string[] = [];
  const tooLong: string[] = [];
  const text = body.replace(TOKEN_RE, (_, k: string) => {
    const v = (values[k] ?? '').toString().trim();
    if (!v) {
      missing.push(k);
      return '';
    }
    const isUrl = (SMS_TOKENS as Record<string, { dlt: string }>)[k]?.dlt === '{#url#}';
    if (v.length > (isUrl ? SMS_LIMITS.urlLength : SMS_LIMITS.varLength)) tooLong.push(k);
    return v;
  });
  return { text, missing: [...new Set(missing)], tooLong: [...new Set(tooLong)] };
}

/** Sample text, for previews and test sends. */
export function sampleSms(body: string, brand?: string): string {
  return fillSms(
    body,
    Object.fromEntries(
      SMS_TOKEN_KEYS.map((k) => [
        k,
        k === 'brand_name' && brand ? brand.slice(0, 30) : SMS_TOKENS[k].sample,
      ]),
    ),
  ).text;
}

// GSM 03.38 basic character set and its extension table (each extension char costs two septets).
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';

/** How the text is encoded and how many SMS parts it takes (each part is charged). */
export function smsSegments(text: string): {
  encoding: 'gsm7' | 'ucs2';
  units: number;
  segments: number;
  perSegment: number;
} {
  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) septets += 1;
    else if (GSM_EXT.includes(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const per = septets <= 160 ? 160 : 153;
    return {
      encoding: 'gsm7',
      units: septets,
      segments: septets === 0 ? 0 : Math.ceil(septets / per),
      perSegment: per,
    };
  }
  // UCS-2 counts UTF-16 code units (an emoji is two).
  const units = text.length;
  const per = units <= 70 ? 70 : 67;
  return { encoding: 'ucs2', units, segments: Math.ceil(units / per), perSegment: per };
}

/**
 * Header (sender id) rules: 6 letters for service/transactional (checked 2 Jan 2027:
 * msg91.com/help/MSG91/dlt-faqs, "6 alphabet Header"). TRAI itself only says up to 11 alphanumeric
 * characters. 6 digits for promotional [EXT-VERIFY] — not in public docs as of 2 Jan 2027: MSG91
 * says only 6-letter headers send; an operator DLT portal manual or MSG91 support settles it.
 */
export function headerProblem(header: string, kind: 'service' | 'promotional'): string | null {
  if (kind === 'service' && !/^[A-Z]{6}$/.test(header))
    return 'A service header is exactly 6 capital letters, like ROSECO.';
  if (kind === 'promotional' && !/^\d{6}$/.test(header))
    return 'A promotional header is exactly 6 digits, as registered on DLT.';
  return null;
}

/**
 * DLT Principal Entity ids and template ids are long numbers (usually 19 digits; MSG91's own DLT id
 * is 19 digits, checked 2 Jan 2027: msg91.com/help/MSG91/dlt-faqs). The exact length is not in
 * public docs, so we accept 12–25 digits.
 */
export const DLT_ID = /^\d{12,25}$/;

/** Only Indian mobile numbers go over DLT. */
export function isIndianMobile(e164: string | null | undefined): boolean {
  return !!e164 && /^\+91[6-9]\d{9}$/.test(e164);
}

function istParts(at: Date): { hour: number; minute: number } {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  return {
    hour: Number(f.find((p) => p.type === 'hour')!.value),
    minute: Number(f.find((p) => p.type === 'minute')!.value),
  };
}

/** Promotional SMS may go now? If not, when is the next allowed moment (10:00 India time)? */
export function promoWindow(at: Date): { open: boolean; next: Date } {
  const { hour, minute } = istParts(at);
  if (hour >= SMS_PROMO_WINDOW.startHour && hour < SMS_PROMO_WINDOW.endHour)
    return { open: true, next: at };
  const minsNow = hour * 60 + minute;
  const start = SMS_PROMO_WINDOW.startHour * 60;
  const wait = minsNow < start ? start - minsNow : 24 * 60 - minsNow + start;
  const next = new Date(at.getTime() + wait * 60_000);
  next.setUTCSeconds(0, 0);
  return { open: false, next };
}

export interface SmsTemplateInput {
  name: string;
  purpose: SmsPurpose;
  body: string;
  dltTemplateId: string;
}

/** Validate a template; returns a cleaned copy or the first problem in plain words. */
export function cleanSmsTemplate(
  input: SmsTemplateInput,
): { ok: true; value: SmsTemplateInput } | { ok: false; error: string } {
  const name = input.name.trim().slice(0, SMS_LIMITS.name);
  const body = input.body.replace(/\r\n/g, '\n').trim();
  const dltTemplateId = input.dltTemplateId.replace(/\s/g, '');
  if (!name) return { ok: false, error: 'Give the template a name.' };
  if (input.purpose !== 'transactional' && input.purpose !== 'marketing')
    return { ok: false, error: 'Choose what the SMS is for.' };
  if (!body) return { ok: false, error: 'Write the message.' };
  if (body.length > SMS_LIMITS.text)
    return { ok: false, error: `Keep the message under ${SMS_LIMITS.text} characters.` };
  const unknown = smsTokensIn(body).filter((t) => !(t in SMS_TOKENS));
  if (unknown.length)
    return { ok: false, error: `Unknown field {{${unknown[0]}}}. Use the buttons to add fields.` };
  if (/\{#\w+#\}/.test(body))
    return {
      ok: false,
      error:
        'Use the field buttons ({{first_name}} etc.) instead of {#var#}: we make the DLT text for you.',
    };
  if (dltTemplateId && !DLT_ID.test(dltTemplateId))
    return { ok: false, error: 'The DLT template id is the long number from your DLT portal.' };
  if (input.purpose === 'marketing' && !/stop|opt.?out|unsub/i.test(body))
    return {
      ok: false,
      error:
        'Promotional SMS should tell people how to stop them, e.g. “To stop, reply STOP to …”.',
    };
  return { ok: true, value: { name, purpose: input.purpose, body, dltTemplateId } };
}

/** Delivery report states we understand, from any aggregator. */
export type SmsDeliveryState = 'delivered' | 'failed' | 'dnd' | 'rejected' | 'pending';

/** Failure reasons people can read. */
export const SMS_FAILURE_TEXT: Record<string, string> = {
  dnd: 'The number is on the Do Not Disturb list (promotional SMS are blocked).',
  rejected: 'The operator rejected it: header, template or text did not match DLT.',
  invalid_number: 'Not a working mobile number.',
  failed: 'The operator could not deliver it.',
  not_indian_number: 'Only Indian mobile numbers get SMS.',
  outside_window: 'Promotional SMS only go between 10 am and 9 pm.',
};
