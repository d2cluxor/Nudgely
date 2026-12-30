import { ApiError, MCP_RATE_LIMIT, oauthUrls, parseOAuthBearer } from '@nudgely/core';
import {
  apiAnalyticsSummary,
  apiCampaignAnalytics,
  apiCreateCampaign,
  apiCreateSegment,
  apiListJourneys,
  apiListSegments,
  apiListTemplates,
  apiRequestCampaignApproval,
  authenticateApiKey,
  consumeMcpRateLimit,
  consumeRateLimit,
  mcpContactSummary,
  mcpFindContacts,
  mcpInboxRecent,
  verifyOAuthAccessToken,
  type Pool,
} from '@nudgely/db';
import type { McpDeps } from './handler';
import type { McpBackend } from './server';

/**
 * The real data and auth behind /mcp, built from a pool (index.ts passes the app's pool; the
 * end-to-end OAuth test passes the test database's). Kept free of 'server-only' for that test.
 */
export function createMcpBackend(pool: () => Pool): McpBackend {
  return {
    findContacts: (p, rid, q) => mcpFindContacts(pool(), p, rid, q),
    contactSummary: (p, rid, id) => mcpContactSummary(pool(), p, rid, id),
    listSegments: (p, rid, limit) => apiListSegments(pool(), p, rid, { limit }),
    createSegment: (p, rid, body) => apiCreateSegment(pool(), p, rid, body),
    listTemplates: (p, rid, q) =>
      apiListTemplates(pool(), p, rid, {
        limit: q.limit,
        status: q.approvedOnly ? 'approved' : null,
      }),
    draftCampaign: (p, rid, body) => apiCreateCampaign(pool(), p, rid, body),
    submitForApproval: (p, rid, id, body) => apiRequestCampaignApproval(pool(), p, rid, id, body),
    campaignResults: (p, rid, id) => apiCampaignAnalytics(pool(), p, rid, id),
    analyticsSummary: (p, rid, q) => apiAnalyticsSummary(pool(), p, rid, q),
    listJourneys: (p, rid, limit) => apiListJourneys(pool(), p, rid, { limit }),
    inboxRecent: (p, rid, q) => mcpInboxRecent(pool(), p, rid, q),
  };
}

export function createMcpDeps(o: {
  pool: () => Pool;
  apiKeyPepper: () => Buffer;
  baseUrl: () => string;
  clientIp: (headers: Headers) => string | null;
}): McpDeps {
  return {
    // OAuth access tokens (nma_…, from connectors that signed in) or API keys (pk_live_…).
    // OAuth tokens must have been issued for this server (RFC 8707 audience).
    authenticate: (authorization, ip) =>
      parseOAuthBearer(authorization)
        ? verifyOAuthAccessToken(o.pool(), authorization, {
            resource: oauthUrls(o.baseUrl()).resource,
          })
        : authenticateApiKey(o.pool(), o.apiKeyPepper(), authorization, ip),
    get baseUrl() {
      return o.baseUrl();
    },
    async rateLimit(p) {
      const limit = MCP_RATE_LIMIT.limit;
      const k = await consumeMcpRateLimit(o.pool(), p);
      if (!k.allowed)
        throw Object.assign(
          new ApiError(
            'rate_limited',
            'rate_limited',
            `Too many MCP calls with this ${p.oauthGrantId ? 'connection' : 'key'}: ${limit} a minute. Try again in ${k.resetSeconds} s.`,
          ),
          { rate: { limit, remaining: 0, resetSeconds: k.resetSeconds } },
        );
      // The brand's REST API budget is shared with MCP (throws 429 with `rate` when spent).
      const w = await consumeRateLimit(o.pool(), p);
      return k.remaining < w.remaining
        ? { limit, remaining: k.remaining, resetSeconds: k.resetSeconds }
        : w;
    },
    backend: createMcpBackend(o.pool),
    clientIp: o.clientIp,
  };
}
