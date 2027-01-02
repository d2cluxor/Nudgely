import { orderSummary, parseWhatsAppOrder } from './catalog';
import type { AdReferral, NormalizedEvent, ProviderErrorKind } from './ports/common';
import { amountToPaise, isPayReferenceId, parseTransaction } from './wa-payments';
import { parsePricingCost } from './max-price';
import { mmLinkDedupeKey } from './link-events';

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

/**
 * The one Graph API version every Meta call uses (WhatsApp, Instagram, Embedded Signup).
 * v27.0 is the newest version in Meta's changelog (released 4 Nov 2026); v23.0, our old default,
 * stops working on 8 Oct 2027. Override with META_GRAPH_VERSION (see metaGraphVersion).
 * Source: https://developers.facebook.com/docs/graph-api/changelog
 */
export const META_GRAPH_VERSION_DEFAULT = 'v27.0';

/** META_GRAPH_VERSION if it looks like a Graph version ("v27.0"), else the default. */
export function metaGraphVersion(override?: string | null): string {
  const v = override?.trim();
  return v && /^v\d{1,3}\.\d$/.test(v) ? v : META_GRAPH_VERSION_DEFAULT;
}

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
          // WhatsApp Groups (H3): a message with group_id belongs to the group, never to a 1:1 chat.
          if (id && str(obj(m)?.group_id)) {
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `gmsg:${id}`.slice(0, 200),
              topic: 'group_messages',
              slice: { type: 'group_message', message: m, contacts, phoneNumberId },
            });
            continue;
          }
          if (id)
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `msg:${id}`,
              topic: 'messages',
              slice: { type: 'message', message: m, contacts, phoneNumberId },
            });
        }
        // Marketing Messages API link clicks and landing page views (A6).
        for (const ua of arr(value.user_actions)) {
          const a = parseMetaUserActions({ user_actions: [ua] })[0];
          if (!a || a.action === 'other') continue;
          out.push({
            externalAccountId: phoneNumberId,
            dedupeKey: `ua:${mmLinkDedupeKey(a)}`.slice(0, 200),
            topic: 'user_actions',
            slice: { type: 'user_action', action: ua },
          });
        }
        // WhatsApp Groups (H3): statuses of group messages (recipient_type group), one slice per
        // message and status; delivered and read arrive aggregated with one object per member.
        const groupStatuses = new Map<string, unknown[]>();
        for (const s of arr(value.statuses)) {
          const st = obj(s);
          const id = str(st?.id);
          const status = str(st?.status);
          if (!id || !status || st?.recipient_type !== 'group') continue;
          const key = `${id}:${status}`;
          groupStatuses.set(key, [...(groupStatuses.get(key) ?? []), s]);
        }
        for (const [key, list] of groupStatuses)
          out.push({
            externalAccountId: phoneNumberId,
            dedupeKey: `gstatus:${key}`.slice(0, 200),
            topic: 'group_statuses',
            slice: { type: 'group_status', statuses: list },
          });
        for (const s of arr(value.statuses)) {
          const st = obj(s);
          const id = str(st?.id);
          const status = str(st?.status);
          if (st?.recipient_type === 'group') continue;
          if (id && status && st?.type === 'call') {
            // A call status that came on the messages field: treat it like the calls field.
            out.push(callStatusSlice(phoneNumberId, id, status, s));
            continue;
          }
          if (id && status)
            out.push({
              externalAccountId: phoneNumberId,
              dedupeKey: `status:${id}:${status}`,
              topic: 'statuses',
              slice: { type: 'status', status: s },
            });
        }
      } else if (field === 'calls') {
        // WhatsApp calling: connect / terminate events, and statuses of calls we placed.
        const metadata = obj(value.metadata);
        const phoneNumberId = str(metadata?.phone_number_id);
        if (!phoneNumberId) continue;
        const contacts = arr(value.contacts);
        const errors = arr(value.errors);
        for (const c of arr(value.calls)) {
          const call = obj(c);
          const id = str(call?.id);
          const event = str(call?.event)?.toLowerCase();
          if (!id || !event) continue;
          const sdpType = event === 'connect' ? str(obj(call?.session)?.sdp_type) : undefined;
          out.push({
            externalAccountId: phoneNumberId,
            dedupeKey: `call:${id}:${event}${sdpType ? `:${sdpType.toLowerCase()}` : ''}`.slice(
              0,
              200,
            ),
            topic: 'calls',
            slice: { type: 'call', call: c, contacts, metadata, errors },
          });
        }
        for (const st of arr(value.statuses)) {
          const o = obj(st);
          const id = str(o?.id);
          const status = str(o?.status);
          if (id && status && (o?.type === undefined || o.type === 'call'))
            out.push(callStatusSlice(phoneNumberId, id, status, st));
        }
      } else if (
        field === 'group_lifecycle_update' ||
        field === 'group_participants_update' ||
        field === 'group_settings_update' ||
        field === 'group_status_update'
      ) {
        // WhatsApp Groups (H3). Routed by phone number id when Meta sends metadata, else by the
        // WABA id (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/groups/webhooks shows the usual metadata block).
        const phoneNumberId = str(obj(value.metadata)?.phone_number_id);
        const account = phoneNumberId ?? wabaId;
        if (!account) continue;
        const list = arr(value.groups).filter((g) => obj(g));
        const items = list.length ? list : str(value.group_id) || str(value.type) ? [value] : [];
        items.forEach((g, i) => {
          const it = obj(g)!;
          const who = obj(arr(it.added_participants ?? it.removed_participants)[0]);
          const ref =
            str(it.request_id) ??
            str(it.join_request_id) ??
            str(who?.user_id) ??
            str(who?.wa_id) ??
            String(i);
          out.push({
            externalAccountId: account,
            dedupeKey:
              `${field}:${str(it.group_id) ?? ''}:${str(it.type) ?? ''}:${ref}:${String(it.timestamp ?? entry?.time ?? '')}`.slice(
                0,
                200,
              ),
            topic: field,
            slice: { type: 'group_update', field, item: g, phoneNumberId: phoneNumberId ?? null },
          });
        });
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
      } else if (wabaId && field === 'business_capability_update') {
        // The business portfolio's messaging limit changed (shared by every number in it).
        const limit = portfolioMessagingLimit(value.max_daily_conversations_per_business);
        if (!limit) continue;
        out.push({
          externalAccountId: wabaId,
          dedupeKey: `capability:${wabaId}:${limit}:${String(entry?.time ?? '')}`.slice(0, 200),
          topic: field,
          slice: { type: field, value },
        });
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

function callStatusSlice(
  phoneNumberId: string,
  id: string,
  status: string,
  raw: unknown,
): MetaRouteSlice {
  return {
    externalAccountId: phoneNumberId,
    dedupeKey: `callstatus:${id}:${status.toLowerCase()}`.slice(0, 200),
    topic: 'calls',
    slice: { type: 'call_status', status: raw, phoneNumberId },
  };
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
  if (s.type === 'user_action') {
    const a = parseMetaUserActions({ user_actions: [s.action] })[0];
    if (!a || a.action === 'other') return [];
    return [
      {
        kind: 'link_action',
        action: a.action,
        occurredAt: a.occurredAt,
        dedupeKey: mmLinkDedupeKey(a),
        ...(a.trackingToken ? { trackingToken: a.trackingToken } : {}),
        ...(a.clickId ? { clickId: a.clickId } : {}),
        ...(a.clickComponent ? { clickComponent: a.clickComponent } : {}),
        ...(a.productId ? { productId: a.productId } : {}),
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
                ...(parsePricingCost(pricing.cost)
                  ? { cost: parsePricingCost(pricing.cost)! }
                  : {}),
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
    // messages[].from_user_id and contacts[].user_id (checked 2 Jan 2027:
    // developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids).
    const contact = obj(arr(s.contacts)[0]);
    const bsuid = cleanBsuid(str(m?.from_user_id) ?? str(m?.user_id) ?? str(contact?.user_id));
    if (!m || !id || (!from && !bsuid)) return [];
    const kind = str(m.type) ?? 'other';
    const context = str(obj(m.context)?.id);
    const profileName = cleanProfileName(contact);
    const interactive = obj(m.interactive);
    if (kind === 'interactive' && interactive?.type === 'call_permission_reply') {
      const reply = parseCallPermissionReply(m, interactive, s.phoneNumberId, from ?? bsuid!);
      return reply ? [{ ...reply, contactName: profileName || null }] : [];
    }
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
                  // Meta sends it base64-encoded (checked 2 Jan 2027: image webhook ref); we keep hex.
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
  if (s.type === 'call') return parseCallEvent(s);
  if (s.type === 'call_status') {
    const st = obj(s.status);
    const callId = str(st?.id);
    const status = str(st?.status)?.toLowerCase();
    if (!callId || (status !== 'ringing' && status !== 'accepted' && status !== 'rejected'))
      return [];
    const rawRecipient = str(st?.recipient_id);
    return [
      {
        kind: 'call_status',
        phoneNumberId: str(s.phoneNumberId) ?? '',
        callId,
        status,
        recipient: metaPhoneToE164(rawRecipient) ?? cleanBsuid(str(st?.recipient_user_id)) ?? null,
        bizOpaque: clip(str(st?.biz_opaque_callback_data), 512) ?? null,
        at: tsToDate(st?.timestamp),
      },
    ];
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
  if (s.type === 'business_capability_update') {
    const limit = portfolioMessagingLimit(obj(s.value)?.max_daily_conversations_per_business);
    return limit ? [{ kind: 'account_update', field: 'messaging_limit', value: limit }] : [];
  }
  if (s.type === 'phone_number_quality_update') {
    const v = obj(s.value);
    const out: NormalizedEvent[] = [];
    // Portfolio limit first (Meta moved limits to the business portfolio); the old per-number
    // current_limit only when the new field is absent.
    const limit =
      portfolioMessagingLimit(v?.max_daily_conversations_per_business) ??
      portfolioMessagingLimit(v?.current_limit);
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

/** The profile name is whatever the customer typed: drop control characters, keep it short. */
function cleanProfileName(contact: Obj | null): string {
  return Array.from(str(obj(contact?.profile)?.name) ?? '')
    .filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)
    .join('')
    .trim()
    .slice(0, 60);
}

/** A unix-seconds field (string or number) → Date; null when missing or not a time. */
const tsOrNull = (v: unknown): Date | null => {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
};

const MAX_CALL_SDP = 16_000;

/** One entry of value.calls[] → call_event (connect or terminate); other events give []. */
function parseCallEvent(s: Obj): NormalizedEvent[] {
  const c = obj(s.call);
  const callId = str(c?.id);
  const event = str(c?.event)?.toLowerCase();
  if (!c || !callId || callId.length > 200 || (event !== 'connect' && event !== 'terminate'))
    return [];
  const session = obj(c.session);
  const rawSdpType = str(session?.sdp_type)?.toLowerCase();
  const sdpType = rawSdpType === 'offer' || rawSdpType === 'answer' ? rawSdpType : null;
  const rawDir = str(c.direction)?.toUpperCase();
  const direction: 'inbound' | 'outbound' =
    rawDir === 'BUSINESS_INITIATED'
      ? 'outbound'
      : rawDir === 'USER_INITIATED'
        ? 'inbound'
        : sdpType === 'answer'
          ? 'outbound'
          : 'inbound';
  // Meta's sdp is in session; connection.webrtc.sdp is the legacy copy (used only as a fallback).
  const rawSdp =
    str(session?.sdp) ??
    (event === 'connect' ? str(obj(obj(c.connection)?.webrtc)?.sdp) : undefined);
  const sdp = rawSdp && rawSdp.length <= MAX_CALL_SDP ? rawSdp : null;
  // Status casing varies in Meta's docs (COMPLETED, Completed, or even a one-item list).
  const statusRaw = Array.isArray(c.status) ? c.status[0] : c.status;
  const st = typeof statusRaw === 'string' ? statusRaw.trim().toLowerCase() : '';
  const status = event === 'terminate' && (st === 'completed' || st === 'failed') ? st : null;
  const duration =
    typeof c.duration === 'number' || typeof c.duration === 'string' ? Number(c.duration) : NaN;
  const err = obj(arr(c.errors)[0]) ?? obj(arr(s.errors)[0]);
  const errCode = err ? Number(err.code) : NaN;
  const errMessage =
    str(obj(err?.error_data)?.details) ?? str(err?.message) ?? str(err?.title) ?? null;
  const party = (phone: unknown, userId: unknown) =>
    metaPhoneToE164(str(phone)) ?? cleanBsuid(str(userId)) ?? '';
  const contact = obj(arr(s.contacts)[0]);
  const name = cleanProfileName(contact);
  const metadata = obj(s.metadata);
  return [
    {
      kind: 'call_event',
      phoneNumberId: str(metadata?.phone_number_id) ?? '',
      callId,
      event,
      direction,
      from: party(
        c.from,
        c.from_user_id ?? (direction === 'inbound' ? contact?.user_id : undefined),
      ),
      to: party(c.to, c.to_user_id ?? (direction === 'outbound' ? contact?.user_id : undefined)),
      contactName: name || null,
      sdpType: sdp ? sdpType : null,
      sdp: sdpType ? sdp : null,
      status,
      startedAt: tsOrNull(c.start_time),
      endedAt: tsOrNull(c.end_time),
      durationSeconds: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null,
      errorCode: Number.isInteger(errCode) ? errCode : null,
      errorMessage: errMessage ? errMessage.slice(0, 500) : null,
      ctaPayload: clip(str(c.cta_payload) ?? str(c.deeplink_payload), 512) ?? null,
      bizOpaque: clip(str(c.biz_opaque_callback_data), 512) ?? null,
      at: tsToDate(c.timestamp),
    },
  ];
}

/** interactive.call_permission_reply on the messages field. contactName is filled by the caller. */
function parseCallPermissionReply(
  m: Obj,
  interactive: Obj,
  phoneNumberId: unknown,
  from: string,
): Extract<NormalizedEvent, { kind: 'call_permission_reply' }> | null {
  const r = obj(interactive.call_permission_reply);
  const response = str(r?.response)?.toLowerCase();
  if (response !== 'accept' && response !== 'reject') return null;
  const permanent =
    response === 'accept' && (r?.is_permanent === true || r?.is_permanent === 'true');
  return {
    kind: 'call_permission_reply',
    phoneNumberId: str(phoneNumberId) ?? '',
    from,
    messageId: str(m.id) ?? '',
    contactName: null,
    response,
    permanent,
    expiresAt:
      response === 'accept' && !permanent
        ? tsOrNull(r?.expiration_timestamp ?? r?.expiration_time ?? r?.expiration)
        : null,
    source: str(r?.response_source)?.toLowerCase() === 'automatic' ? 'automatic' : 'user_action',
    at: tsToDate(m.timestamp),
  };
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
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes and /calling/reference). Meta adds codes over
 * time; anything unknown is "unknown", retryable on 5xx only. 138039 and 139000–139004 are not in
 * the public docs as of 2 Jan 2027; they map to a non-retried bad_request.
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
    // Marketing Messages, never retried (the delivery map in delivery.ts explains each):
    // 131049 healthy-ecosystem limit for this person; 131066 its successor for template quality
    // or max price (from Mar 2027); 131063 the brand turned off marketing on the Cloud API;
    // 131065 max price is not available in the customer's country.
    case 131049:
    case 131066:
    case 131063:
    case 131065:
      return { kind: 'bad_request', retryable: false };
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
    // 134101: Marketing Messages API template still syncing with ads (about 10 minutes).
    case 131000:
    case 131016:
    case 1:
    case 2:
    case 134101:
      return { kind: 'provider_unavailable', retryable: true };
    // Marketing Messages API: template not available (ad sync failed, account not eligible).
    case 134102:
      return { kind: 'bad_request', retryable: false };
    // Calling (1380xx). Meta sends some with HTTP 401, which must not look like an expired token.
    case 138006:
      return { kind: 'not_opted_in', retryable: false };
    case 138001:
      return { kind: 'invalid_recipient', retryable: false };
    case 138002:
    case 138005:
    case 138009:
    case 138012:
    case 138037:
      return { kind: 'rate_limited', retryable: false };
    case 138014:
      return { kind: 'quality_paused', retryable: false };
    case 138004:
    case 138007:
      return { kind: 'provider_unavailable', retryable: false };
    case 138000:
    case 138003:
    case 138013:
    case 138015:
    case 138017:
    case 138018:
    case 138039:
      return { kind: 'bad_request', retryable: false };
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

/**
 * Meta error codes on /marketing_messages that mean "this template is not marketing after all":
 * it may go on the Cloud API /messages endpoint, which is allowed for non-marketing templates.
 */
export const MM_API_NOT_MARKETING_CODES: readonly string[] = [
  '131055', // only marketing templates (our category was out of date)
  '134100', // only marketing messages supported
];

/**
 * Meta error codes on /marketing_messages where the template is marketing but the MM API cannot
 * take it right now. Only a number with the explicit Cloud API fallback setting (marketing_route
 * 'cloud_api', allowed until the sunset) sends these on the Cloud API.
 */
export const MM_API_SYNC_CODES: readonly string[] = [
  '134101', // template still syncing with ads (about 10 minutes)
  '134102', // template unavailable: ad sync failed or the account is not eligible
];

/** Every code that used to mean "send this one on the Cloud API instead". */
export const MM_API_FALLBACK_CODES: readonly string[] = [
  ...MM_API_NOT_MARKETING_CODES,
  ...MM_API_SYNC_CODES,
];

/**
 * Meta's portfolio messaging limit in our stored form (TIER_250, TIER_2K, TIER_10K, TIER_100K,
 * TIER_UNLIMITED). Accepts the new whatsapp_business_manager_messaging_limit / webhook
 * max_daily_conversations_per_business (a tier name or a number such as 2000), and the old
 * messaging_limit_tier names. -1 means unlimited. Anything else gives null.
 */
export function portfolioMessagingLimit(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === -1) return 'TIER_UNLIMITED';
    if (!Number.isInteger(raw) || raw <= 0) return null;
    return raw % 1000 === 0 ? `TIER_${raw / 1000}K` : `TIER_${raw}`;
  }
  if (typeof raw === 'string') {
    const t = raw.trim().toUpperCase();
    if (/^-?\d+$/.test(t)) return portfolioMessagingLimit(Number(t));
    if (t === 'UNLIMITED' || t === 'TIER_UNLIMITED') return 'TIER_UNLIMITED';
    if (/^TIER_\d{1,6}K?$/.test(t)) return t;
  }
  const o = obj(raw);
  // Some responses wrap it: { messaging_limit: "TIER_2K" } or { tier: ... }.
  if (o) return portfolioMessagingLimit(o.messaging_limit ?? o.tier ?? o.value);
  return null;
}

/** A Marketing Messages API user action (click or landing_page_view) from the messages webhook. */
export interface MetaUserAction {
  action: 'click' | 'landing_page_view' | 'other';
  occurredAt: Date;
  trackingToken?: string;
  clickId?: string;
  /** Clicks only: 'cta' or 'body'. */
  clickComponent?: string;
  /** Clicks only: the product id set in Ads Manager. */
  productId?: string;
}

/**
 * Reads `value.user_actions` from a messages webhook change (Marketing Messages API click and
 * landing_page_view events, added 23 Sep 2026). Clicks arrive with action_type
 * `marketing_messages_link_click` (older docs and partners say `click`); views with
 * `landing_page_view`. tracking_token and click_id are optional and omitted, never null.
 * action_type is an open enum: anything else is 'other' and ignored. Stored by A6 (mm_link_events).
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/track-click-events
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/track-landing-page-views/
 */
export function parseMetaUserActions(value: unknown): MetaUserAction[] {
  const out: MetaUserAction[] = [];
  for (const a of arr(obj(value)?.user_actions)) {
    const o = obj(a);
    const type = str(o?.action_type)?.toLowerCase();
    if (!o || !type) continue;
    const data = obj(o.marketing_messages_link_click_data);
    const trackingToken = str(data?.tracking_token)?.slice(0, 500);
    const clickId = str(data?.click_id)?.slice(0, 200);
    const action: MetaUserAction['action'] =
      type === 'landing_page_view'
        ? 'landing_page_view'
        : type === 'click' || type === 'marketing_messages_link_click'
          ? 'click'
          : 'other';
    const component =
      action === 'click' ? str(data?.click_component)?.toLowerCase().slice(0, 20) : undefined;
    const productId = action === 'click' ? str(data?.product_id)?.slice(0, 100) : undefined;
    out.push({
      action,
      occurredAt: tsToDate(o.timestamp),
      ...(trackingToken ? { trackingToken } : {}),
      ...(clickId ? { clickId } : {}),
      ...(component ? { clickComponent: component } : {}),
      ...(productId ? { productId } : {}),
    });
  }
  return out;
}

/** Where a message actually went, from the status webhook's pricing category. */
export function routeFromPricing(category: string | undefined): 'mm_api' | 'cloud_api' | null {
  // marketing_lite_dynamic: an MM API send with a max price (G11).
  if (category === 'marketing_lite' || category === 'marketing_lite_dynamic') return 'mm_api';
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
