import 'server-only';
import {
  MOBILE_FILTERS,
  can,
  type MobileErrorBody,
  type MobileFilter,
  type WorkspaceRole,
} from '@nudgely/core';
import {
  InboxError,
  MobileError,
  TeamInboxError,
  addConversationNote,
  assignConversation,
  authenticateMobile,
  listInboxMembers,
  listSavedReplies,
  membershipBySlug,
  mobileBrands,
  mobileChat,
  mobileConversations,
  mobileHome,
  mobilePushOn,
  mobileUser,
  redeemMobilePairing,
  revokeMobileSession,
  sendAgentReply,
  setConversationClosed,
  setInboxAvailability,
  setMobilePush,
  type MobileActor,
  type MobilePrincipal,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { apiKeyPepper } from '@/lib/keys';
import { VERIFY_FIRST, needsVerification } from '@/lib/verification';

/**
 * The phone app's API (BUILD-PLAN C10): /api/mobile/*. Bearer device tokens from pairing; every
 * brand route checks the user's membership and role exactly as the web inbox does.
 */
type Ctx = { p: MobilePrincipal; q: URLSearchParams; body: Record<string, unknown> };
type BrandCtx = Ctx & { actor: MobileActor };
type Result = { status?: number; body: unknown };

const MAX_BODY = 64_000;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (status: number, code: MobileErrorBody['error']['code'], message: string) =>
  json(status, { error: { code, message } } satisfies MobileErrorBody);

class HttpError extends Error {
  constructor(
    public status: number,
    public code: MobileErrorBody['error']['code'],
    message: string,
  ) {
    super(message);
  }
}

async function me(p: MobilePrincipal) {
  const [user, brands] = await Promise.all([
    mobileUser(appPool(), p.userId),
    mobileBrands(appPool(), p.userId),
  ]);
  return {
    user: { id: user.id, name: user.name, email: user.email },
    brands: brands.map((b) => ({
      slug: b.slug,
      name: b.name,
      role: b.role,
      canReply: can(b.role as WorkspaceRole, 'inbox.reply'),
    })),
    session: { id: p.sessionId, device: p.device, expiresAt: p.expiresAt.toISOString() },
  };
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

const BRAND_ROUTES: Array<{
  method: string;
  path: RegExp;
  handler: (c: BrandCtx, m: RegExpExecArray) => Promise<Result>;
}> = [
  {
    method: 'GET',
    path: /^home$/,
    handler: async (c) => ({ body: await mobileHome(appPool(), c.actor) }),
  },
  {
    method: 'GET',
    path: /^conversations$/,
    handler: async (c) => {
      const f = c.q.get('filter') ?? 'mine';
      const filter: MobileFilter = (MOBILE_FILTERS as readonly string[]).includes(f)
        ? (f as MobileFilter)
        : 'mine';
      return {
        body: {
          conversations: await mobileConversations(
            appPool(),
            c.actor,
            filter,
            c.q.get('q') ?? undefined,
          ),
        },
      };
    },
  },
  {
    method: 'GET',
    path: /^conversations\/([0-9a-f-]{36})$/,
    handler: async (c, m) => ({
      body: await mobileChat(appPool(), c.actor, m[1]!, c.q.get('before')),
    }),
  },
  {
    method: 'POST',
    path: /^conversations\/([0-9a-f-]{36})\/reply$/,
    handler: async (c, m) => {
      const user = await mobileUser(appPool(), c.p.userId);
      if (needsVerification(user)) throw new HttpError(403, 'forbidden', VERIFY_FIRST);
      const r = await sendAgentReply(appPool(), c.actor, m[1]!, str(c.body.text));
      return { body: { ok: true, messageId: r.messageId } };
    },
  },
  {
    method: 'POST',
    path: /^conversations\/([0-9a-f-]{36})\/assign$/,
    handler: async (c, m) => {
      const u = c.body.userId;
      const userId = u === 'me' ? c.actor.userId : typeof u === 'string' ? u : null;
      await assignConversation(appPool(), c.actor, m[1]!, userId);
      return { body: { ok: true } };
    },
  },
  {
    method: 'POST',
    path: /^conversations\/([0-9a-f-]{36})\/close$/,
    handler: async (c, m) => {
      await setConversationClosed(appPool(), c.actor, m[1]!, c.body.closed !== false);
      return { body: { ok: true } };
    },
  },
  {
    method: 'POST',
    path: /^conversations\/([0-9a-f-]{36})\/notes$/,
    handler: async (c, m) => {
      await addConversationNote(appPool(), c.actor, m[1]!, str(c.body.text));
      return { body: { ok: true } };
    },
  },
  {
    method: 'GET',
    path: /^saved-replies$/,
    handler: async (c) => ({
      body: {
        replies: (await listSavedReplies(appPool(), c.actor)).map((r) => ({
          id: r.id,
          title: r.title,
          body: r.body,
        })),
      },
    }),
  },
  {
    method: 'GET',
    path: /^members$/,
    handler: async (c) => ({
      body: {
        members: (await listInboxMembers(appPool(), c.actor)).map((m) => ({
          userId: m.userId,
          name: m.name,
          available: m.available,
        })),
      },
    }),
  },
  {
    method: 'POST',
    path: /^availability$/,
    handler: async (c) => {
      await setInboxAvailability(appPool(), c.actor, c.body.available !== false);
      return { body: { ok: true } };
    },
  },
  {
    method: 'GET',
    path: /^push$/,
    handler: async (c) => ({ body: { on: await mobilePushOn(appPool(), c.actor, c.p.sessionId) } }),
  },
  {
    method: 'PUT',
    path: /^push$/,
    handler: async (c) => {
      await setMobilePush(appPool(), c.actor, c.p.sessionId, str(c.body.token));
      return { body: { ok: true } };
    },
  },
  {
    method: 'DELETE',
    path: /^push$/,
    handler: async (c) => {
      await setMobilePush(appPool(), c.actor, c.p.sessionId, null);
      return { body: { ok: true } };
    },
  },
];

/**
 * The caller's address for pairing limits. Behind our nginx (deploy/nginx) the last
 * X-Forwarded-For entry is the one nginx added; MOBILE_CLIENT_IP_HEADER names a header set by
 * another trusted proxy (for example cf-connecting-ip). Limits are also kept for all callers together.
 */
function clientIp(req: Request): string {
  const named = process.env.MOBILE_CLIENT_IP_HEADER;
  if (named) return (req.headers.get(named) ?? '').trim().slice(0, 64) || 'unknown';
  const xff = (req.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return (xff[xff.length - 1] ?? req.headers.get('x-real-ip') ?? 'unknown').slice(0, 64);
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (req.method === 'GET' || req.method === 'DELETE') return {};
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY) throw new HttpError(413, 'invalid', 'Request too large.');
  // Read with a byte cap (the length header can be missing or wrong).
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'invalid', 'Request too large.');
      }
      chunks.push(value);
    }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, 'invalid', 'Send a JSON object.');
}

function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) return fail(err.status, err.code, err.message);
  if (err instanceof MobileError) {
    const status = {
      unauthorized: 401,
      invalid: 400,
      not_found: 404,
      forbidden: 403,
      rate_limited: 429,
    }[err.code];
    return fail(status, err.code, err.message);
  }
  if (err instanceof InboxError || err instanceof TeamInboxError) {
    if (err.code === 'not_found') return fail(404, 'not_found', err.message);
    if (err.code === 'invalid') return fail(400, 'invalid', err.message);
    return fail(409, 'conflict', err.message); // window closed, opted out, taken
  }
  if (err instanceof Error && err.name === 'ForbiddenError')
    return fail(403, 'forbidden', 'Your role cannot do this.');
  console.error('mobile api error', err);
  return fail(500, 'server_error', 'Something went wrong. Try again.');
}

export async function handleMobile(req: Request, parts: string[]): Promise<Response> {
  const path = parts.join('/');
  const url = new URL(req.url);
  try {
    const body = await readBody(req);
    if (path === 'pair' && req.method === 'POST') {
      const { token, principal } = await redeemMobilePairing(
        appPool(),
        apiKeyPepper(),
        body,
        clientIp(req),
      );
      return json(200, { token, ...(await me(principal)) });
    }
    const p = await authenticateMobile(appPool(), apiKeyPepper(), req.headers.get('authorization'));
    const ctx: Ctx = { p, q: url.searchParams, body };
    if (path === 'me' && req.method === 'GET') return json(200, await me(p));
    if (path === 'session' && req.method === 'DELETE') {
      await revokeMobileSession(appPool(), p.userId, p.sessionId);
      return json(200, { ok: true });
    }
    const bm = /^w\/([a-z0-9-]{1,63})\/(.+)$/.exec(path);
    if (bm) {
      const membership = await membershipBySlug(appPool(), p.userId, bm[1]!);
      if (!membership)
        return fail(404, 'not_found', 'Brand not found, or you are no longer a member.');
      const actor: MobileActor = {
        workspaceId: membership.workspaceId,
        userId: p.userId,
        role: membership.role,
      };
      for (const r of BRAND_ROUTES) {
        if (r.method !== req.method) continue;
        const m = r.path.exec(bm[2]!);
        if (m) {
          const res = await r.handler({ ...ctx, actor }, m);
          return json(res.status ?? 200, res.body);
        }
      }
    }
    return fail(404, 'not_found', 'Unknown address.');
  } catch (err) {
    return errorResponse(err);
  }
}
