import { orderSummary, parseWhatsAppOrder } from './catalog';
import type { AdReferral, NormalizedEvent, ProviderErrorKind } from './ports/common';
import { amountToPaise, isPayReferenceId, parseTransaction } from './wa-payments';

/**
 * Pure helpers for the WhatsApp Business Cloud API (Meta Graph API): webhook routing and parsing,
 * and the error-code table. No network and no crypto here; the adapter (packages/adapters) makes
 * the calls and ingress verifies X-Hub-Signature-256 before any of this runs.
 *
 * Webhook shape (field "messages"):
 *   { object: 'whatsapp_business_account', entry: [{ id: <WABA id>, changes: [{ field: 'messages',
 *     value: { metadata: { phone_number_id }, contacts?, messages?, statuses?, errors? } }] }] }
 * Template and account updates arrive under other fields keyed only by the WABA id (entry.id).
 */

export const META_GRAPH_VERSION_DEFAULT = 'v23.0';

export interface MetaRouteSlice {
  /** phone_number_id for message traffic, WABA id for template and account updates. */
  externalAccountId: string;
  dedupeKey: string;
  topic: string;
  slice: unknown;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Splits one webhook POST into one slice per message, status or update (each deduped on its own). */
export function routeMetaWebhook(payload: unknown): MetaRouteSlice[] {
  const out: MetaRouteSlice[] = [];
  const root = obj(payload);
  if (!root || root.object !== 'whatsapp_business_account') return out;
  for (const e of arr(root.entry)) {
    const entry = obj(e);
    const wabaId = str(entry?.id);
    for (const c of arr(entry?.changes)) {
      const change = obj(c);
      const field = str(change?.field);
      const value = obj(change?.value);
      if (!field || !value) continue;
      if (field === 'messages') {
        const phoneNumberId = str(obj(value.metadata)?.phone_number_id);
        if (!phoneNumberId) continue;
        const contacts = arr(value.contacts);
        for (const m of arr(value.messages)) {
          const id = str(obj(m)?.id);
          if (id)
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `msg:${id}`,
              topic: 'messages',
              slice: { type: 'message', message: m, contacts },
            });
        }
        for (const s of arr(value.statuses)) {
          const st = obj(s);
          const id = str(st?.id);
          const status = str(st?.status);
          if (id && status)
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `status:${id}:${status}`,
              topic: 'statuses',
              slice: { type: 'status', status: s },
            });
        }
      } else if (field === 'smb_message_echoes') {
        // Coexistence: a message the brand typed in the WhatsApp Business app.
        const phoneNumberId = str(obj(value.metadata)?.phone_number_id);
        if (!phoneNumberId) continue;
        for (const m of arr(value.message_echoes)) {
          const id = str(obj(m)?.id);
          if (id)
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `echo:${id}`,
              topic: 'smb_message_echoes',
              slice: { type: 'echo', message: m },
            });
        }
      } else if (field === 'history') {
        // Coexistence: past 1:1 chats from the app, in chunks.
        const phoneNumberId = str(obj(value.metadata)?.phone_number_id);
        if (!phoneNumberId) continue;
        arr(value.history).forEach((h, i) => {
          const meta = obj(obj(h)?.metadata);
          const key = `${String(meta?.phase ?? '')}:${String(meta?.chunk_order ?? i)}:${arr(obj(h)?.errors).length ? 'err' : ''}`;
          out.push({
            externalAccountId: phoneNumberId,
            dedupeKey: `history:${phoneNumberId}:${key}`.slice(0, 200),
            topic: 'history',
            slice: { type: 'history', chunk: h },
          });
        });
      } else if (field === 'smb_app_state_sync') {
        // Coexistence: the app's contacts (added or removed).
        const phoneNumberId = str(obj(value.metadata)?.phone_number_id);
        if (!phoneNumberId) continue;
        for (const it of arr(value.state_sync)) {
          const item = obj(it);
          const phone = str(obj(item?.contact)?.phone_number) ?? '';
          const stamp = String(obj(item?.metadata)?.timestamp ?? '');
          out.push({
            externalAccountId: phoneNumberId,
            dedupeKey:
              `contact:${phoneNumberId}:${phone}:${str(item?.action) ?? ''}:${stamp}`.slice(0, 200),
            topic: 'smb_app_state_sync',
            slice: { type: 'state_sync', item: it },
          });
        }
      } else if (wabaId && field === 'flows') {
        // Flow status changes and endpoint health alerts, keyed by the WABA.
        const flowId = value.flow_id;
        const ref = typeof flowId === 'number' || typeof flowId === 'string' ? String(flowId) : '';
        const stamp = String(entry?.time ?? '');
        out.push({
          externalAccountId: wabaId,
          dedupeKey:
            `flows:${ref}:${str(value.event) ?? ''}:${str(value.new_status) ?? str(value.alert_state) ?? ''}:${stamp}`.slice(
              0,
              200,
            ),
          topic: 'flows',
          slice: { type: 'flows', value },
        });
      } else if (
        wabaId &&
        (field === 'message_template_status_update' ||
          field === 'template_category_update' ||
          field === 'phone_number_quality_update' ||
          field === 'account_update')
      ) {
        const tid = value.message_template_id;
        const ref =
          typeof tid === 'number' || typeof tid === 'string'
            ? String(tid)
            : (str(value.display_phone_number) ?? '');
        const ev = str(value.event) ?? str(value.current_limit) ?? '';
        const stamp =
          typeof value.timestamp === 'number' || typeof value.timestamp === 'string'
            ? String(value.timestamp)
            : '';
        // The Marketing Messages terms webhook names its WABA (the entry may be the business).
        const termsWaba = str(obj(value.waba_info)?.waba_id);
        out.push({
          externalAccountId: field === 'account_update' && termsWaba ? termsWaba : wabaId,
          dedupeKey: `${field}:${ref}:${ev || str(value.new_category) || ''}:${stamp}`.slice(
            0,
            200,
          ),
          topic: field,
          slice: { type: field, value },
        });
      }
    }
  }
  return out;
}

/** "919876543210" → "+919876543210". */
export function metaPhoneToE164(waId: string | undefined): string | null {
  if (!waId) return null;
  const digits = waId.replace(/\D/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

/** A BSUID as we store it: printable, no spaces, 4–128 characters. */
export function cleanBsuid(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t && /^[A-Za-z0-9._:-]{4,128}$/.test(t) ? t : undefined;
}

const tsToDate = (v: unknown): Date => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};

/** Turns one routed slice into normalised events (see ports/common.ts). Unknown shapes give []. */
export function parseMetaSlice(slice: unknown): NormalizedEvent[] {
  const s = obj(slice);
  if (!s) return [];
  if (s.type === 'status' && obj(s.status)?.type === 'payment') {
    const st = obj(s.status);
    const p = obj(st?.payment);
    const ref = str(p?.reference_id);
    const status = str(st?.status);
    if (!ref || !isPayReferenceId(ref) || (status !== 'pending' && status !== 'captured'))
      return [];
    const tx = parseTransaction(p?.transaction);
    return [
      {
        kind: 'payment_status',
        referenceId: ref,
        status,
        amountPaise: amountToPaise(p?.amount),
        currency: str(p?.currency) ?? null,
        ...(tx ? { transaction: tx } : {}),
        occurredAt: tsToDate(st?.timestamp),
      },
    ];
  }
  if (s.type === 'status') {
    const st = obj(s.status);
    const id = str(st?.id);
    const status = str(st?.status);
    if (!id || !status || !['sent', 'delivered', 'read', 'failed'].includes(status)) return [];
    const err = obj(arr(st?.errors)[0]);
    const pricing = obj(st?.pricing);
    return [
      {
        kind: 'message_status',
        providerMessageId: id,
        status: status as 'sent' | 'delivered' | 'read' | 'failed',
        occurredAt: tsToDate(st?.timestamp),
        ...(err?.code !== undefined ? { errorCode: String(err.code) } : {}),
        ...(pricing
          ? {
              pricing: {
                category: str(pricing.category) ?? 'unknown',
                billable: pricing.billable !== false,
                ...(str(pricing.type) ? { type: str(pricing.type) } : {}),
              },
            }
          : {}),
      },
    ];
  }
  if (s.type === 'message') {
    const m = obj(s.message);
    const id = str(m?.id);
    const from = metaPhoneToE164(str(m?.from));
    // A customer with a WhatsApp username may arrive with only a business-scoped user id.
    // [EXT-VERIFY field names against Meta's BSUID reference before go-live]
    const contact = obj(arr(s.contacts)[0]);
    const bsuid = cleanBsuid(str(m?.from_user_id) ?? str(m?.user_id) ?? str(contact?.user_id));
    if (!m || !id || (!from && !bsuid)) return [];
    const kind = str(m.type) ?? 'other';
    const context = str(obj(m.context)?.id);
    // The profile name is whatever the customer typed: drop control characters, keep it short.
    const profileName = Array.from(str(obj(contact?.profile)?.name) ?? '')
      .filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)
      .join('')
      .trim()
      .slice(0, 60);
    const base = {
      kind: 'inbound_message' as const,
      providerMessageId: id,
      from,
      ...(bsuid ? { bsuid } : {}),
      ...(profileName ? { profileName } : {}),
      occurredAt: tsToDate(m.timestamp),
      ...(context ? { contextProviderMessageId: context } : {}),
      ...(parseAdReferral(m.referral) ? { referral: parseAdReferral(m.referral)! } : {}),
    };
    if (kind === 'text') return [{ ...base, type: 'text', text: str(obj(m.text)?.body) ?? '' }];
    if (kind === 'button') {
      const b = obj(m.button);
      return [
        {
          ...base,
          type: 'button',
          text: str(b?.text) ?? '',
          ...(str(b?.payload) ? { buttonPayload: str(b?.payload) } : {}),
        },
      ];
    }
    if (kind === 'interactive' && obj(m.interactive)?.type === 'nfm_reply') {
      // A filled-in Flow: the answers and our flow token are in response_json (a JSON string).
      const nfm = obj(obj(m.interactive)?.nfm_reply);
      const responseJson = str(nfm?.response_json);
      if (responseJson && responseJson.length <= 20_000)
        return [{ ...base, type: 'flow', text: str(nfm?.body) ?? '', flowReply: { responseJson } }];
      return [{ ...base, type: 'other' }];
    }
    if (kind === 'interactive') {
      const i = obj(m.interactive);
      const reply = obj(i?.button_reply) ?? obj(i?.list_reply);
      return [
        {
          ...base,
          type: 'interactive',
          text: str(reply?.title) ?? '',
          ...(str(reply?.id) ? { buttonPayload: str(reply?.id) } : {}),
        },
      ];
    }
    if (kind === 'order') {
      const order = parseWhatsAppOrder(m.order);
      if (order) return [{ ...base, type: 'order', text: orderSummary(order), order }];
    }
    if (
      kind === 'image' ||
      kind === 'video' ||
      kind === 'audio' ||
      kind === 'document' ||
      kind === 'sticker'
    ) {
      const f = obj(m[kind]);
      const caption = str(f?.caption);
      const mediaId = str(f?.id);
      const mime = str(f?.mime_type);
      const filename = str(f?.filename);
      const rawSha = str(f?.sha256);
      const sha256 = rawSha ? toHex(rawSha) : undefined;
      return [
        {
          ...base,
          type: 'media',
          ...(caption ? { text: caption } : {}),
          ...(mediaId && mediaId.length <= 200
            ? {
                media: {
                  kind,
                  id: mediaId,
                  ...(mime ? { mime } : {}),
                  ...(filename ? { filename } : {}),
                  // Meta sends it base64-encoded [EXT-VERIFY]; we keep hex.
                  ...(sha256 ? { sha256 } : {}),
                  ...(f?.voice === true ? { voice: true } : {}),
                },
              }
            : {}),
        },
      ];
    }
    return [{ ...base, type: 'other' }];
  }
  if (s.type === 'flows') {
    const v = obj(s.value);
    const id = v?.flow_id;
    const event = str(v?.event);
    if ((typeof id !== 'string' && typeof id !== 'number') || !event) return [];
    const status = str(v?.new_status);
    const message = str(v?.message);
    return [
      {
        kind: 'flow_status',
        externalFlowId: String(id),
        event,
        ...(status ? { status: status.toLowerCase() } : {}),
        ...(message ? { message: message.slice(0, 500) } : {}),
      },
    ];
  }
  if (s.type === 'message_template_status_update') {
    const v = obj(s.value);
    const id = v?.message_template_id;
    const event = str(v?.event);
    if ((typeof id !== 'string' && typeof id !== 'number') || !event) return [];
    const reason = str(v?.reason);
    return [
      {
        kind: 'template_status',
        externalTemplateId: String(id),
        status: event,
        ...(reason && reason !== 'NONE' ? { reason } : {}),
      },
    ];
  }
  if (s.type === 'phone_number_quality_update') {
    const v = obj(s.value);
    const out: NormalizedEvent[] = [];
    const limit = str(v?.current_limit);
    if (limit) out.push({ kind: 'account_update', field: 'messaging_limit', value: limit });
    const event = str(v?.event);
    if (event === 'FLAGGED' || event === 'UNFLAGGED')
      out.push({
        kind: 'account_update',
        field: 'quality_rating',
        value: event === 'FLAGGED' ? 'RED' : 'GREEN',
      });
    return out;
  }
  if (s.type === 'account_update') {
    const event = str(obj(s.value)?.event);
    if (event === 'MM_LITE_TERMS_SIGNED')
      return [{ kind: 'account_update', field: 'marketing_messages', value: 'onboarded' }];
    return event ? [{ kind: 'account_update', field: 'status', value: event }] : [];
  }
  if (s.type === 'template_category_update') {
    const v = obj(s.value);
    const id = v?.message_template_id;
    const cat = str(v?.new_category)?.toLowerCase();
    if ((typeof id !== 'string' && typeof id !== 'number') || !cat) return [];
    if (!['marketing', 'utility', 'authentication'].includes(cat)) return [];
    return [{ kind: 'template_category', externalTemplateId: String(id), category: cat }];
  }
  return [];
}

/** Template status from Meta → our template status. */
export function metaTemplateStatus(
  status: string,
): 'approved' | 'rejected' | 'submitted' | 'paused' | 'disabled' {
  switch (status.toUpperCase()) {
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'PAUSED':
      return 'paused';
    case 'DISABLED':
    case 'DELETED':
    case 'PENDING_DELETION':
      return 'disabled';
    default:
      return 'submitted';
  }
}

/**
 * Meta error code → our error kind and whether to retry. Codes from the Cloud API error reference
 * [EXT-VERIFY: Meta adds codes over time; anything unknown is "unknown", retryable on 5xx only].
 */
export function metaErrorKind(
  code: number | undefined,
  httpStatus: number,
): { kind: ProviderErrorKind; retryable: boolean } {
  switch (code) {
    case 190:
    case 10:
    case 200:
      return { kind: 'auth_expired', retryable: false };
    case 4:
    case 80007:
    case 130429:
    case 131056:
      return { kind: 'rate_limited', retryable: true };
    case 131048:
    case 368:
      return { kind: 'quality_paused', retryable: false };
    case 131026:
    case 131021:
    case 131030:
      return { kind: 'invalid_recipient', retryable: false };
    case 131047:
      return { kind: 'outside_service_window', retryable: false };
    case 131050:
      return { kind: 'not_opted_in', retryable: false };
    case 132000:
    case 132001:
    case 132005:
    case 132007:
    case 132012:
    case 132015:
    case 132016:
      return { kind: 'template_not_approved', retryable: false };
    case 131000:
    case 131016:
    case 1:
    case 2:
      return { kind: 'provider_unavailable', retryable: true };
    // 139000–139004 are Flows: blocked by integrity, publish failed, invalid status, not found.
    case 100:
    case 131008:
    case 131009:
    case 139000:
    case 139001:
    case 139002:
    case 139003:
    case 139004:
      return { kind: 'bad_request', retryable: false };
  }
  if (httpStatus === 429) return { kind: 'rate_limited', retryable: true };
  if (httpStatus >= 500) return { kind: 'provider_unavailable', retryable: true };
  if (httpStatus === 401) return { kind: 'auth_expired', retryable: false };
  return { kind: 'unknown', retryable: false };
}

/** Meta's base64 sha256 as hex; anything else (or already hex) passes through checked. */
function toHex(v: string): string | undefined {
  if (/^[0-9a-f]{64}$/.test(v)) return v;
  try {
    const bin = atob(v);
    if (bin.length !== 32) return undefined;
    return Array.from(bin, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

// -- Marketing Messages API (BUILD-PLAN B1) -------------------------------------------------

export type MarketingMessagesStatus =
  'unknown' | 'not_eligible' | 'eligible' | 'requested' | 'onboarded';

/** New WhatsApp accounts (created from this date) cannot send marketing on the plain Cloud API. */
export const MM_API_NEW_ACCOUNT_DEADLINE = '2027-04-13';
/** From this date marketing sent on the plain Cloud API fails for every account. */
export const MM_API_SUNSET = '2027-10-13';

/**
 * Meta's marketing_messages_onboarding_status → ours. On a WABA it is a string (ELIGIBLE,
 * ONBOARDED…); on a business it is an object with `status` (NOT_STARTED, REQUEST_SENT,
 * TERM_OF_SERVICE_SIGNED). Anything unknown stays 'unknown'.
 */
export function marketingMessagesStatus(raw: unknown): MarketingMessagesStatus {
  const v = typeof raw === 'string' ? raw : obj(raw)?.status;
  switch (typeof v === 'string' ? v.toUpperCase() : '') {
    case 'ONBOARDED':
    case 'TERM_OF_SERVICE_SIGNED':
    case 'TERMS_SIGNED':
      return 'onboarded';
    case 'ELIGIBLE':
    case 'NOT_STARTED':
      return 'eligible';
    case 'REQUEST_SENT':
    case 'PENDING':
    case 'IN_PROGRESS':
      return 'requested';
    case 'INELIGIBLE':
    case 'NOT_ELIGIBLE':
      return 'not_eligible';
    default:
      return 'unknown';
  }
}

/** Meta error codes on /marketing_messages that mean "send this one on the Cloud API instead". */
export const MM_API_FALLBACK_CODES: readonly string[] = [
  '131055', // only marketing templates (our category was out of date)
  '134100', // only marketing messages supported
  '134101', // template still syncing with ads (about 10 minutes)
  '134102', // template unavailable: ad sync failed or the account is not eligible
];

/** Where a message actually went, from the status webhook's pricing category. */
export function routeFromPricing(category: string | undefined): 'mm_api' | 'cloud_api' | null {
  if (category === 'marketing_lite') return 'mm_api';
  if (category === 'marketing') return 'cloud_api';
  return null;
}

/** "Stop delivering after" choices for marketing templates (Meta allows 12 hours to 30 days). */
export const MARKETING_TTL_OPTIONS: ReadonlyArray<{ seconds: number | null; label: string }> = [
  { seconds: null, label: '30 days (Meta’s default)' },
  { seconds: 43_200, label: '12 hours' },
  { seconds: 86_400, label: '1 day' },
  { seconds: 172_800, label: '2 days' },
  { seconds: 259_200, label: '3 days' },
  { seconds: 604_800, label: '7 days' },
];
export const MARKETING_TTL_MIN = 43_200;
export const MARKETING_TTL_MAX = 2_592_000;

const clip = (v: string | undefined, n: number) => (v ? v.slice(0, n) : undefined);
const httpsUrl = (v: string | undefined, n: number) =>
  v && /^https:\/\//i.test(v) && v.length <= n ? v : undefined;

/**
 * The `referral` on a message from a Click-to-WhatsApp ad: ad id, what the ad said, and the click
 * id (`ctwa_clid`) Meta wants back with conversion events. Only ad referrals are kept.
 */
export function parseAdReferral(raw: unknown): AdReferral | null {
  const r = obj(raw);
  if (!r) return null;
  const adId = str(r.source_id);
  const sourceType = (str(r.source_type) ?? 'ad').toLowerCase();
  if (!adId || !/^[A-Za-z0-9_-]{1,64}$/.test(adId) || sourceType !== 'ad') return null;
  const mediaType = str(r.media_type);
  const media = mediaType === 'video' ? str(r.video_url) : str(r.image_url);
  const clid = str(r.ctwa_clid);
  const out: AdReferral = { adId, sourceType };
  const url = httpsUrl(str(r.source_url), 500);
  if (url) out.sourceUrl = url;
  const headline = clip(str(r.headline)?.trim(), 300);
  if (headline) out.headline = headline;
  const body = clip(str(r.body)?.trim(), 1000);
  if (body) out.body = body;
  if (mediaType === 'image' || mediaType === 'video') out.mediaType = mediaType;
  const mediaUrl = httpsUrl(media, 1000);
  if (mediaUrl) out.mediaUrl = mediaUrl;
  if (clid && clid.length <= 512 && /^[\x21-\x7e]+$/.test(clid)) out.ctwaClid = clid;
  return out;
}

/** Purchases and opt-ins count for an ad for this long after the click (Meta's window). */
export const AD_ATTRIBUTION_DAYS = 7;

export interface AdConversionInput {
  eventName: 'Purchase' | 'LeadSubmitted';
  eventTime: Date;
  wabaId: string;
  ctwaClid: string;
  value?: number | null;
  currency?: string | null;
}

/** One event for Meta's Conversions API for business messaging (`POST /<dataset>/events`). */
export function adConversionEvent(e: AdConversionInput): Record<string, unknown> {
  return {
    event_name: e.eventName,
    event_time: Math.floor(e.eventTime.getTime() / 1000),
    action_source: 'business_messaging',
    messaging_channel: 'whatsapp',
    user_data: { whatsapp_business_account_id: e.wabaId, ctwa_clid: e.ctwaClid },
    ...(e.value !== null && e.value !== undefined && e.currency
      ? {
          custom_data: {
            currency: e.currency.toUpperCase(),
            value: Math.round(e.value * 100) / 100,
          },
        }
      : {}),
  };
}
