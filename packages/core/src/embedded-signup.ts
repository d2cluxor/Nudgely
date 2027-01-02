/**
 * Meta Embedded Signup (BUILD-PLAN A9, doc 07 §3.3) and coexistence: a brand connects its
 * WhatsApp number from inside Nudgely through Meta's popup, either a new number for the Cloud
 * API, or the number it already uses in the WhatsApp Business app, which keeps working
 * ("coexistence"). Facts below follow Meta's Embedded Signup pages: v5 is current (coexistence
 * offered by default), v4 still served; v2/v3 retired 15 Oct 2026. On v5 the finish message names
 * the account in `messaging_account_ids` (same ids as the old `waba_id`), not `waba_id`.
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-5)
 */

export type SignupVersion = 'v4' | 'v5';

/** The `extras` for FB.login. On v5 coexistence is offered unless switched off. */
export function signupExtras(
  version: SignupVersion,
  opts: { coexistence: boolean },
): Record<string, unknown> {
  if (version === 'v5')
    return opts.coexistence
      ? { version: 'v5' }
      : { version: 'v5', features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }] };
  return opts.coexistence
    ? { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' }
    : { setup: {} };
}

export type SignupMessage =
  | {
      kind: 'finish';
      coexistence: boolean;
      wabaId: string;
      phoneNumberId: string | null;
      businessId: string | null;
    }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; message: string; code: string | null; sessionId: string | null }
  | { kind: 'ignore' };

const META_ID = /^\d{5,30}$/;
const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const id = (v: unknown) => {
  const t = typeof v === 'number' ? String(v) : s(v);
  return t && META_ID.test(t) ? t : null;
};
/** First valid id of a list (v5 `messaging_account_ids`, multi-account `waba_ids`). */
const firstId = (v: unknown) => (Array.isArray(v) ? (v.map(id).find(Boolean) ?? null) : null);

/**
 * Reads one `message` event from the popup. Only messages from a facebook.com origin with
 * type WA_EMBEDDED_SIGNUP count; anything else is ignored.
 */
export function parseSignupMessage(origin: string, data: unknown): SignupMessage {
  let host: string;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:') return { kind: 'ignore' };
    host = u.hostname;
  } catch {
    return { kind: 'ignore' };
  }
  if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return { kind: 'ignore' };
  let d: unknown = data;
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      return { kind: 'ignore' };
    }
  }
  const m = d && typeof d === 'object' ? (d as Record<string, unknown>) : null;
  if (!m || m.type !== 'WA_EMBEDDED_SIGNUP') return { kind: 'ignore' };
  const p = m.data && typeof m.data === 'object' ? (m.data as Record<string, unknown>) : {};
  const event = s(m.event) ?? '';
  if (event === 'FINISH' || event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
    const wabaId = id(p.waba_id) ?? firstId(p.messaging_account_ids) ?? firstId(p.waba_ids);
    if (!wabaId)
      return {
        kind: 'error',
        message: 'Meta did not return a WhatsApp Business Account.',
        code: null,
        sessionId: null,
      };
    return {
      kind: 'finish',
      coexistence: event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      wabaId,
      phoneNumberId: id(p.phone_number_id),
      businessId: id(p.business_id),
    };
  }
  if (event === 'CANCEL') return { kind: 'cancel', step: s(p.current_step) };
  if (event === 'ERROR')
    return {
      kind: 'error',
      message: (s(p.error_message) ?? 'Meta reported an error.').slice(0, 300),
      code: s(p.error_code) ?? (typeof p.error_code === 'number' ? String(p.error_code) : null),
      sessionId: s(p.session_id),
    };
  return { kind: 'ignore' };
}

/** Plain words for where the brand stopped in the popup. */
export function signupStepLabel(step: string | null): string {
  switch (step) {
    case 'BUSINESS_ACCOUNT_SELECTION':
    case 'BUSINESS_PORTFOLIO':
      return 'choosing the business portfolio';
    case 'WABA_SELECTION':
      return 'choosing the WhatsApp Business Account';
    case 'PHONE_NUMBER_SETUP':
    case 'PHONE_NUMBER_SELECTION':
      return 'adding the phone number';
    case 'PHONE_NUMBER_VERIFICATION':
      return 'verifying the phone number with a code';
    case 'PERMISSIONS':
      return 'giving permissions';
    default:
      return 'in the Meta window';
  }
}

// -- coexistence --------------------------------------------------------------------------

/** A number used in both the WhatsApp Business app and the Cloud API sends at most this. */
export const COEXISTENCE_THROUGHPUT_MPS = 20;
/** Contacts and chat history must be requested within this many hours of onboarding. */
export const COEXISTENCE_SYNC_HOURS = 24;
/** History webhook error when the brand chose not to share its chats. */
export const HISTORY_DECLINED_CODE = '2593109';
/** Smb sync already requested for this number (treated as done). */
export const SYNC_ALREADY_REQUESTED_CODE = '135000';

export const COEXISTENCE_LIMITS = [
  'Sending is capped at 20 messages a second.',
  'Group chats, broadcast lists and calls stay in the app only.',
  "The app's catalog, labels, quick replies, greeting and away messages are not used by Nudgely.",
  'Linked computers (WhatsApp Web/Desktop) are unlinked once; link them again in the app. Windows is not supported.',
  'To disconnect, the owner removes Nudgely inside the WhatsApp Business app.',
];

export type CoexEvent =
  | {
      kind: 'echo';
      providerMessageId: string;
      to: string;
      occurredAt: Date;
      type: string;
      text: string | null;
    }
  | {
      kind: 'history';
      threads: Array<{
        customer: string;
        messages: Array<{
          providerMessageId: string;
          fromBusiness: boolean;
          occurredAt: Date;
          type: string;
          text: string | null;
          status: string | null;
        }>;
      }>;
      progress: number | null;
    }
  | { kind: 'history_declined' }
  | {
      kind: 'contact';
      action: 'add' | 'remove';
      phone: string;
      fullName: string | null;
      firstName: string | null;
    };

const obj = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const arr = (v: unknown) => (Array.isArray(v) ? v : []);
const e164 = (v: unknown) => {
  const d = (typeof v === 'string' || typeof v === 'number' ? String(v) : '').replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(d) ? `+${d}` : null;
};
const when = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};
const textOf = (m: Record<string, unknown>) => {
  const t =
    s(obj(m.text)?.body) ??
    s(obj(m.image)?.caption) ??
    s(obj(m.video)?.caption) ??
    s(obj(m.document)?.caption);
  return t ? t.slice(0, 4096) : null;
};
const cleanName = (v: unknown) => {
  const t = Array.from(s(v) ?? '')
    .filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)
    .join('')
    .trim()
    .slice(0, 80);
  return t || null;
};

/** Parses a routed coexistence slice (smb_message_echoes, history, smb_app_state_sync). */
export function parseCoexSlice(slice: unknown): CoexEvent[] {
  const sl = obj(slice);
  if (!sl) return [];
  if (sl.type === 'echo') {
    const m = obj(sl.message);
    const pid = s(m?.id);
    const to = e164(m?.to);
    if (!m || !pid || !to) return [];
    return [
      {
        kind: 'echo',
        providerMessageId: pid,
        to,
        occurredAt: when(m.timestamp),
        type: (s(m.type) ?? 'other').slice(0, 32),
        text: textOf(m),
      },
    ];
  }
  if (sl.type === 'history') {
    const h = obj(sl.chunk);
    if (!h) return [];
    if (arr(h.errors).some((e) => String(obj(e)?.code ?? '') === HISTORY_DECLINED_CODE))
      return [{ kind: 'history_declined' }];
    const progressRaw = Number(obj(h.metadata)?.progress);
    const threads = [];
    for (const t of arr(h.threads)) {
      const th = obj(t);
      const customer = e164(th?.id);
      if (!th || !customer) continue;
      const messages = [];
      for (const x of arr(th.messages)) {
        const m = obj(x);
        const pid = s(m?.id);
        if (!m || !pid) continue;
        const from = e164(m.from);
        messages.push({
          providerMessageId: pid,
          fromBusiness: from !== customer,
          occurredAt: when(m.timestamp),
          type: (s(m.type) ?? 'other').slice(0, 32),
          text: textOf(m),
          status: s(obj(m.history_context)?.status)?.toLowerCase() ?? null,
        });
      }
      if (messages.length) threads.push({ customer, messages });
    }
    return [
      { kind: 'history', threads, progress: Number.isFinite(progressRaw) ? progressRaw : null },
    ];
  }
  if (sl.type === 'state_sync') {
    const it = obj(sl.item);
    if (!it || s(it.type) !== 'contact') return [];
    const c = obj(it.contact);
    const phone = e164(c?.phone_number);
    const action = s(it.action) === 'remove' ? 'remove' : s(it.action) === 'add' ? 'add' : null;
    if (!phone || !action) return [];
    return [
      {
        kind: 'contact',
        action,
        phone,
        fullName: cleanName(c?.full_name),
        firstName: cleanName(c?.first_name),
      },
    ];
  }
  return [];
}
