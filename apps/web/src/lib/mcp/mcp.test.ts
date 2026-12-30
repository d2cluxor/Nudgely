import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { API_SCOPES, ApiError, MCP_TOOLS, type ApiScope } from '@nudgely/core';
import type { ApiPrincipal } from '@nudgely/db';
import { handleMcp, type McpDeps } from './handler';
import { createNudgelyMcpServer, type McpBackend } from './server';

const SEG = '0190a000-0000-7000-8000-000000000001';
const TPL = '0190a000-0000-7000-8000-000000000002';
const CMP = '0190a000-0000-7000-8000-000000000003';

const principal = (
  scopes: readonly ApiScope[] = API_SCOPES,
  environment: 'live' | 'test' = 'live',
): ApiPrincipal => ({
  apiKeyId: '0190a000-0000-7000-8000-0000000000aa',
  workspaceId: '0190a000-0000-7000-8000-0000000000bb',
  scopes: [...scopes],
  environment,
  prefix: 'pk_live_abcd1234',
});

/** A backend that records calls; draft and approval mimic what @nudgely/db returns. */
function fakeBackend() {
  const calls: Array<{ fn: string; via: string | undefined; args: unknown[] }> = [];
  const rec =
    <T>(fn: string, out: (...args: unknown[]) => T) =>
    async (p: ApiPrincipal, _rid: string, ...args: unknown[]) => {
      calls.push({ fn, via: p.via, args });
      return out(...args);
    };
  const backend: McpBackend = {
    findContacts: rec('findContacts', () => ({
      contacts: [{ id: 'c1', name: 'Asha Rao' }],
      more: false,
    })),
    contactSummary: rec('contactSummary', (id) => ({ contact: { id } })),
    listSegments: rec('listSegments', () => ({
      data: [{ id: SEG, name: 'VIP', member_count: 3 }],
    })),
    createSegment: rec('createSegment', (body) => ({
      status: 201,
      body: { id: SEG, ...(body as object) },
    })),
    listTemplates: rec('listTemplates', () => ({
      data: [
        {
          id: TPL,
          name: 'sale',
          language: 'en',
          category: 'marketing',
          status: 'approved',
          components: [{ type: 'BODY', text: 'Hi {{1}}, 20% off' }],
        },
      ],
    })),
    draftCampaign: rec('draftCampaign', (body) => ({
      status: 201,
      body: { object: 'campaign', id: CMP, status: 'draft', ...(body as object) },
    })),
    submitForApproval: rec('submitForApproval', (id) => ({
      status: 200,
      body: { object: 'campaign', id, status: 'pending_approval', approval_required: true },
    })),
    campaignResults: rec('campaignResults', (id) => ({
      campaign_id: id,
      rates: { delivered: 0.9 },
    })),
    analyticsSummary: rec('analyticsSummary', (q) => ({ object: 'analytics_summary', q })),
    listJourneys: rec('listJourneys', () => ({ data: [] })),
    inboxRecent: rec('inboxRecent', () => ({ pii_masked: true, conversations: [] })),
  };
  return { backend, calls };
}

async function connect(p: ApiPrincipal, backend: McpBackend) {
  const server = createNudgelyMcpServer(p, backend, 'mcp_test');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

const text = (r: Record<string, unknown>) => (r.content as Array<{ text: string }>)[0]!.text;

describe('MCP tools (in-process SDK client)', () => {
  it('lists every tool for a full key, with annotations and no sending tool', async () => {
    const { backend } = fakeBackend();
    const client = await connect(principal(), backend);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(MCP_TOOLS.map((t) => t.name).sort());
    expect(tools.some((t) => /send|schedule|publish|activate/.test(t.name))).toBe(false);
    const find = tools.find((t) => t.name === 'find_contacts')!;
    expect(find.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const draft = tools.find((t) => t.name === 'draft_campaign')!;
    expect(draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(draft.inputSchema.required).toEqual(
      expect.arrayContaining(['name', 'segment_id', 'template_id']),
    );
    for (const t of tools) expect(t.annotations?.destructiveHint).toBe(false);
  });

  it('shows only the tools a key’s scopes allow, and refuses the rest', async () => {
    const { backend, calls } = fakeBackend();
    const client = await connect(principal(['segments:read', 'analytics:read']), backend);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(['analytics_summary', 'get_campaign_results', 'list_segments']);
    const r = await client.callTool({ name: 'find_contacts', arguments: { query: 'asha' } });
    expect(r.isError).toBe(true);
    expect(calls.find((c) => c.fn === 'findContacts')).toBeUndefined();
  });

  it('validates input with zod before anything runs', async () => {
    const { backend, calls } = fakeBackend();
    const client = await connect(principal(), backend);
    const bad = await client.callTool({
      name: 'get_contact_summary',
      arguments: { contact_id: 'not-a-uuid' },
    });
    expect(bad.isError).toBe(true);
    const bad2 = await client.callTool({
      name: 'analytics_summary',
      arguments: { from: 'last week' },
    });
    expect(bad2.isError).toBe(true);
    const bad3 = await client.callTool({
      name: 'draft_campaign',
      arguments: {
        name: 'x',
        segment_id: SEG,
        template_id: TPL,
        link_url: 'http://insecure.example',
      },
    });
    expect(bad3.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('draft_campaign only drafts (WhatsApp), marked via MCP, and says nothing was sent', async () => {
    const { backend, calls } = fakeBackend();
    const client = await connect(principal(), backend);
    const r = await client.callTool({
      name: 'draft_campaign',
      arguments: { name: 'Diwali sale', segment_id: SEG, template_id: TPL },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ campaign: { status: 'draft' } });
    expect(text(r)).toContain('sends nothing');
    expect(calls).toEqual([
      {
        fn: 'draftCampaign',
        via: 'mcp',
        args: [{ name: 'Diwali sale', channel: 'whatsapp', segment_id: SEG, template_id: TPL }],
      },
    ]);
  });

  it('submit_campaign_for_approval goes to the approval queue, never a send', async () => {
    const { backend, calls } = fakeBackend();
    const client = await connect(principal(), backend);
    const r = await client.callTool({
      name: 'submit_campaign_for_approval',
      arguments: { campaign_id: CMP },
    });
    expect(r.structuredContent).toMatchObject({
      campaign: { status: 'pending_approval', approval_required: true },
    });
    expect(text(r)).toContain('Nothing has been sent');
    expect(calls.map((c) => [c.fn, c.via])).toEqual([['submitForApproval', 'mcp']]);
  });

  it('turns API errors into readable tool errors', async () => {
    const { backend } = fakeBackend();
    backend.submitForApproval = async () => {
      throw new ApiError('unprocessable', 'campaign_blocked', 'The template is not approved yet.');
    };
    const client = await connect(principal(), backend);
    const r = await client.callTool({
      name: 'submit_campaign_for_approval',
      arguments: { campaign_id: CMP },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('The template is not approved yet.');
    expect(r.structuredContent).toMatchObject({ code: 'campaign_blocked' });
  });

  it('reshapes templates to id, name, status and body text', async () => {
    const { backend, calls } = fakeBackend();
    const client = await connect(principal(), backend);
    const r = await client.callTool({ name: 'list_templates', arguments: {} });
    expect(r.structuredContent).toEqual({
      templates: [
        {
          id: TPL,
          name: 'sale',
          language: 'en',
          category: 'marketing',
          status: 'approved',
          body: 'Hi {{1}}, 20% off',
        },
      ],
    });
    expect(calls[0]!.args[0]).toEqual({ approvedOnly: true, limit: 50 });
  });
});

describe('/mcp over Streamable HTTP (handler in-process)', () => {
  const KEY = 'pk_live_abcd1234.' + 'A'.repeat(43);
  function deps(over: Partial<McpDeps> = {}): McpDeps & { hits: number } {
    const { backend } = fakeBackend();
    const d: McpDeps & { hits: number } = {
      hits: 0,
      backend,
      baseUrl: 'https://app.example.com',
      clientIp: () => '203.0.113.9',
      async authenticate(auth: string | null) {
        if (auth !== `Bearer ${KEY}`)
          throw new ApiError('authentication_error', 'invalid_api_key', 'bad key');
        return principal(['contacts:read', 'messages:read']);
      },
      async rateLimit(): Promise<{ limit: number; remaining: number; resetSeconds: number }> {
        d.hits++;
        if (d.hits > 5)
          throw Object.assign(new ApiError('rate_limited', 'rate_limited', 'Too many MCP calls.'), {
            rate: { limit: 5, remaining: 0, resetSeconds: 30 },
          });
        return { limit: 5, remaining: 5 - d.hits, resetSeconds: 30 };
      },
      ...over,
    };
    return d;
  }
  const fetchVia = (d: McpDeps): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) =>
      handleMcp(new Request(input, init), d)) as typeof fetch;

  async function httpClient(d: McpDeps, key = KEY) {
    const transport = new StreamableHTTPClientTransport(new URL('https://app.example.com/mcp'), {
      fetch: fetchVia(d),
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    });
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    await client.connect(transport);
    return client;
  }

  it('works end to end with a valid key: list and call a tool', async () => {
    const d = deps();
    const client = await httpClient(d);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(['find_contacts', 'get_contact_summary', 'inbox_recent_conversations']);
    const r = await client.callTool({
      name: 'inbox_recent_conversations',
      arguments: { limit: 5 },
    });
    expect(r.structuredContent).toMatchObject({ pii_masked: true });
    await client.close();
  });

  it('answers 401 with WWW-Authenticate for a missing or wrong key', async () => {
    const res = await handleMcp(
      new Request('https://app.example.com/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '{}',
      }),
      deps(),
    );
    expect(res.status).toBe(401);
    // No credentials: no error code (RFC 6750 §3.1), and where to find the auth server (RFC 9728).
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://app.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    const bad = await handleMcp(
      new Request('https://app.example.com/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer nma_nope', 'content-type': 'application/json' },
        body: '{}',
      }),
      deps(),
    );
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toMatch(
      /^Bearer resource_metadata="https:\/\/app\.example\.com\/\.well-known\/oauth-protected-resource\/mcp", error="invalid_token"/,
    );
    await expect(httpClient(deps(), 'pk_live_zzzzzzzz.' + 'B'.repeat(43))).rejects.toThrow();
  });

  it('answers 403 insufficient_scope with the scopes needed when an OAuth token calls beyond its grant', async () => {
    const oauth: ApiPrincipal = {
      ...principal(['segments:read']),
      apiKeyId: '0190a000-0000-7000-8000-0000000000cc',
      prefix: 'oauth',
      oauthGrantId: '0190a000-0000-7000-8000-0000000000cc',
      label: 'Claude via MCP',
    };
    const d = deps({ authenticate: async () => oauth });
    const call = (name: string) =>
      handleMcp(
        new Request('https://app.example.com/mcp', {
          method: 'POST',
          headers: {
            authorization: 'Bearer nma_x',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: { query: 'asha' } },
          }),
        }),
        d,
      );
    const res = await call('find_contacts');
    expect(res.status).toBe(403);
    const h = res.headers.get('www-authenticate')!;
    expect(h).toContain('error="insufficient_scope"');
    expect(h).toContain('scope="contacts:read"');
    expect(h).toContain(
      'resource_metadata="https://app.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    // A tool within the grant runs; an API key beyond its scopes keeps the tool's own error.
    expect((await call('list_segments')).status).toBe(200);
    const key = deps({ authenticate: async () => principal(['segments:read']) });
    const viaKey = await handleMcp(
      new Request('https://app.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'find_contacts', arguments: { query: 'asha' } },
        }),
      }),
      key,
    );
    expect(viaKey.status).toBe(200);
  });

  it('rate-limits each key with 429 and Retry-After', async () => {
    const d = deps();
    d.hits = 5;
    const res = await handleMcp(
      new Request('https://app.example.com/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      d,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  it('is stateless: GET and DELETE are 405, OPTIONS answers CORS', async () => {
    expect((await handleMcp(new Request('https://app.example.com/mcp'), deps())).status).toBe(405);
    expect(
      (await handleMcp(new Request('https://app.example.com/mcp', { method: 'DELETE' }), deps()))
        .status,
    ).toBe(405);
    const o = await handleMcp(
      new Request('https://app.example.com/mcp', { method: 'OPTIONS' }),
      deps(),
    );
    expect(o.status).toBe(204);
    expect(o.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});
