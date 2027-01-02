import {
  parseMetaProduct,
  type CatalogProduct,
  templateMediaIds,
  toSubmissionComponents,
  metaGraphVersion,
  MM_API_NOT_MARKETING_CODES,
  marketingMessagesStatus,
  metaErrorKind,
  portfolioMessagingLimit,
  type MarketingMessagesStatus,
  parseMetaSlice,
  routeMetaWebhook,
  isPayReferenceId,
  parsePaymentLookup,
  type PaymentLookup,
  bidSpecFor,
  optimizationSpec,
} from '@nudgely/core';
import {
  ProviderError,
  type AdapterContext,
  type CallAction,
  type CallPermissionState,
  type CallRecordingRequest,
  type FlowInfo,
  type FlowValidationError,
  type NormalizedEvent,
  type SendResult,
  type WhatsAppProvider,
  type WhatsAppTemplateInput,
} from '@nudgely/core/ports';

/**
 * The recording object of POST /{phone-number-id}/calls (connect or accept); purpose is at most
 * 250 characters (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/calling/call-recording).
 */
function metaRecording(r: CallRecordingRequest): { recording: Record<string, string> } {
  return {
    recording: {
      status: 'ENABLED',
      purpose: r.purpose.slice(0, 250),
      announcement_language: r.language,
    },
  };
}

/** Meta's portfolio-level messaging limit field (replaces messaging_limit_tier). */
const PORTFOLIO_LIMIT_FIELD = 'whatsapp_business_manager_messaging_limit';

/** The portfolio limit if Meta sent it, else the deprecated per-number tier. */
function messagingLimitOf(r: Record<string, unknown>): string | undefined {
  return (
    portfolioMessagingLimit(r[PORTFOLIO_LIMIT_FIELD]) ??
    portfolioMessagingLimit(r.messaging_limit_tier) ??
    undefined
  );
}
/**
 * WhatsApp Business Cloud API (Meta Graph API) adapter. The credential is a long-lived access
 * token (a system-user token from the merchant's Meta Business, or the business token from
 * Embedded Signup) kept encrypted in the credential vault; `ctx.credentials.use` hands it over
 * for one call. `ctx.account` carries the WABA id and phone number id.
 *
 * Endpoints and fields follow the Cloud API reference for the Graph version in META_GRAPH_VERSION
 * (v27.0 is the newest; checked 2 Jan 2027: developers.facebook.com/docs/graph-api/changelog).
 * Webhook signature checks happen in ingress, not here.
 */
export interface MetaOptions {
  graphVersion?: string;
  baseUrl?: string;
  /** Meta app id and secret, only for Embedded Signup's code exchange. */
  appId?: string;
  appSecret?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

export class MetaCloudWhatsAppProvider implements WhatsAppProvider {
  readonly id = 'meta_cloud' as const;
  readonly billingModes = ['merchant_direct_meta'] as const;
  /**
   * Cloud API default per-number throughput, 80 messages a second; the worker paces to this
   * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/throughput).
   */
  readonly throughputMps = 80;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #appId?: string;
  readonly #appSecret?: string;

  constructor(opts: MetaOptions = {}) {
    const version = metaGraphVersion(opts.graphVersion);
    this.#base = `${(opts.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '')}/${version}`;
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 15_000;
    this.#appId = opts.appId;
    this.#appSecret = opts.appSecret;
  }

  // -- plumbing ---------------------------------------------------------------------------

  async #call(
    ctx: Pick<AdapterContext, 'credentials' | 'signal'> | null,
    method: string,
    path: string,
    body?: Json,
    token?: string,
  ): Promise<Json> {
    const run = async (bearer: string | undefined): Promise<Json> => {
      const signal = ctx?.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#timeout)])
        : AbortSignal.timeout(this.#timeout);
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}${path}`, {
          method,
          headers: {
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal,
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
      const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
      if (!res.ok || data.error) {
        const err = (data.error ?? {}) as {
          code?: number;
          error_subcode?: number;
          message?: string;
        };
        const { kind, retryable } = metaErrorKind(err.code, res.status);
        const retryAfter = Number(res.headers.get('retry-after'));
        throw new ProviderError(
          kind,
          retryable,
          err.code !== undefined ? String(err.code) : `http_${res.status}`,
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
        );
      }
      return data;
    };
    if (token !== undefined || !ctx) return run(token);
    return ctx.credentials.use((secret) => run(secret.toString('utf8')));
  }

  #phone(ctx: AdapterContext): string {
    const id = ctx.account?.phoneNumberId;
    if (!id) throw new ProviderError('bad_request', false, 'missing_phone_number_id');
    return encodeURIComponent(id);
  }
  #waba(ctx: AdapterContext): string {
    const id = ctx.account?.wabaId;
    if (!id) throw new ProviderError('bad_request', false, 'missing_waba_id');
    return encodeURIComponent(id);
  }

  // -- onboarding -------------------------------------------------------------------------

  /**
   * Embedded Signup: swap the code from Meta's popup for a business token. The WABA and phone
   * number ids come from the popup's session info, so the caller passes them alongside.
   */
  async completeSignup(code: string): Promise<{
    wabaId: string;
    phoneNumberId: string;
    phoneE164: string;
    credentialSecret: string;
  }> {
    if (!this.#appId || !this.#appSecret)
      throw new ProviderError('bad_request', false, 'meta_app_not_configured');
    const q = new URLSearchParams({ client_id: this.#appId, client_secret: this.#appSecret, code });
    const r = await this.#call(null, 'GET', `/oauth/access_token?${q}`);
    const token = typeof r.access_token === 'string' ? r.access_token : '';
    if (!token) throw new ProviderError('auth_expired', false, 'no_token');
    return { wabaId: '', phoneNumberId: '', phoneE164: '', credentialSecret: token };
  }

  /** Embedded Signup: swaps the popup's code (valid about 5 minutes) for the business token. */
  async exchangeCode(code: string): Promise<string> {
    return (await this.completeSignup(code)).credentialSecret;
  }

  /** Lets our app receive the WABA's webhooks (with the business token from the signup). */
  async subscribeWaba(token: string, wabaId: string): Promise<void> {
    await this.#call(
      null,
      'POST',
      `/${encodeURIComponent(wabaId)}/subscribed_apps`,
      undefined,
      token,
    );
  }

  /** Registers a new number for the Cloud API with a 6-digit two-step PIN (not for coexistence). */
  async registerNumber(token: string, phoneNumberId: string, pin: string): Promise<void> {
    await this.#call(
      null,
      'POST',
      `/${encodeURIComponent(phoneNumberId)}/register`,
      { messaging_product: 'whatsapp', pin },
      token,
    );
  }

  /** The numbers on a WABA (coexistence finishes with only the WABA id). */
  async wabaNumbers(
    token: string,
    wabaId: string,
  ): Promise<Array<{ id: string; phoneE164: string; verifiedName: string; onBizApp: boolean }>> {
    const r = await this.#call(
      null,
      'GET',
      `/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name,is_on_biz_app,platform_type`,
      undefined,
      token,
    );
    return (Array.isArray(r.data) ? r.data : []).flatMap((x) => {
      const n = (x ?? {}) as Json;
      const id = typeof n.id === 'string' ? n.id : '';
      if (!/^\d{5,30}$/.test(id)) return [];
      const digits = String(n.display_phone_number ?? '').replace(/\D/g, '');
      return [
        {
          id,
          phoneE164: digits ? `+${digits}` : '',
          verifiedName: String(n.verified_name ?? ''),
          onBizApp: n.is_on_biz_app === true,
        },
      ];
    });
  }

  /**
   * Coexistence: asks Meta to send the app's contacts or chat history by webhook. Each can be
   * asked once; Meta's "already requested" error counts as done.
   */
  async requestAppSync(
    token: string,
    phoneNumberId: string,
    syncType: 'smb_app_state_sync' | 'history',
  ): Promise<'requested' | 'already_requested'> {
    try {
      await this.#call(
        null,
        'POST',
        `/${encodeURIComponent(phoneNumberId)}/smb_app_data`,
        { messaging_product: 'whatsapp', sync_type: syncType },
        token,
      );
      return 'requested';
    } catch (err) {
      if (err instanceof ProviderError && err.providerCode === '135000') return 'already_requested';
      throw err;
    }
  }

  /** Checks a token and ids before saving them: returns the number's details. */
  async describeNumber(
    token: string,
    phoneNumberId: string,
  ): Promise<{
    phoneE164: string;
    verifiedName: string;
    qualityRating?: string;
    messagingLimitTier?: string;
    status: string;
    onBizApp: boolean;
  }> {
    const r = await this.#withLimitField((limitFields) =>
      this.#call(
        null,
        'GET',
        `/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating,${limitFields},status,code_verification_status,is_on_biz_app,platform_type`,
        undefined,
        token,
      ),
    );
    const digits = String(r.display_phone_number ?? '').replace(/\D/g, '');
    return {
      phoneE164: digits ? `+${digits}` : '',
      verifiedName: String(r.verified_name ?? ''),
      qualityRating: typeof r.quality_rating === 'string' ? r.quality_rating : undefined,
      messagingLimitTier: messagingLimitOf(r),
      status: typeof r.status === 'string' ? r.status : 'CONNECTED',
      onBizApp: r.is_on_biz_app === true,
    };
  }

  /**
   * Meta moved messaging limits to the business portfolio and deprecated messaging_limit_tier.
   * Ask for the new whatsapp_business_manager_messaging_limit with the old field as a fallback;
   * if Meta does not know the new field on this Graph version (error 100), ask for the old one.
   */
  async #withLimitField(fetchWith: (limitFields: string) => Promise<Json>): Promise<Json> {
    try {
      return await fetchWith(`${PORTFOLIO_LIMIT_FIELD},messaging_limit_tier`);
    } catch (err) {
      if (!(err instanceof ProviderError) || err.providerCode !== '100') throw err;
      return fetchWith('messaging_limit_tier');
    }
  }

  async registerPhone(ctx: AdapterContext, pin: string): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/register`, {
      messaging_product: 'whatsapp',
      pin,
    });
  }

  async subscribeAppToWaba(ctx: AdapterContext): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#waba(ctx)}/subscribed_apps`);
  }

  async getPhoneHealth(ctx: AdapterContext) {
    const r = await this.#withLimitField((limitFields) =>
      this.#call(
        ctx,
        'GET',
        `/${this.#phone(ctx)}?fields=quality_rating,${limitFields},status,throughput`,
      ),
    );
    const level = String((r.throughput as Json | undefined)?.level ?? '');
    // Indian accounts must be billed in INR from 1 Jan 2027, so the check also reads the
    // account's currency. A failure here must not hide the number's own health.
    let billingCurrency: string | undefined;
    if (ctx.account?.wabaId) {
      try {
        const w = await this.#call(ctx, 'GET', `/${this.#waba(ctx)}?fields=currency`);
        if (typeof w.currency === 'string' && /^[A-Z]{3}$/.test(w.currency))
          billingCurrency = w.currency;
      } catch {
        billingCurrency = undefined;
      }
    }
    return {
      ...(billingCurrency ? { billingCurrency } : {}),
      status: typeof r.status === 'string' ? r.status : 'CONNECTED',
      qualityRating: typeof r.quality_rating === 'string' ? r.quality_rating : undefined,
      messagingLimitTier: messagingLimitOf(r),
      throughputMps: level === 'HIGH' ? 1000 : this.throughputMps,
    };
  }

  // -- templates --------------------------------------------------------------------------

  /**
   * Resumable Upload API: a review sample for a media header. Returns the handle that goes in
   * `example.header_handle`. Needs the Meta app id.
   */
  async uploadTemplateSample(
    ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string; filename: string },
  ): Promise<string> {
    if (!this.#appId) throw new ProviderError('bad_request', false, 'missing_app_id');
    const q = new URLSearchParams({
      file_name: file.filename.replace(/[^\w.-]+/g, '_').slice(0, 100) || 'sample',
      file_length: String(file.bytes.length),
      file_type: file.mime,
    });
    const session = await this.#call(
      ctx,
      'POST',
      `/${encodeURIComponent(this.#appId)}/uploads?${q}`,
    );
    const id = String(session.id ?? '');
    if (!/^upload:[\w=:-]{1,500}$/.test(id))
      throw new ProviderError('provider_unavailable', true, 'bad_upload_session');
    return ctx.credentials.use(async (secret) => {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}/${id}`, {
          method: 'POST',
          headers: { authorization: `OAuth ${secret.toString('utf8')}`, file_offset: '0' },
          body: new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
          signal: AbortSignal.timeout(this.#timeout * 4),
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
      const data = (await res.json().catch(() => ({}))) as Json;
      if (!res.ok || typeof data.h !== 'string' || !data.h) {
        const code = (data.error as { code?: number } | undefined)?.code;
        const { kind, retryable } = metaErrorKind(code, res.status);
        throw new ProviderError(
          kind,
          retryable,
          code !== undefined ? String(code) : `http_${res.status}`,
        );
      }
      return data.h;
    });
  }

  async submitTemplate(ctx: AdapterContext, t: WhatsAppTemplateInput) {
    const handles: Record<string, string> = {};
    for (const id of templateMediaIds(t.components)) {
      const file = t.media?.[id];
      if (!file) throw new ProviderError('bad_request', false, 'missing_template_media');
      handles[id] = await this.uploadTemplateSample(ctx, file);
    }
    const r = await this.#call(ctx, 'POST', `/${this.#waba(ctx)}/message_templates`, {
      name: t.name,
      language: t.language,
      category: t.category.toUpperCase(),
      components: toSubmissionComponents(t.components, handles),
      ...(t.category === 'marketing' && t.messageTtlSeconds
        ? { message_send_ttl_seconds: t.messageTtlSeconds }
        : {}),
    });
    return { externalTemplateId: String(r.id ?? ''), status: String(r.status ?? 'PENDING') };
  }

  async listTemplates(ctx: AdapterContext, cursor?: string) {
    const q = new URLSearchParams({
      fields: 'id,name,language,status,category,rejected_reason,components',
      limit: '100',
    });
    if (cursor) q.set('after', cursor);
    const r = await this.#call(ctx, 'GET', `/${this.#waba(ctx)}/message_templates?${q}`);
    const items = (Array.isArray(r.data) ? r.data : []).map((x: Json) => ({
      externalTemplateId: String(x.id ?? ''),
      name: String(x.name ?? ''),
      language: String(x.language ?? ''),
      status: String(x.status ?? ''),
      category: String(x.category ?? '').toLowerCase(),
      ...(typeof x.rejected_reason === 'string' && x.rejected_reason !== 'NONE'
        ? { reason: x.rejected_reason }
        : {}),
      ...(Array.isArray(x.components) ? { components: x.components as unknown[] } : {}),
    }));
    const paging = r.paging as { next?: string; cursors?: { after?: string } } | undefined;
    return {
      items,
      ...(paging?.next && paging.cursors?.after ? { next: paging.cursors.after } : {}),
    };
  }

  /** Max price (G11): POST /<template id> with optimization_spec (null = back to the rate card). */
  async setTemplateMaxPrice(
    ctx: AdapterContext,
    externalTemplateId: string,
    bidAmount: number | null,
  ): Promise<void> {
    if (!/^\d{1,32}$/.test(externalTemplateId))
      throw new ProviderError('bad_request', false, 'template_id');
    await this.#call(ctx, 'POST', `/${externalTemplateId}`, optimizationSpec(bidAmount));
  }

  async deleteTemplate(ctx: AdapterContext, name: string): Promise<void> {
    await this.#call(
      ctx,
      'DELETE',
      `/${this.#waba(ctx)}/message_templates?name=${encodeURIComponent(name)}`,
    );
  }

  // -- messaging --------------------------------------------------------------------------

  async sendTemplate(
    ctx: AdapterContext,
    msg: {
      to: string;
      templateName: string;
      language: string;
      components: unknown[];
      clientReference: string;
      category?: string;
      bidMultiplier?: number;
    },
  ): Promise<SendResult> {
    const body: Json = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: msg.to.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: msg.templateName,
        language: { code: msg.language },
        components: msg.components,
      },
      biz_opaque_callback_data: msg.clientReference,
    };
    // Marketing templates go to the Marketing Messages API only (BUILD-PLAN B1; Meta ends
    // marketing on the Cloud API on 13 Oct 2027). product_policy STRICT stops Meta from quietly
    // sending them on the Cloud API. Only when Meta says the template is not marketing after all
    // (131055, 134100) does it go to /messages. A template still syncing with ads (134101,
    // 134102) fails here and is retried by the caller.
    //
    // marketingRoute 'cloud_api' is the explicit fallback setting (refused for numbers added from
    // 13 Apr 2027 and ignored from 13 Oct 2027: see effectiveMarketingRoute). It sends on
    // /messages, and when the brand has switched marketing off there (131063) sends once more
    // on the MM API.
    // Max price (G11): the per-message multiplier goes only to /marketing_messages; the Cloud API
    // refuses capped templates (131061), so it is never added to the /messages body.
    const mmBody: Json = { ...body, product_policy: 'STRICT', ...bidSpecFor(msg.bidMultiplier) };
    if (msg.category === 'marketing' && ctx.account?.marketingRoute !== 'cloud_api') {
      try {
        const r = await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/marketing_messages`, mmBody);
        return { providerMessageId: firstMessageId(r), acceptedAt: new Date(), route: 'mm_api' };
      } catch (err) {
        if (
          !(err instanceof ProviderError) ||
          !MM_API_NOT_MARKETING_CODES.includes(err.providerCode ?? '')
        )
          throw err;
      }
    }
    try {
      const r = await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/messages`, body);
      return { providerMessageId: firstMessageId(r), acceptedAt: new Date(), route: 'cloud_api' };
    } catch (err) {
      if (
        msg.category !== 'marketing' ||
        ctx.account?.marketingRoute !== 'cloud_api' ||
        !(err instanceof ProviderError) ||
        err.providerCode !== '131063'
      )
        throw err;
      const r = await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/marketing_messages`, mmBody);
      return { providerMessageId: firstMessageId(r), acceptedAt: new Date(), route: 'mm_api' };
    }
  }

  /** Marketing Messages API sign-up state of a WABA (marketing_messages_onboarding_status). */
  async marketingMessagesStatus(ctx: AdapterContext): Promise<MarketingMessagesStatus> {
    const waba = ctx.account?.wabaId;
    if (!waba) throw new ProviderError('bad_request', false, 'waba_missing');
    const r = await this.#call(
      ctx,
      'GET',
      `/${encodeURIComponent(waba)}?fields=marketing_messages_onboarding_status`,
    );
    return marketingMessagesStatus(r.marketing_messages_onboarding_status);
  }

  /**
   * Asks Meta to offer the Marketing Messages API terms to the brand's business (Tech Provider
   * onboarding request). The brand accepts them in WhatsApp Manager; Meta then sends the
   * MM_LITE_TERMS_SIGNED webhook. One request per business; a repeat returns the same request.
   */
  async requestMarketingMessages(ctx: AdapterContext, businessId: string): Promise<string> {
    if (!/^\d{5,30}$/.test(businessId))
      throw new ProviderError('bad_request', false, 'business_missing');
    try {
      const r = await this.#call(ctx, 'POST', `/${businessId}/onboard_partners_to_mm_lite`);
      return typeof r.request_id === 'string' ? r.request_id : '';
    } catch (err) {
      if (err instanceof ProviderError && err.providerCode === '1752041') return 'duplicate';
      throw err;
    }
  }

  /**
   * The Conversions API dataset linked to the WABA (Click-to-WhatsApp ad events). Meta creates
   * one if there is none and returns the existing one otherwise. Needs the
   * whatsapp_business_manage_events permission on the token.
   */
  async adsDataset(ctx: AdapterContext): Promise<string> {
    const waba = ctx.account?.wabaId;
    if (!waba) throw new ProviderError('bad_request', false, 'waba_missing');
    const r = await this.#call(ctx, 'POST', `/${encodeURIComponent(waba)}/dataset`);
    const id = String(r.id ?? r.dataset_id ?? '');
    if (!/^\d{5,30}$/.test(id)) throw new ProviderError('unknown', true, 'dataset_missing');
    return id;
  }

  /** Sends up to 1,000 events to the dataset (`POST /<dataset>/events`); returns how many Meta took. */
  async sendAdConversions(
    ctx: AdapterContext,
    datasetId: string,
    events: Array<Record<string, unknown>>,
  ): Promise<number> {
    if (!/^\d{5,30}$/.test(datasetId))
      throw new ProviderError('bad_request', false, 'dataset_missing');
    if (!events.length) return 0;
    const r = await this.#call(ctx, 'POST', `/${datasetId}/events`, {
      data: events.slice(0, 1000),
      partner_agent: 'nudgely',
    });
    return typeof r.events_received === 'number' ? r.events_received : events.length;
  }

  async sendSessionMessage(
    ctx: AdapterContext,
    msg: {
      to: string;
      body: {
        type: 'text' | 'interactive' | 'image' | 'document' | 'video' | 'sticker';
        payload: unknown;
      };
      clientReference: string;
    },
  ): Promise<SendResult> {
    const r = await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: msg.to.replace(/^\+/, ''),
      type: msg.body.type,
      [msg.body.type]:
        msg.body.type === 'text'
          ? { preview_url: false, ...(msg.body.payload as Json) }
          : msg.body.payload,
      biz_opaque_callback_data: msg.clientReference,
    });
    return {
      providerMessageId: firstMessageId(r),
      acceptedAt: new Date(),
      pricingHint: { category: 'service', billable: false },
    };
  }

  async uploadMedia(
    ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string },
  ): Promise<{ mediaId: string }> {
    return ctx.credentials.use(async (secret) => {
      const form = new FormData();
      form.set('messaging_product', 'whatsapp');
      form.set('type', file.mime);
      form.set('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), 'upload');
      const res = await this.#fetch(`${this.#base}/${this.#phone(ctx)}/media`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret.toString('utf8')}` },
        body: form,
        signal: AbortSignal.timeout(this.#timeout * 2),
      });
      const data = (await res.json().catch(() => ({}))) as Json;
      if (!res.ok || typeof data.id !== 'string') {
        const code = (data.error as { code?: number } | undefined)?.code;
        const { kind, retryable } = metaErrorKind(code, res.status);
        throw new ProviderError(
          kind,
          retryable,
          code !== undefined ? String(code) : `http_${res.status}`,
        );
      }
      return { mediaId: data.id };
    });
  }

  async downloadMedia(
    ctx: AdapterContext,
    mediaId: string,
    opts: { maxBytes: number },
  ): Promise<{ bytes: Uint8Array; mime: string | null }> {
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(mediaId))
      throw new ProviderError('bad_request', false, 'media_id');
    const info = await this.#call(ctx, 'GET', `/${encodeURIComponent(mediaId)}`);
    const url = typeof info.url === 'string' ? info.url : null;
    const size = Number(info.file_size);
    if (!url) throw new ProviderError('bad_request', false, 'media_url');
    if (Number.isFinite(size) && size > opts.maxBytes)
      throw new ProviderError('bad_request', false, 'too_large');
    // Only Meta's https download host (or the configured Graph host, for tests) gets our token.
    const target = new URL(url);
    if (target.protocol !== 'https:' && target.origin !== new URL(this.#base).origin)
      throw new ProviderError('bad_request', false, 'media_url');
    return ctx.credentials.use(async (secret) => {
      let res: Response;
      try {
        res = await this.#fetch(target, {
          headers: { authorization: `Bearer ${secret.toString('utf8')}` },
          redirect: 'error',
          signal: AbortSignal.timeout(this.#timeout * 4),
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
      if (!res.ok || !res.body) {
        const { kind, retryable } = metaErrorKind(undefined, res.status);
        throw new ProviderError(kind, retryable, `http_${res.status}`);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ProviderError('bad_request', false, 'too_large');
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.byteLength;
      }
      const mime =
        (typeof info.mime_type === 'string' ? info.mime_type : res.headers.get('content-type')) ??
        null;
      return { bytes, mime };
    });
  }

  async markRead(ctx: AdapterContext, providerMessageId: string): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: providerMessageId,
    });
  }

  // -- catalog ------------------------------------------------------------------------------

  async listCatalogs(ctx: AdapterContext): Promise<Array<{ id: string; name: string }>> {
    const r = await this.#call(ctx, 'GET', `/${this.#waba(ctx)}/product_catalogs?fields=id,name`);
    const data = Array.isArray(r.data) ? (r.data as Json[]) : [];
    return data.flatMap((c) =>
      typeof c.id === 'string' && /^\d{1,30}$/.test(c.id)
        ? [{ id: c.id, name: typeof c.name === 'string' ? c.name.slice(0, 200) : c.id }]
        : [],
    );
  }

  async connectCatalog(ctx: AdapterContext, catalogId: string): Promise<void> {
    if (!/^\d{1,30}$/.test(catalogId))
      throw new ProviderError('bad_request', false, 'bad_catalog_id');
    await this.#call(ctx, 'POST', `/${this.#waba(ctx)}/product_catalogs`, {
      catalog_id: catalogId,
    });
  }

  async setCommerceSettings(
    ctx: AdapterContext,
    s: { cartEnabled: boolean; catalogVisible: boolean },
  ): Promise<void> {
    // Meta takes these as query parameters.
    const q = new URLSearchParams({
      is_cart_enabled: String(s.cartEnabled),
      is_catalog_visible: String(s.catalogVisible),
    });
    await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/whatsapp_commerce_settings?${q}`);
  }

  async listCatalogProducts(
    ctx: AdapterContext,
    catalogId: string,
    after?: string,
  ): Promise<{ items: CatalogProduct[]; next?: string }> {
    if (!/^\d{1,30}$/.test(catalogId))
      throw new ProviderError('bad_request', false, 'bad_catalog_id');
    const q = new URLSearchParams({
      fields: 'id,retailer_id,name,price,currency,image_url,url,availability',
      limit: '100',
      return_only_approved_products: 'true',
      ...(after ? { after } : {}),
    });
    const r = await this.#call(ctx, 'GET', `/${catalogId}/products?${q}`);
    const data = Array.isArray(r.data) ? r.data : [];
    const items = data.map(parseMetaProduct).filter((p): p is CatalogProduct => p !== null);
    const paging = (r.paging ?? {}) as { cursors?: { after?: string }; next?: string };
    const cursor = paging.next ? paging.cursors?.after : undefined;
    return { items, ...(cursor ? { next: cursor } : {}) };
  }

  // -- flows (forms) ------------------------------------------------------------------------

  /** Multipart POST (Flow JSON upload, public key), with the same error mapping as #call. */
  async #form(ctx: AdapterContext, path: string, form: FormData): Promise<Json> {
    return ctx.credentials.use(async (secret) => {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${secret.toString('utf8')}` },
          body: form,
          signal: ctx.signal
            ? AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#timeout * 2)])
            : AbortSignal.timeout(this.#timeout * 2),
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
      const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
      if (!res.ok || data.error) {
        const code = (data.error as { code?: number } | undefined)?.code;
        const { kind, retryable } = metaErrorKind(code, res.status);
        throw new ProviderError(
          kind,
          retryable,
          code !== undefined ? String(code) : `http_${res.status}`,
        );
      }
      return data;
    });
  }

  #flowId(id: string): string {
    if (!/^\d{1,30}$/.test(id)) throw new ProviderError('bad_request', false, 'bad_flow_id');
    return id;
  }

  async createFlow(
    ctx: AdapterContext,
    f: { name: string; categories: string[]; flowJson: string; endpointUri?: string },
  ): Promise<{ flowId: string; validationErrors: FlowValidationError[] }> {
    const r = await this.#call(ctx, 'POST', `/${this.#waba(ctx)}/flows`, {
      name: f.name.slice(0, 200),
      categories: f.categories,
      flow_json: f.flowJson,
      ...(f.endpointUri ? { endpoint_uri: f.endpointUri } : {}),
    });
    const flowId = typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id) : '';
    if (!/^\d{1,30}$/.test(flowId))
      throw new ProviderError('provider_unavailable', true, 'bad_flow_response');
    return { flowId, validationErrors: parseFlowErrors(r.validation_errors) };
  }

  async updateFlowJson(
    ctx: AdapterContext,
    flowId: string,
    flowJson: string,
  ): Promise<{ validationErrors: FlowValidationError[] }> {
    const form = new FormData();
    form.set('file', new Blob([flowJson], { type: 'application/json' }), 'flow.json');
    form.set('name', 'flow.json');
    form.set('asset_type', 'FLOW_JSON');
    const r = await this.#form(ctx, `/${this.#flowId(flowId)}/assets`, form);
    return { validationErrors: parseFlowErrors(r.validation_errors) };
  }

  async publishFlow(ctx: AdapterContext, flowId: string): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#flowId(flowId)}/publish`);
  }

  async deprecateFlow(ctx: AdapterContext, flowId: string): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#flowId(flowId)}/deprecate`);
  }

  async deleteFlow(ctx: AdapterContext, flowId: string): Promise<void> {
    await this.#call(ctx, 'DELETE', `/${this.#flowId(flowId)}`);
  }

  async getFlow(ctx: AdapterContext, flowId: string): Promise<FlowInfo> {
    const fields = 'id,name,status,validation_errors,preview.invalidate(false)';
    const r = await this.#call(
      ctx,
      'GET',
      `/${this.#flowId(flowId)}?fields=${encodeURIComponent(fields)}`,
    );
    const preview = (r.preview ?? {}) as { preview_url?: unknown };
    const url =
      typeof preview.preview_url === 'string' && /^https:\/\//.test(preview.preview_url)
        ? preview.preview_url
        : undefined;
    return {
      id: flowId,
      name: typeof r.name === 'string' ? r.name.slice(0, 200) : '',
      status: typeof r.status === 'string' ? r.status.toLowerCase() : 'draft',
      validationErrors: parseFlowErrors(r.validation_errors),
      ...(url ? { previewUrl: url } : {}),
    };
  }

  async setFlowPublicKey(ctx: AdapterContext, publicKeyPem: string): Promise<void> {
    if (!/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(publicKeyPem))
      throw new ProviderError('bad_request', false, 'bad_public_key');
    const form = new FormData();
    form.set('business_public_key', publicKeyPem.trim());
    await this.#form(ctx, `/${this.#phone(ctx)}/whatsapp_business_encryption`, form);
  }

  // -- payments (Payments API — India) --------------------------------------------------------

  async getPayment(
    ctx: AdapterContext,
    configurationName: string,
    referenceId: string,
  ): Promise<PaymentLookup | null> {
    if (!isPayReferenceId(referenceId) || !configurationName || configurationName.length > 60)
      throw new ProviderError('bad_request', false, 'bad_payment_reference');
    const r = await this.#call(
      ctx,
      'GET',
      `/${this.#phone(ctx)}/payments/${encodeURIComponent(configurationName)}/${encodeURIComponent(referenceId)}`,
    );
    return parsePaymentLookup(r);
  }

  // -- calling (WhatsApp Business Calling) -----------------------------------------------------
  // https://developers.facebook.com/documentation/business-messaging/whatsapp/calling

  async updateCallingSettings(
    ctx: AdapterContext,
    body: { calling: Record<string, unknown> },
  ): Promise<void> {
    await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/settings`, { calling: body.calling });
  }

  async getCallingSettings(ctx: AdapterContext): Promise<Record<string, unknown> | null> {
    const r = await this.#call(ctx, 'GET', `/${this.#phone(ctx)}/settings?fields=calling`);
    const c = r.calling;
    return c && typeof c === 'object' && !Array.isArray(c) ? (c as Json) : null;
  }

  async getCallPermission(ctx: AdapterContext, userWaId: string): Promise<CallPermissionState> {
    const digits = userWaId.trim().replace(/^\+/, '');
    const q = /^[1-9]\d{7,14}$/.test(digits)
      ? `user_wa_id=${digits}`
      : /^[A-Za-z0-9._:-]{4,128}$/.test(userWaId.trim())
        ? `recipient=${encodeURIComponent(userWaId.trim())}`
        : null;
    if (!q) throw new ProviderError('invalid_recipient', false, 'bad_user_wa_id');
    const r = await this.#call(ctx, 'GET', `/${this.#phone(ctx)}/call_permissions?${q}`);
    return parseCallPermissions(r);
  }

  async callAction(
    ctx: AdapterContext,
    input: { callId: string; action: CallAction; sdp?: string; recording?: CallRecordingRequest },
  ): Promise<void> {
    if (!input.callId || input.callId.length > 200)
      throw new ProviderError('bad_request', false, 'bad_call_id');
    const needsSdp = input.action === 'pre_accept' || input.action === 'accept';
    if (needsSdp && !input.sdp) throw new ProviderError('bad_request', false, 'missing_sdp');
    await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/calls`, {
      messaging_product: 'whatsapp',
      call_id: input.callId,
      action: input.action,
      ...(needsSdp ? { session: { sdp_type: 'answer', sdp: input.sdp } } : {}),
      ...(input.action === 'accept' && input.recording ? metaRecording(input.recording) : {}),
    });
  }

  async startCall(
    ctx: AdapterContext,
    input: { to: string; sdp: string; opaque?: string; recording?: CallRecordingRequest },
  ): Promise<{ callId: string }> {
    const to = input.to.trim().replace(/^\+/, '');
    if (!/^[1-9]\d{7,14}$/.test(to)) throw new ProviderError('invalid_recipient', false, 'bad_to');
    if (!input.sdp) throw new ProviderError('bad_request', false, 'missing_sdp');
    const r = await this.#call(ctx, 'POST', `/${this.#phone(ctx)}/calls`, {
      messaging_product: 'whatsapp',
      to,
      action: 'connect',
      session: { sdp_type: 'offer', sdp: input.sdp },
      ...(input.opaque ? { biz_opaque_callback_data: input.opaque.slice(0, 512) } : {}),
      ...(input.recording ? metaRecording(input.recording) : {}),
    });
    const first = Array.isArray(r.calls) ? (r.calls[0] as Json | undefined) : undefined;
    const callId = typeof first?.id === 'string' && first.id ? first.id : null;
    if (!callId) throw new ProviderError('unknown', false, 'no_call_id');
    return { callId };
  }

  // -- webhooks (signature is verified in ingress) ------------------------------------------

  verifyWebhook(): boolean {
    throw new Error('Verify X-Hub-Signature-256 in ingress (verifyMetaSignature).');
  }
  routeKeys(payload: unknown) {
    return routeMetaWebhook(payload);
  }
  parseWebhook(slice: unknown): NormalizedEvent[] {
    return parseMetaSlice(slice);
  }
}

function firstMessageId(r: Json): string {
  const id = (Array.isArray(r.messages) ? (r.messages[0] as Json | undefined)?.id : undefined) as
    string | undefined;
  if (!id) throw new ProviderError('unknown', false, 'no_message_id');
  return id;
}

/**
 * GET /{phone-number-id}/call_permissions → our state. Meta's docs name the expiry both
 * `expiration_time` and `expiration`; the action list says what we may do right now.
 */
export function parseCallPermissions(r: Json, now: Date = new Date()): CallPermissionState {
  const o = (v: unknown): Json | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
  const ts = (v: unknown): Date | null => {
    const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : null;
  };
  const p = o(r.permission);
  const raw = typeof p?.status === 'string' ? p.status.toLowerCase() : '';
  let status: CallPermissionState['status'] =
    raw === 'temporary' || raw === 'permanent' ? raw : 'no_permission';
  let expiresAt = status === 'temporary' ? ts(p?.expiration_time ?? p?.expiration) : null;
  if (expiresAt && expiresAt.getTime() <= now.getTime()) {
    status = 'no_permission';
    expiresAt = null;
  }
  const actions = Array.isArray(r.actions) ? r.actions.map(o) : [];
  const action = (name: string) => actions.find((a) => a?.action_name === name) ?? null;
  /** When the limit that is used up resets (the latest one, if several are full). */
  const resetsAt = (a: Json | null): Date | null => {
    const limits = Array.isArray(a?.limits) ? a.limits.map(o) : [];
    let best: Date | null = null;
    for (const l of limits) {
      const at = ts(l?.limit_expiration_time);
      const full =
        typeof l?.max_allowed === 'number' &&
        typeof l?.current_usage === 'number' &&
        l.current_usage >= l.max_allowed;
      if (at && (full || a?.can_perform_action === false) && (!best || at > best)) best = at;
    }
    return best;
  };
  const req = action('send_call_permission_request');
  const call = action('start_call');
  const can = (a: Json | null, fallback: boolean) =>
    typeof a?.can_perform_action === 'boolean' ? a.can_perform_action : fallback;
  return {
    status,
    expiresAt,
    canRequest: can(req, status !== 'permanent'),
    canCall: can(call, status !== 'no_permission') && status !== 'no_permission',
    requestLimitResetsAt: can(req, true) ? null : resetsAt(req),
    callLimitResetsAt: can(call, true) ? null : resetsAt(call),
  };
}

/** Meta's validation_errors array, kept short and readable. */
export function parseFlowErrors(raw: unknown): FlowValidationError[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 50).flatMap((e) => {
    if (!e || typeof e !== 'object') return [];
    const o = e as Record<string, unknown>;
    const message = [o.error, o.message].filter((x) => typeof x === 'string' && x).join(': ');
    if (!message) return [];
    const ptr = Array.isArray(o.pointers)
      ? (o.pointers[0] as { path?: unknown } | undefined)
      : undefined;
    return [
      {
        message: message.slice(0, 300),
        ...(typeof o.line_start === 'number' ? { line: o.line_start } : {}),
        ...(typeof o.column_start === 'number' ? { column: o.column_start } : {}),
        ...(typeof ptr?.path === 'string' ? { path: ptr.path.slice(0, 200) } : {}),
      },
    ];
  });
}
