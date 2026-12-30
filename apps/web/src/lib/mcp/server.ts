import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ApiError,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  mcpMissingScopes,
  mcpTool,
  mcpToolsFor,
  type McpToolInfo,
} from '@nudgely/core';
import type { ApiPrincipal } from '@nudgely/db';

/**
 * The Nudgely MCP server (A3), built per request (stateless) for one API key or OAuth connection.
 * Only the tools its scopes allow are listed. No tool sends: draft_campaign makes a draft, and
 * submit_campaign_for_approval puts it in the approval queue for a person to approve in Nudgely.
 *
 * The data calls go through `McpBackend` (the API v1 and MCP functions in @nudgely/db), so tests
 * can run the real server with the SDK client in-process and a fake backend.
 */
type Json = Record<string, unknown>;

export interface McpBackend {
  findContacts(
    p: ApiPrincipal,
    rid: string,
    q: { query?: string; tag?: string; limit?: number },
  ): Promise<unknown>;
  contactSummary(p: ApiPrincipal, rid: string, id: string): Promise<unknown>;
  listSegments(p: ApiPrincipal, rid: string, limit: number): Promise<unknown>;
  createSegment(
    p: ApiPrincipal,
    rid: string,
    body: Json,
  ): Promise<{ status: number; body: unknown }>;
  listTemplates(
    p: ApiPrincipal,
    rid: string,
    q: { approvedOnly: boolean; limit: number },
  ): Promise<unknown>;
  draftCampaign(
    p: ApiPrincipal,
    rid: string,
    body: Json,
  ): Promise<{ status: number; body: unknown }>;
  submitForApproval(
    p: ApiPrincipal,
    rid: string,
    id: string,
    body: Json,
  ): Promise<{ status: number; body: unknown }>;
  campaignResults(p: ApiPrincipal, rid: string, id: string): Promise<unknown>;
  analyticsSummary(
    p: ApiPrincipal,
    rid: string,
    q: { from?: string; to?: string },
  ): Promise<unknown>;
  listJourneys(p: ApiPrincipal, rid: string, limit: number): Promise<unknown>;
  inboxRecent(
    p: ApiPrincipal,
    rid: string,
    q: { limit?: number; waitingOnly?: boolean },
  ): Promise<unknown>;
}

const uuid = () => z.uuid({ error: 'Must be an id (UUID) from another Nudgely tool.' });
const limit = (max: number, dflt: number) =>
  z.number().int().min(1).max(max).default(dflt).describe(`How many (1–${max}, default ${dflt}).`);
const day = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}$|^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/,
    'Use YYYY-MM-DD or an ISO 8601 time.',
  );

const segmentRule = z
  .object({
    field: z
      .string()
      .min(1)
      .max(40)
      .describe(
        'e.g. tag, consent, last_order_at, total_orders, total_spent, city, source, rfm_segment, churn_risk',
      ),
    op: z
      .string()
      .min(1)
      .max(30)
      .describe('e.g. has, not_has, is, is_not, within_days, before_days, gte, lte'),
    value: z.union([z.string().max(100), z.number(), z.boolean()]).optional(),
    channel: z.string().max(20).optional(),
    purpose: z.string().max(20).optional(),
  })
  .passthrough();

function ok(data: unknown): CallToolResult {
  const structured =
    data && typeof data === 'object' && !Array.isArray(data) ? (data as Json) : { result: data };
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: structured,
  };
}

function fail(message: string, extra: Json = {}): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message, ...extra },
  };
}

/** Turns API errors into a tool error the assistant can read and act on; anything else is ours. */
function toolError(err: unknown, rid: string): CallToolResult {
  if (err instanceof ApiError) return fail(err.message, { code: err.code, ...err.extra });
  console.error('mcp tool error', rid, err);
  return fail(`Something went wrong on Nudgely’s side (request ${rid}). Try again in a minute.`);
}

/** The template body text (from Meta-style components) for listing. */
function bodyText(components: unknown): string | null {
  if (!Array.isArray(components)) return null;
  const b = components.find(
    (c) => c && typeof c === 'object' && String((c as Json).type).toLowerCase() === 'body',
  ) as Json | undefined;
  return typeof b?.text === 'string' ? b.text : null;
}

export function createNudgelyMcpServer(
  principal: ApiPrincipal,
  backend: McpBackend,
  rid: string,
): McpServer {
  const p: ApiPrincipal = { ...principal, via: 'mcp' };
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION, title: 'Nudgely' },
    {
      instructions:
        'Nudgely is a WhatsApp, email and SMS marketing tool for Shopify brands in India. Use these tools to look up contacts, segments, templates, campaigns, journeys, analytics and the inbox. You cannot send messages. To run a campaign: list_segments (or create_segment), list_templates (approved only), draft_campaign, then submit_campaign_for_approval; a person approves it in Nudgely before anything is sent. Personal data may be masked depending on the key.',
    },
  );
  const allowed = new Set(mcpToolsFor(p.scopes).map((t) => t.name));

  function register<S extends z.ZodRawShape>(
    name: string,
    inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) {
    const info = mcpTool(name) as McpToolInfo;
    if (!allowed.has(name)) return;
    server.registerTool(
      name,
      {
        title: info.title,
        description: info.description,
        inputSchema,
        annotations: {
          title: info.title,
          readOnlyHint: info.readOnly,
          destructiveHint: info.destructive,
          idempotentHint: info.idempotent,
          openWorldHint: false,
        },
      },
      (async (args: z.infer<z.ZodObject<S>>) => {
        // Checked again at call time: the key's scopes are the source of truth.
        const missing = mcpMissingScopes(p.scopes, info);
        if (missing.length)
          return fail(
            `This ${p.oauthGrantId ? 'connection' : 'API key'} needs the “${missing.join('”, “')}” permission.`,
            {
              code: 'insufficient_scope',
            },
          );
        try {
          return ok(await run(args));
        } catch (err) {
          return toolError(err, rid);
        }
      }) as never,
    );
  }

  register(
    'find_contacts',
    {
      query: z
        .string()
        .trim()
        .max(100)
        .optional()
        .describe('A name, a full phone number or an email.'),
      tag: z.string().trim().max(60).optional().describe('Only contacts with this tag.'),
      limit: limit(25, 10),
    },
    (a) => backend.findContacts(p, rid, a),
  );

  register('get_contact_summary', { contact_id: uuid() }, (a) =>
    backend.contactSummary(p, rid, a.contact_id),
  );

  register('list_segments', { limit: limit(100, 25) }, (a) =>
    backend.listSegments(p, rid, a.limit),
  );

  register(
    'create_segment',
    {
      name: z.string().trim().min(2).max(100),
      description: z.string().trim().max(500).optional(),
      kind: z
        .enum(['dynamic', 'static'])
        .default('dynamic')
        .describe('dynamic: kept up to date; static: a snapshot now.'),
      definition: z
        .object({
          match: z.enum(['all', 'any']).default('all'),
          rules: z.array(segmentRule).min(1).max(30),
        })
        .passthrough(),
    },
    async (a) => (await backend.createSegment(p, rid, a)).body,
  );

  register(
    'list_templates',
    {
      approved_only: z.boolean().default(true).describe('Only templates that can be sent now.'),
      limit: limit(100, 50),
    },
    async (a) => {
      const res = (await backend.listTemplates(p, rid, {
        approvedOnly: a.approved_only,
        limit: a.limit,
      })) as { data?: Json[] };
      return {
        templates: (res.data ?? []).map((t) => ({
          id: t.id,
          name: t.name,
          language: t.language,
          category: t.category,
          status: t.status,
          body: bodyText(t.components),
        })),
      };
    },
  );

  register(
    'draft_campaign',
    {
      name: z.string().trim().min(2).max(100),
      segment_id: uuid(),
      template_id: uuid().describe('An approved WhatsApp template (list_templates).'),
      send_at: z.iso
        .datetime({ offset: true })
        .optional()
        .describe(
          'When to send once approved (ISO 8601, within 90 days). Leave out for as soon as it is approved.',
        ),
      link_url: z
        .url({ protocol: /^https$/ })
        .max(2000)
        .optional()
        .describe('A tracked https link for the template’s button, if it has one.'),
    },
    async (a) => {
      const body: Json = {
        name: a.name,
        channel: 'whatsapp',
        segment_id: a.segment_id,
        template_id: a.template_id,
      };
      if (a.send_at) body.send_at = a.send_at;
      if (a.link_url) body.link_url = a.link_url;
      const res = await backend.draftCampaign(p, rid, body);
      return {
        campaign: res.body,
        next_step:
          'This is a draft and sends nothing. Call submit_campaign_for_approval to ask a person to approve it in Nudgely.',
      };
    },
  );

  register(
    'submit_campaign_for_approval',
    {
      campaign_id: uuid(),
      send_at: z.iso
        .datetime({ offset: true })
        .optional()
        .describe('Change when it should go once approved (ISO 8601).'),
    },
    async (a) => {
      const res = await backend.submitForApproval(
        p,
        rid,
        a.campaign_id,
        a.send_at ? { send_at: a.send_at } : {},
      );
      return {
        campaign: res.body,
        next_step:
          'Waiting for approval. An owner or admin must approve it in Nudgely (Campaigns → Waiting for approval) before anything is sent. Nothing has been sent.',
      };
    },
  );

  register('get_campaign_results', { campaign_id: uuid() }, (a) =>
    backend.campaignResults(p, rid, a.campaign_id),
  );

  register(
    'analytics_summary',
    {
      from: day.optional().describe('Start (YYYY-MM-DD, IST). Default: 30 days ago.'),
      to: day.optional().describe('End (YYYY-MM-DD, IST). Default: now.'),
    },
    (a) => backend.analyticsSummary(p, rid, a),
  );

  register('list_journeys', { limit: limit(100, 50) }, (a) =>
    backend.listJourneys(p, rid, a.limit),
  );

  register(
    'inbox_recent_conversations',
    {
      limit: limit(25, 10),
      waiting_only: z
        .boolean()
        .default(false)
        .describe('Only chats where the customer waits for our reply.'),
    },
    (a) => backend.inboxRecent(p, rid, { limit: a.limit, waitingOnly: a.waiting_only }),
  );

  return server;
}
