import 'server-only';
import { ApiError } from '@nudgely/core';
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
} from '@nudgely/db';
import { clientIp } from '@/lib/client-ip';
import { appPool } from '@/lib/db';
import { apiKeyPepper } from '@/lib/keys';
import type { McpDeps } from './handler';
import type { McpBackend } from './server';

/** The real data behind the MCP tools: API v1 and MCP functions in @nudgely/db. */
export const mcpBackend: McpBackend = {
  findContacts: (p, rid, q) => mcpFindContacts(appPool(), p, rid, q),
  contactSummary: (p, rid, id) => mcpContactSummary(appPool(), p, rid, id),
  listSegments: (p, rid, limit) => apiListSegments(appPool(), p, rid, { limit }),
  createSegment: (p, rid, body) => apiCreateSegment(appPool(), p, rid, body),
  listTemplates: (p, rid, q) =>
    apiListTemplates(appPool(), p, rid, {
      limit: q.limit,
      status: q.approvedOnly ? 'approved' : null,
    }),
  draftCampaign: (p, rid, body) => apiCreateCampaign(appPool(), p, rid, body),
  submitForApproval: (p, rid, id, body) => apiRequestCampaignApproval(appPool(), p, rid, id, body),
  campaignResults: (p, rid, id) => apiCampaignAnalytics(appPool(), p, rid, id),
  analyticsSummary: (p, rid, q) => apiAnalyticsSummary(appPool(), p, rid, q),
  listJourneys: (p, rid, limit) => apiListJourneys(appPool(), p, rid, { limit }),
  inboxRecent: (p, rid, q) => mcpInboxRecent(appPool(), p, rid, q),
};

export const mcpDeps: McpDeps = {
  authenticate: (authorization, ip) =>
    authenticateApiKey(appPool(), apiKeyPepper(), authorization, ip),
  async rateLimit(p) {
    const k = await consumeMcpRateLimit(appPool(), p);
    if (!k.allowed)
      throw Object.assign(
        new ApiError(
          'rate_limited',
          'rate_limited',
          `Too many MCP calls with this key: 60 a minute. Try again in ${k.resetSeconds} s.`,
        ),
        { rate: { limit: 60, remaining: 0, resetSeconds: k.resetSeconds } },
      );
    // The brand's REST API budget is shared with MCP (throws 429 with `rate` when spent).
    const w = await consumeRateLimit(appPool(), p);
    return k.remaining < w.remaining
      ? { limit: 60, remaining: k.remaining, resetSeconds: k.resetSeconds }
      : w;
  },
  backend: mcpBackend,
  clientIp,
};
