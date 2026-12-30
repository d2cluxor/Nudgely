import { randomBytes } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { ApiError, MCP_MAX_BODY } from '@nudgely/core';
import type { ApiPrincipal } from '@nudgely/db';
import { createNudgelyMcpServer, type McpBackend } from './server';

/**
 * /mcp: the MCP Streamable HTTP transport, stateless (a fresh server per request, JSON answers,
 * no session id). That suits several web processes behind a load balancer, and every request is
 * authenticated on its own. GET (a server-to-client event stream) and DELETE (end a session) are
 * not offered: 405, as the spec allows for stateless servers.
 */
export interface McpDeps {
  /** Bearer API key → principal; throws ApiError 401 when not valid. */
  authenticate(authorization: string | null, ip: string | null): Promise<ApiPrincipal>;
  /** Per-key MCP limit and the brand's API limit; throws ApiError 429 (with `rate`) when spent. */
  rateLimit(p: ApiPrincipal): Promise<{ limit: number; remaining: number; resetSeconds: number }>;
  backend: McpBackend;
  clientIp(headers: Headers): string | null;
}

export const MCP_CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers':
    'mcp-session-id, www-authenticate, ratelimit-limit, ratelimit-remaining, ratelimit-reset, retry-after',
  'access-control-max-age': '600',
};

function rpcError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...MCP_CORS,
      ...headers,
    },
  });
}

export async function handleMcp(req: Request, deps: McpDeps): Promise<Response> {
  const rid = `mcp_${randomBytes(9).toString('base64url')}`;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS });
  if (req.method !== 'POST')
    return rpcError(
      405,
      -32000,
      'This MCP server is stateless: send JSON-RPC requests with POST.',
      { allow: 'POST, OPTIONS' },
    );

  let p: ApiPrincipal;
  try {
    p = await deps.authenticate(req.headers.get('authorization'), deps.clientIp(req.headers));
  } catch (err) {
    if (err instanceof ApiError && err.status === 401)
      return rpcError(
        401,
        -32001,
        'Send a Nudgely API key as “Authorization: Bearer pk_live_…” (Settings → Developer).',
        {
          'www-authenticate': 'Bearer realm="nudgely", error="invalid_token"',
        },
      );
    throw err;
  }

  let rate: { limit: number; remaining: number; resetSeconds: number };
  try {
    rate = await deps.rateLimit(p);
  } catch (err) {
    const r = (err as { rate?: { limit: number; resetSeconds: number } }).rate;
    if (err instanceof ApiError && err.status === 429)
      return rpcError(429, -32002, err.message, {
        'retry-after': String(r?.resetSeconds ?? 60),
        ...(r
          ? {
              'ratelimit-limit': String(r.limit),
              'ratelimit-remaining': '0',
              'ratelimit-reset': String(r.resetSeconds),
            }
          : {}),
      });
    throw err;
  }

  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MCP_MAX_BODY) return rpcError(413, -32600, 'The request is too large.');

  const server = createNudgelyMcpServer(p, deps.backend, rid);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MCP_MAX_BODY,
  });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(req, {
      authInfo: {
        token: p.prefix,
        clientId: p.apiKeyId,
        scopes: p.scopes,
        extra: { workspaceId: p.workspaceId, environment: p.environment },
      },
    });
    // JSON mode: the answer is complete, so the per-request server can go.
    const body = res.body ? await res.text() : null;
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(MCP_CORS)) headers.set(k, v);
    headers.set('cache-control', 'no-store');
    headers.set('x-request-id', rid);
    headers.set('ratelimit-limit', String(rate.limit));
    headers.set('ratelimit-remaining', String(rate.remaining));
    headers.set('ratelimit-reset', String(rate.resetSeconds));
    return new Response(body, { status: res.status, headers });
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
