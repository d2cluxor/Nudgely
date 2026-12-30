import { ProviderError, type ReviewsPublisher } from '@nudgely/core/ports';
import { SandboxJudgeMe } from './sandbox-subscriptions';

/**
 * Judge.me public API (BUILD-PLAN G8) with the brand's private API token.
 *
 * - Check: `GET /api/v1/shops/info?shop_domain=…&api_token=…`.
 * - Create: `POST /api/v1/reviews?shop_domain=…&api_token=…` with the body from judgeMePayload().
 *   Judge.me takes the token as a query parameter; it is never logged here.
 * - Reviews made through the API cannot be marked verified or deleted through the API, and there
 *   is no idempotency key: the caller dedupes by order line and only retries network failures.
 */
export interface JudgeMeOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class JudgeMeClient implements ReviewsPublisher {
  readonly provider = 'judgeme' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: JudgeMeOptions = {}) {
    this.#base = (opts.baseUrl || 'https://judge.me').replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async #call(method: 'GET' | 'POST', path: string, query: Record<string, string>, body?: unknown) {
    const qs = new URLSearchParams(query).toString();
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/api/v1${path}?${qs}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (res.ok) return data;
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, 'judgeme_401');
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'judgeme_429', 10_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `judgeme_${res.status}`);
    const msg =
      typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : '';
    throw new ProviderError('bad_request', false, msg.slice(0, 160) || `judgeme_${res.status}`);
  }

  async verifyToken(input: { shopDomain: string; apiToken: string }): Promise<void> {
    await this.#call('GET', '/shops/info', {
      shop_domain: input.shopDomain,
      api_token: input.apiToken,
    });
  }

  async createReview(input: {
    apiToken: string;
    payload: Record<string, unknown>;
  }): Promise<{ id: string | null }> {
    const shop = String(input.payload.shop_domain ?? '');
    const d = await this.#call(
      'POST',
      '/reviews',
      { shop_domain: shop, api_token: input.apiToken },
      input.payload,
    );
    const review = (d.review ?? {}) as Record<string, unknown>;
    const id = review.id ?? d.id;
    return { id: typeof id === 'number' || typeof id === 'string' ? String(id) : null };
  }
}

/** The real client when JUDGEME_SANDBOX is not set and we are not in a test run. */
export function reviewsPublisher(): ReviewsPublisher {
  if (process.env.JUDGEME_SANDBOX === '1' || process.env.NODE_ENV === 'test')
    return new SandboxJudgeMe();
  return new JudgeMeClient({ baseUrl: process.env.JUDGEME_BASE_URL || undefined });
}
