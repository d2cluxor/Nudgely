import { metaErrorKind, metaGraphVersion } from '@nudgely/core';
import {
  ProviderError,
  type AdapterContext,
  type InstagramAccountInfo,
  type InstagramProvider,
  type InstagramSendRequest,
} from '@nudgely/core/ports';

/**
 * Instagram API with Instagram Login (graph.instagram.com, /me/messages) (checked 2 Jan 2027:
 * developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api).
 * The credential is the professional account's long-lived Instagram user token, so every call
 * goes to `/me/...`: no page or app ids needed. Private replies use `recipient.comment_id`.
 */
export interface MetaInstagramOptions {
  graphVersion?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

export class MetaInstagramProvider implements InstagramProvider {
  readonly id = 'meta_instagram' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;

  constructor(opts: MetaInstagramOptions = {}) {
    const version = metaGraphVersion(opts.graphVersion);
    this.#base = `${(opts.baseUrl ?? 'https://graph.instagram.com').replace(/\/+$/, '')}/${version}`;
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 15_000;
  }

  async #call(token: string, method: string, path: string, body?: Json): Promise<Json> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
    if (!res.ok || data.error) {
      const err = (data.error ?? {}) as { code?: number; error_subcode?: number };
      // 10 / 2534022: outside the allowed window; 551: the person cannot be messaged.
      if (err.code === 10 && err.error_subcode === 2534022)
        throw new ProviderError('outside_service_window', false, '10/2534022');
      if (err.code === 551) throw new ProviderError('invalid_recipient', false, '551');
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
  }

  #with<T>(ctx: AdapterContext, fn: (token: string) => Promise<T>): Promise<T> {
    return ctx.credentials.use((s) => fn(s.toString('utf8')));
  }

  async describeAccount(token: string): Promise<InstagramAccountInfo> {
    const d = await this.#call(token, 'GET', '/me?fields=user_id,username,name');
    const igUserId = String(d.user_id ?? d.id ?? '');
    if (!/^\d{5,30}$/.test(igUserId) || typeof d.username !== 'string')
      throw new ProviderError('bad_request', false, 'not_a_professional_account');
    return {
      igUserId,
      username: d.username,
      name: typeof d.name === 'string' && d.name ? d.name : null,
    };
  }

  async subscribe(ctx: AdapterContext): Promise<void> {
    await this.#with(ctx, (t) =>
      this.#call(
        t,
        'POST',
        '/me/subscribed_apps?subscribed_fields=messages,comments,messaging_postbacks,message_reactions,messaging_seen',
      ),
    );
  }

  async sendMessage(
    ctx: AdapterContext,
    req: InstagramSendRequest,
  ): Promise<{ providerMessageId: string }> {
    const recipient = req.to.startsWith('comment:')
      ? { comment_id: req.to.slice(8) }
      : { id: req.to };
    const message = req.button
      ? {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'button',
              text: req.text,
              buttons: [{ type: 'web_url', url: req.button.url, title: req.button.title }],
            },
          },
        }
      : { text: req.text };
    const d = await this.#with(ctx, (t) =>
      this.#call(t, 'POST', '/me/messages', {
        recipient,
        message,
        ...(req.humanAgent ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : {}),
      }),
    );
    const id = typeof d.message_id === 'string' ? d.message_id : '';
    if (!id) throw new ProviderError('unknown', false, 'no_message_id');
    return { providerMessageId: id };
  }

  async replyToComment(
    ctx: AdapterContext,
    commentId: string,
    text: string,
  ): Promise<{ commentId: string }> {
    const d = await this.#with(ctx, (t) =>
      this.#call(t, 'POST', `/${encodeURIComponent(commentId)}/replies`, { message: text }),
    );
    return { commentId: String(d.id ?? '') };
  }

  async getProfile(
    ctx: AdapterContext,
    igsid: string,
  ): Promise<{ name: string | null; username: string | null }> {
    const d = await this.#with(ctx, (t) =>
      this.#call(t, 'GET', `/${encodeURIComponent(igsid)}?fields=name,username`),
    );
    return {
      name: typeof d.name === 'string' && d.name ? d.name : null,
      username: typeof d.username === 'string' && d.username ? d.username : null,
    };
  }
}

/**
 * Test Instagram account: nothing leaves the process. Sends return fake ids and are kept in
 * `sent` (tests read them); people get made-up names. Ids ending in 0000 cannot be messaged.
 */
export class SandboxInstagramProvider implements InstagramProvider {
  readonly id = 'instagram_sandbox' as const;
  readonly sent: Array<InstagramSendRequest & { providerMessageId: string }> = [];
  readonly replies: Array<{ commentId: string; text: string }> = [];
  #n = 0;

  async describeAccount(): Promise<InstagramAccountInfo> {
    return { igUserId: '17841400000000001', username: 'test.brand', name: 'Test brand' };
  }
  async subscribe(): Promise<void> {}
  async sendMessage(
    _ctx: AdapterContext,
    req: InstagramSendRequest,
  ): Promise<{ providerMessageId: string }> {
    if (req.to.endsWith('0000')) throw new ProviderError('invalid_recipient', false, '551');
    const providerMessageId = `sandbox_ig_${Date.now().toString(36)}_${++this.#n}`;
    this.sent.push({ ...req, providerMessageId });
    if (this.sent.length > 200) this.sent.shift();
    return { providerMessageId };
  }
  async replyToComment(
    _ctx: AdapterContext,
    commentId: string,
    text: string,
  ): Promise<{ commentId: string }> {
    this.replies.push({ commentId, text });
    if (this.replies.length > 200) this.replies.shift();
    return { commentId: `sandbox_reply_${++this.#n}` };
  }
  async getProfile(
    _ctx: AdapterContext,
    igsid: string,
  ): Promise<{ name: string | null; username: string | null }> {
    const names = [
      'Aanya Kapoor',
      'Rohan Mehta',
      'Isha Reddy',
      'Kabir Singh',
      'Meera Iyer',
      'Arjun Nair',
    ];
    const n = names[Number(igsid.slice(-3)) % names.length]!;
    return { name: n, username: n.toLowerCase().replace(' ', '.') };
  }
}
