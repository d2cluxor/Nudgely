import 'server-only';
import { randomBytes } from 'node:crypto';
import { ApiError, pageLimit } from '@nudgely/core';
import { whatsAppProviderFor } from '@nudgely/adapters';
import {
  apiAnalyticsSummary,
  apiCampaignAnalytics,
  apiCancelCampaign,
  apiCreateCampaign,
  apiCreateJourney,
  apiCreateSegment,
  apiCreateTemplate,
  apiGetCampaign,
  apiScheduleCampaign,
  apiSegmentCount,
  apiSetJourneyStatus,
  apiSubmitTemplate,
  apiContactConsents,
  apiCreateProductAlert,
  apiGetContact,
  apiGetMessage,
  apiGetOrder,
  apiGetTemplate,
  apiListCampaigns,
  apiListContacts,
  apiListJourneys,
  apiListMessages,
  apiListOrders,
  apiListProducts,
  apiListSegments,
  apiListTemplates,
  apiRecordConsent,
  apiRecordEvents,
  apiSendMessage,
  apiUpdateContact,
  apiUpsertContact,
  apiWorkspace,
  authenticateApiKey,
  consumeRateLimit,
  requestHash,
  withIdempotency,
  type ApiPrincipal,
  type RateState,
} from '@nudgely/db';
import { clientIp } from '@/lib/client-ip';
import { appPool } from '@/lib/db';
import { apiKeyPepper, identityHasher } from '@/lib/keys';
import { accountContext } from '@/lib/whatsapp';

/** The public REST API v1 (BUILD-PLAN B5, doc 06): auth, rate limit, idempotency, routing. */
type Ctx = { p: ApiPrincipal; rid: string; q: URLSearchParams; body: unknown };
type Result = { status?: number; body: unknown };
type Handler = (c: Ctx, params: string[]) => Promise<Result>;

const MAX_BODY = 1_000_000;
/** POSTs that must carry an Idempotency-Key (doc 06 §5.2). */
const KEY_REQUIRED = new Set(['POST /messages', 'POST /events']);

const list =
  (fn: (c: Ctx, limit: number) => Promise<unknown>): Handler =>
  async (c) => ({ body: await fn(c, pageLimit(c.q.get('limit'))) });

const ROUTES: Array<{ method: string; path: string; handler: Handler }> = [
  {
    method: 'GET',
    path: '/workspace',
    handler: async (c) => ({ body: await apiWorkspace(appPool(), c.p, c.rid) }),
  },
  {
    method: 'GET',
    path: '/contacts',
    handler: list((c, limit) =>
      apiListContacts(appPool(), c.p, c.rid, {
        limit,
        cursor: c.q.get('cursor'),
        phone: c.q.get('phone'),
        email: c.q.get('email'),
        tag: c.q.get('tag'),
        updatedAfter: c.q.get('updated_after'),
      }),
    ),
  },
  {
    method: 'POST',
    path: '/contacts',
    handler: async (c) => apiUpsertContact(appPool(), identityHasher(), c.p, c.rid, c.body),
  },
  {
    method: 'GET',
    path: '/contacts/:id',
    handler: async (c, [id]) => ({ body: await apiGetContact(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'PATCH',
    path: '/contacts/:id',
    handler: async (c, [id]) => ({
      body: await apiUpdateContact(appPool(), c.p, c.rid, id!, c.body),
    }),
  },
  {
    method: 'GET',
    path: '/contacts/:id/consents',
    handler: async (c, [id]) => ({ body: await apiContactConsents(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'POST',
    path: '/contacts/:id/consents',
    handler: async (c, [id]) => apiRecordConsent(appPool(), c.p, c.rid, id!, c.body),
  },
  {
    method: 'POST',
    path: '/messages',
    handler: async (c) => apiSendMessage(appPool(), identityHasher(), c.p, c.rid, c.body),
  },
  {
    method: 'GET',
    path: '/messages',
    handler: list((c, limit) =>
      apiListMessages(appPool(), c.p, c.rid, {
        limit,
        cursor: c.q.get('cursor'),
        contactId: c.q.get('contact_id'),
        status: c.q.get('status'),
        createdAfter: c.q.get('created_after'),
      }),
    ),
  },
  {
    method: 'GET',
    path: '/messages/:id',
    handler: async (c, [id]) => ({ body: await apiGetMessage(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'GET',
    path: '/templates',
    handler: list((c, limit) =>
      apiListTemplates(appPool(), c.p, c.rid, {
        limit,
        cursor: c.q.get('cursor'),
        status: c.q.get('status'),
      }),
    ),
  },
  {
    method: 'GET',
    path: '/templates/:id',
    handler: async (c, [id]) => ({ body: await apiGetTemplate(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'POST',
    path: '/templates',
    handler: async (c) => apiCreateTemplate(appPool(), c.p, c.rid, c.body),
  },
  {
    method: 'POST',
    path: '/templates/:id/submit',
    handler: async (c, [id]) =>
      apiSubmitTemplate(
        appPool(),
        c.p,
        c.rid,
        id!,
        c.body,
        (account) => async (input) =>
          whatsAppProviderFor(account.provider).submitTemplate(
            await accountContext(c.p.workspaceId, account),
            input,
          ),
      ),
  },
  {
    method: 'POST',
    path: '/events',
    handler: async (c) => ({
      status: 202,
      body: await apiRecordEvents(appPool(), identityHasher(), c.p, c.rid, c.body),
    }),
  },
  {
    method: 'GET',
    path: '/orders',
    handler: list((c, limit) =>
      apiListOrders(appPool(), c.p, c.rid, {
        limit,
        cursor: c.q.get('cursor'),
        contactId: c.q.get('contact_id'),
        codStatus: c.q.get('cod_status'),
      }),
    ),
  },
  {
    method: 'GET',
    path: '/orders/:id',
    handler: async (c, [id]) => ({ body: await apiGetOrder(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'POST',
    path: '/product-alerts',
    handler: async (c) => apiCreateProductAlert(appPool(), identityHasher(), c.p, c.rid, c.body),
  },
  {
    method: 'GET',
    path: '/products',
    handler: list((c, limit) =>
      apiListProducts(appPool(), c.p, c.rid, { limit, cursor: c.q.get('cursor') }),
    ),
  },
  {
    method: 'GET',
    path: '/campaigns',
    handler: list((c, limit) =>
      apiListCampaigns(appPool(), c.p, c.rid, { limit, cursor: c.q.get('cursor') }),
    ),
  },
  {
    method: 'POST',
    path: '/campaigns',
    handler: async (c) => apiCreateCampaign(appPool(), c.p, c.rid, c.body),
  },
  {
    method: 'GET',
    path: '/campaigns/:id',
    handler: async (c, [id]) => ({ body: await apiGetCampaign(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'POST',
    path: '/campaigns/:id/schedule',
    handler: async (c, [id]) => apiScheduleCampaign(appPool(), c.p, c.rid, id!, c.body),
  },
  {
    method: 'POST',
    path: '/campaigns/:id/cancel',
    handler: async (c, [id]) => apiCancelCampaign(appPool(), c.p, c.rid, id!),
  },
  {
    method: 'GET',
    path: '/segments',
    handler: list((c, limit) =>
      apiListSegments(appPool(), c.p, c.rid, { limit, cursor: c.q.get('cursor') }),
    ),
  },
  {
    method: 'POST',
    path: '/segments',
    handler: async (c) => apiCreateSegment(appPool(), c.p, c.rid, c.body),
  },
  {
    method: 'GET',
    path: '/segments/:id/count',
    handler: async (c, [id]) => ({ body: await apiSegmentCount(appPool(), c.p, c.rid, id!) }),
  },
  {
    method: 'GET',
    path: '/journeys',
    handler: list((c, limit) =>
      apiListJourneys(appPool(), c.p, c.rid, { limit, cursor: c.q.get('cursor') }),
    ),
  },
  {
    method: 'POST',
    path: '/journeys',
    handler: async (c) => apiCreateJourney(appPool(), c.p, c.rid, c.body),
  },
  {
    method: 'POST',
    path: '/journeys/:id/activate',
    handler: async (c, [id]) => apiSetJourneyStatus(appPool(), c.p, c.rid, id!, 'active'),
  },
  {
    method: 'POST',
    path: '/journeys/:id/pause',
    handler: async (c, [id]) => apiSetJourneyStatus(appPool(), c.p, c.rid, id!, 'paused'),
  },
  {
    method: 'GET',
    path: '/analytics/summary',
    handler: async (c) => ({
      body: await apiAnalyticsSummary(appPool(), c.p, c.rid, {
        from: c.q.get('from'),
        to: c.q.get('to'),
      }),
    }),
  },
  {
    method: 'GET',
    path: '/analytics/campaigns/:id',
    handler: async (c, [id]) => ({ body: await apiCampaignAnalytics(appPool(), c.p, c.rid, id!) }),
  },
];

function match(
  method: string,
  path: string,
): { handler: Handler; params: string[]; route: string } | 'method' | null {
  const segs = path.split('/').filter(Boolean);
  let methodMismatch = false;
  for (const r of ROUTES) {
    const want = r.path.split('/').filter(Boolean);
    if (want.length !== segs.length) continue;
    const params: string[] = [];
    if (
      !want.every((w, i) =>
        w.startsWith(':') ? (params.push(decodeURIComponent(segs[i]!)), true) : w === segs[i],
      )
    )
      continue;
    if (r.method !== method) {
      methodMismatch = true;
      continue;
    }
    return { handler: r.handler, params, route: `${r.method} ${r.path}` };
  }
  return methodMismatch ? 'method' : null;
}

function json(status: number, body: unknown, headers: Record<string, string>) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

function rateHeaders(r: RateState | null): Record<string, string> {
  return r
    ? {
        'ratelimit-limit': String(r.limit),
        'ratelimit-remaining': String(r.remaining),
        'ratelimit-reset': String(r.resetSeconds),
      }
    : {};
}

export async function handleApi(req: Request, pathParts: string[]): Promise<Response> {
  const rid = `req_${randomBytes(9).toString('base64url')}`;
  const base = { 'x-request-id': rid };
  let rate: RateState | null = null;
  try {
    const path = `/${pathParts.join('/')}`;
    const m = match(req.method, path);
    if (m === null)
      throw new ApiError(
        'not_found',
        'route_not_found',
        `No endpoint ${req.method} /v1${path}. See /v1/openapi.json.`,
      );
    if (m === 'method')
      throw new ApiError(
        'invalid_request',
        'method_not_allowed',
        `${req.method} is not allowed on /v1${path}.`,
      );
    const ip = clientIp(req.headers);
    const p = await authenticateApiKey(
      appPool(),
      apiKeyPepper(),
      req.headers.get('authorization'),
      ip,
    );
    try {
      rate = await consumeRateLimit(appPool(), p);
    } catch (err) {
      const r = (err as { rate?: RateState }).rate;
      if (r)
        return json(429, (err as ApiError).body(rid), {
          ...base,
          ...rateHeaders(r),
          'retry-after': String(r.resetSeconds),
        });
      throw err;
    }
    let raw = '';
    let body: unknown = undefined;
    if (req.method === 'POST' || req.method === 'PATCH') {
      raw = await req.text();
      // An empty body (e.g. POST /campaigns/{id}/cancel) needs no Content-Type.
      if (raw && !(req.headers.get('content-type') ?? '').includes('application/json'))
        throw new ApiError(
          'invalid_request',
          'unsupported_media_type',
          'Send the body as JSON with “Content-Type: application/json”.',
        );
      if (raw.length > MAX_BODY)
        throw new ApiError('invalid_request', 'body_too_large', 'The body is larger than 1 MB.');
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        throw new ApiError('invalid_request', 'invalid_json', 'The body is not valid JSON.');
      }
    }
    const ctx: Ctx = { p, rid, q: new URL(req.url).searchParams, body };
    const idemKey = req.headers.get('idempotency-key');
    const run = async () => {
      const r = await m.handler(ctx, m.params);
      return { status: r.status ?? 200, body: r.body };
    };
    const routeKey = m.route.replace(/\/:id.*/, '');
    if (req.method === 'POST' || req.method === 'PATCH') {
      if (!idemKey && KEY_REQUIRED.has(routeKey))
        throw new ApiError(
          'invalid_request',
          'idempotency_key_required',
          'This endpoint needs an Idempotency-Key header (a UUID per request), so a retry never sends twice.',
          { param: 'Idempotency-Key' },
        );
      if (idemKey) {
        const res = await withIdempotency(
          appPool(),
          p,
          idemKey,
          requestHash(req.method, path, raw),
          run,
        );
        return json(res.status, res.body, {
          ...base,
          ...rateHeaders(rate),
          ...(res.replayed ? { 'idempotent-replayed': 'true' } : {}),
        });
      }
    }
    const res = await run();
    return json(res.status, res.body, { ...base, ...rateHeaders(rate) });
  } catch (err) {
    if (err instanceof ApiError)
      return json(err.status, err.body(rid), { ...base, ...rateHeaders(rate) });
    console.error('api error', rid, err);
    return json(
      500,
      new ApiError(
        'api_error',
        'internal_error',
        'Something went wrong on our side. It is safe to retry with the same Idempotency-Key.',
      ).body(rid),
      base,
    );
  }
}
