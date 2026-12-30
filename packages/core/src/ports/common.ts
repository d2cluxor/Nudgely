import type { PaymentTransaction } from '../wa-payments';
import type { InboundOrder } from '../catalog';
// Provider adapter ports (doc 04 §10). Implementations live in packages/adapters/* (not built yet).

/** Lazily decrypted credential. `use` hands the secret to fn and zeroes the buffer afterwards. */
export interface SecretHandle {
  use<T>(fn: (secret: Buffer) => Promise<T>): Promise<T>;
}

export interface AdapterContext {
  workspaceId: string;
  channelAccountId: string;
  credentials: SecretHandle;
  requestId: string;
  signal?: AbortSignal;
  /** Provider-side ids of the channel account (WhatsApp: WABA id and phone number id). */
  account?: {
    wabaId?: string | null;
    phoneNumberId?: string | null;
    /** Marketing templates: Meta's Marketing Messages API (default) or the plain Cloud API. */
    marketingRoute?: 'mm_api' | 'cloud_api';
  };
}

export type ProviderErrorKind =
  | 'invalid_recipient'
  | 'not_opted_in'
  | 'template_not_approved'
  | 'outside_service_window'
  | 'rate_limited'
  | 'tier_exceeded'
  | 'quality_paused'
  | 'auth_expired'
  | 'provider_unavailable'
  | 'bad_request'
  /** The brand is suspended by the platform: nothing is sent until it is reactivated. */
  | 'account_suspended'
  | 'unknown';

export class ProviderError extends Error {
  constructor(
    public readonly kind: ProviderErrorKind,
    public readonly retryable: boolean,
    public readonly providerCode?: string,
    public readonly retryAfterMs?: number,
  ) {
    super(kind);
    this.name = 'ProviderError';
  }
}

export interface SendResult {
  providerMessageId: string;
  acceptedAt: Date;
  /** Which Meta endpoint took a template: Marketing Messages API or the Cloud API. */
  route?: 'mm_api' | 'cloud_api';
  pricingHint?: {
    category: 'marketing' | 'utility' | 'authentication' | 'service';
    billable: boolean;
  };
}

/** The Meta ad a chat started from (Click-to-WhatsApp), from the inbound message's `referral`. */
export interface AdReferral {
  adId: string;
  sourceType: string;
  sourceUrl?: string;
  headline?: string;
  body?: string;
  mediaType?: 'image' | 'video';
  mediaUrl?: string;
  /** Meta's click id, sent back with Conversions API events. Missing for WhatsApp Status ads. */
  ctwaClid?: string;
}

export type NormalizedEvent =
  | {
      kind: 'message_status';
      providerMessageId: string;
      status: 'sent' | 'delivered' | 'read' | 'failed';
      occurredAt: Date;
      errorCode?: string;
      /** What Meta says it charged: category (marketing, utility, service...), type (regular, free_customer_service, free_entry_point...). */
      pricing?: {
        category: string;
        billable: boolean;
        type?: string;
        /** Max price sends (G11): what Meta says the delivered/read message cost, in rupees. */
        cost?: { amount: number; currency: string };
      };
    }
  | {
      /** A Marketing Messages API link click or landing page view (A6). */
      kind: 'link_action';
      action: 'click' | 'landing_page_view';
      occurredAt: Date;
      dedupeKey: string;
      trackingToken?: string;
      clickId?: string;
      clickComponent?: string;
      productId?: string;
    }
  | {
      kind: 'inbound_message';
      providerMessageId: string;
      /** E.164 phone. Null when the customer uses a WhatsApp username and Meta sends only their BSUID. */
      from: string | null;
      /** Business-scoped user id, when Meta sends one. */
      bsuid?: string;
      /** The name on the customer's WhatsApp profile (used only to name a new contact). */
      profileName?: string;
      occurredAt: Date;
      type: 'text' | 'button' | 'interactive' | 'media' | 'order' | 'flow' | 'other';
      text?: string;
      buttonPayload?: string;
      contextProviderMessageId?: string;
      /** The chat started from a Click-to-WhatsApp ad. */
      referral?: AdReferral;
      /** A cart the customer sent from the catalog. */
      order?: InboundOrder;
      /** A filled-in WhatsApp Flow (form): Meta's response_json string (holds our flow token). */
      flowReply?: { responseJson: string };
      /** A photo, video, voice note, sticker or document: Meta's media id, to download later. */
      media?: {
        kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
        id: string;
        mime?: string;
        filename?: string;
        sha256?: string;
        voice?: boolean;
      };
    }
  | {
      /** A Payments API (India) update for an order_details request: verify with a lookup. */
      kind: 'payment_status';
      referenceId: string;
      status: 'pending' | 'captured';
      amountPaise: number | null;
      currency: string | null;
      transaction?: PaymentTransaction;
      occurredAt: Date;
    }
  /** A WhatsApp call started (connect, with Meta's SDP) or ended (terminate). */
  | {
      kind: 'call_event';
      phoneNumberId: string;
      /** Meta's call id (wacid.…). */
      callId: string;
      event: 'connect' | 'terminate';
      direction: 'inbound' | 'outbound';
      /** E.164 when Meta sends a phone number, else the business-scoped user id, else ''. */
      from: string;
      to: string;
      contactName: string | null;
      sdpType: 'offer' | 'answer' | null;
      sdp: string | null;
      /** terminate only, lower case. */
      status: 'completed' | 'failed' | null;
      /** Only when the call was picked up. */
      startedAt: Date | null;
      endedAt: Date | null;
      durationSeconds: number | null;
      errorCode: number | null;
      errorMessage: string | null;
      /** voice_call button payload (or wa.me/call deep-link payload). */
      ctaPayload: string | null;
      bizOpaque: string | null;
      at: Date;
    }
  /** Progress of a call we placed: the customer's phone is ringing, or they picked up / declined. */
  | {
      kind: 'call_status';
      phoneNumberId: string;
      callId: string;
      status: 'ringing' | 'accepted' | 'rejected';
      recipient: string | null;
      bizOpaque: string | null;
      at: Date;
    }
  /** The customer answered a call permission request (or Meta granted / revoked one itself). */
  | {
      kind: 'call_permission_reply';
      phoneNumberId: string;
      /** E.164, or the business-scoped user id when Meta sends no phone. */
      from: string;
      messageId: string;
      contactName: string | null;
      response: 'accept' | 'reject';
      permanent: boolean;
      expiresAt: Date | null;
      source: 'user_action' | 'automatic';
      at: Date;
    }
  | { kind: 'template_status'; externalTemplateId: string; status: string; reason?: string }
  /** A Flow changed status (published, blocked, throttled...) or raised an endpoint alert. */
  | {
      kind: 'flow_status';
      externalFlowId: string;
      event: string;
      status?: string;
      message?: string;
    }
  /** Meta re-categorised an approved template (e.g. utility → marketing). */
  | { kind: 'template_category'; externalTemplateId: string; category: string }
  | {
      kind: 'account_update';
      /** marketing_messages: the business signed the Marketing Messages API terms. */
      field: 'quality_rating' | 'messaging_limit' | 'status' | 'marketing_messages';
      value: string;
    }
  | {
      kind: 'email_event';
      providerMessageId: string;
      type:
        | 'sent'
        | 'delivered'
        | 'delayed'
        | 'bounced'
        | 'complained'
        | 'opened'
        | 'clicked'
        | 'failed';
      occurredAt: Date;
      bounceType?: 'hard' | 'soft';
      /** Our message id, from the tags sent with the email. */
      messageId?: string;
      detail?: string;
    };
