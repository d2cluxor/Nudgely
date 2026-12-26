import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, type HelpdeskCredentials } from '@nudgely/core/ports';
import {
  FreshdeskClient,
  GorgiasClient,
  SandboxHelpdeskClient,
  helpdeskClientFor,
} from './helpdesk';

type Call = { url: string; method: string; auth: string; body: Record<string, unknown> | null };

function fakeFetch(
  responses: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    calls.push({
      url,
      method: String(init.method),
      auth: h.authorization ?? '',
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const basic = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;
const gorgiasCreds: HelpdeskCredentials = {
  app: 'gorgias',
  subdomain: 'acme',
  email: 'ops@acme.in',
  apiKey: 'gkey',
};
const freshCreds: HelpdeskCredentials = {
  app: 'freshdesk',
  subdomain: 'acme',
  email: null,
  apiKey: 'fkey',
};
const input = {
  subject: 'WhatsApp: Where is my order?',
  html: '<p>Hi</p>',
  text: 'Hi',
  requester: { name: 'Asha', email: 'asha@example.com', phone: '+91 98123 45678' },
  tags: ['whatsapp', 'nudgely'],
};

async function rejection(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProviderError);
    return e as ProviderError;
  }
  throw new Error('expected a rejection');
}

afterEach(() => {
  delete process.env.HELPDESK_API_BASE_URL;
});

describe('GorgiasClient', () => {
  it('creates a ticket with email:key basic auth', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { id: 555 } }]);
    const r = await new GorgiasClient({ fetch: fn }).createTicket(gorgiasCreds, input);
    expect(r).toEqual({ id: '555', url: 'https://acme.gorgias.com/app/ticket/555' });
    const c = calls[0]!;
    expect(c.url).toBe('https://acme.gorgias.com/api/tickets');
    expect(c.method).toBe('POST');
    expect(c.auth).toBe(basic('ops@acme.in:gkey'));
    expect(c.body).toEqual({
      customer: {
        email: 'asha@example.com',
        name: 'Asha',
        channels: [{ type: 'phone', address: '+919812345678' }],
      },
      subject: 'WhatsApp: Where is my order?',
      channel: 'api',
      via: 'api',
      from_agent: false,
      messages: [
        {
          channel: 'api',
          via: 'api',
          from_agent: false,
          sender: { email: 'asha@example.com', name: 'Asha' },
          body_text: 'Hi',
          body_html: '<p>Hi</p>',
        },
      ],
      tags: [{ name: 'whatsapp' }, { name: 'nudgely' }],
    });
  });

  it('uses a phone channel as sender when there is no email', async () => {
    const { fn, calls } = fakeFetch([{ body: { id: 1 } }]);
    await new GorgiasClient({ fetch: fn }).createTicket(gorgiasCreds, {
      ...input,
      requester: { name: null, email: null, phone: '919812345678' },
    });
    const body = calls[0]!.body!;
    expect(body.customer).toEqual({ channels: [{ type: 'phone', address: '+919812345678' }] });
    expect((body.messages as Array<Record<string, unknown>>)[0]!.sender).toEqual({
      channels: [{ type: 'phone', address: '+919812345678' }],
    });
  });

  it('refuses a requester with neither email nor phone', async () => {
    const { fn, calls } = fakeFetch([]);
    const e = await rejection(
      new GorgiasClient({ fetch: fn }).createTicket(gorgiasCreds, {
        ...input,
        requester: { name: 'A', email: null, phone: null },
      }),
    );
    expect(e.kind).toBe('bad_request');
    expect(calls).toHaveLength(0);
  });

  it('adds an internal note', async () => {
    const { fn, calls } = fakeFetch([{ body: { id: 9 } }]);
    await new GorgiasClient({ fetch: fn }).addNote(gorgiasCreds, '555', '<p>Order &amp; more</p>');
    expect(calls[0]!.url).toBe('https://acme.gorgias.com/api/tickets/555/messages');
    expect(calls[0]!.body).toEqual({
      channel: 'internal-note',
      via: 'api',
      from_agent: true,
      source: { type: 'internal-note' },
      body_text: 'Order & more',
      body_html: '<p>Order &amp; more</p>',
    });
  });

  it('verifies with GET /api/account and needs the email', async () => {
    const { fn, calls } = fakeFetch([{ body: { domain: 'acme' } }]);
    const client = new GorgiasClient({ fetch: fn });
    await client.verify(gorgiasCreds);
    expect(calls[0]).toMatchObject({ url: 'https://acme.gorgias.com/api/account', method: 'GET' });
    const e = await rejection(client.verify({ ...gorgiasCreds, email: null }));
    expect(e.kind).toBe('auth_expired');
  });

  it('maps 401 to a non-retryable auth error', async () => {
    const { fn } = fakeFetch([{ status: 401, body: { error: { msg: 'Unauthorized' } } }]);
    const e = await rejection(new GorgiasClient({ fetch: fn }).verify(gorgiasCreds));
    expect(e).toMatchObject({
      kind: 'auth_expired',
      retryable: false,
      providerCode: 'gorgias_401',
    });
  });

  it('maps 429 to retryable with Retry-After', async () => {
    const { fn } = fakeFetch([{ status: 429, body: {}, headers: { 'retry-after': '12' } }]);
    const e = await rejection(new GorgiasClient({ fetch: fn }).createTicket(gorgiasCreds, input));
    expect(e).toMatchObject({ kind: 'rate_limited', retryable: true, retryAfterMs: 12_000 });
  });

  it('maps 5xx and network failures to retryable', async () => {
    const { fn } = fakeFetch([{ status: 503, body: {} }]);
    const e = await rejection(new GorgiasClient({ fetch: fn }).verify(gorgiasCreds));
    expect(e).toMatchObject({ kind: 'provider_unavailable', retryable: true });
    const boom = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const n = await rejection(new GorgiasClient({ fetch: boom }).verify(gorgiasCreds));
    expect(n).toMatchObject({ kind: 'provider_unavailable', retryable: true });
  });

  it('refuses a bad response, subdomain or ticket id', async () => {
    const { fn, calls } = fakeFetch([{ body: {} }]);
    const client = new GorgiasClient({ fetch: fn });
    expect((await rejection(client.createTicket(gorgiasCreds, input))).providerCode).toBe(
      'gorgias_bad_response',
    );
    const bad = await rejection(client.verify({ ...gorgiasCreds, subdomain: 'evil.com/x' }));
    expect(bad.kind).toBe('bad_request');
    const id = await rejection(client.addNote(gorgiasCreds, '../account', 'x'));
    expect(id.kind).toBe('bad_request');
    expect(calls).toHaveLength(1);
  });
});

describe('FreshdeskClient', () => {
  it('creates an open chat ticket with key:X basic auth', async () => {
    const { fn, calls } = fakeFetch([{ status: 201, body: { id: 1042 } }]);
    const r = await new FreshdeskClient({ fetch: fn }).createTicket(freshCreds, input);
    expect(r).toEqual({ id: '1042', url: 'https://acme.freshdesk.com/a/tickets/1042' });
    const c = calls[0]!;
    expect(c.url).toBe('https://acme.freshdesk.com/api/v2/tickets');
    expect(c.method).toBe('POST');
    expect(c.auth).toBe(basic('fkey:X'));
    expect(c.body).toEqual({
      subject: 'WhatsApp: Where is my order?',
      description: '<p>Hi</p>',
      email: 'asha@example.com',
      phone: '+919812345678',
      name: 'Asha',
      status: 2,
      priority: 1,
      source: 7,
      tags: ['whatsapp', 'nudgely'],
    });
  });

  it('sends a name for phone-only requesters', async () => {
    const { fn, calls } = fakeFetch([{ body: { id: 1 } }]);
    await new FreshdeskClient({ fetch: fn }).createTicket(freshCreds, {
      ...input,
      requester: { name: null, email: null, phone: '919812345678' },
    });
    expect(calls[0]!.body).toMatchObject({ phone: '+919812345678', name: '+919812345678' });
    expect(calls[0]!.body).not.toHaveProperty('email');
  });

  it('adds a private note and verifies', async () => {
    const { fn, calls } = fakeFetch([{ body: { id: 3 } }, { body: [] }]);
    const client = new FreshdeskClient({ fetch: fn });
    await client.addNote(freshCreds, '1042', '<p>note</p>');
    await client.verify(freshCreds);
    expect(calls[0]).toMatchObject({
      url: 'https://acme.freshdesk.com/api/v2/tickets/1042/notes',
      method: 'POST',
      body: { body: '<p>note</p>', private: true },
    });
    expect(calls[1]).toMatchObject({
      url: 'https://acme.freshdesk.com/api/v2/tickets?per_page=1',
      method: 'GET',
      body: null,
    });
  });

  it('maps 401/403 to auth errors and 429 to rate limited', async () => {
    const { fn } = fakeFetch([
      { status: 401, body: { code: 'invalid_credentials' } },
      { status: 403, body: {} },
      { status: 429, body: {} },
    ]);
    const client = new FreshdeskClient({ fetch: fn });
    expect(await rejection(client.verify(freshCreds))).toMatchObject({
      kind: 'auth_expired',
      retryable: false,
    });
    expect(await rejection(client.verify(freshCreds))).toMatchObject({
      kind: 'auth_expired',
      providerCode: 'freshdesk_403',
    });
    expect(await rejection(client.verify(freshCreds))).toMatchObject({
      kind: 'rate_limited',
      retryable: true,
      retryAfterMs: 5_000,
    });
  });

  it('passes validation messages through', async () => {
    const { fn } = fakeFetch([
      {
        status: 400,
        body: {
          description: 'Validation failed',
          errors: [{ field: 'email', message: 'It should be a valid email address', code: 'x' }],
        },
      },
    ]);
    const e = await rejection(new FreshdeskClient({ fetch: fn }).createTicket(freshCreds, input));
    expect(e).toMatchObject({
      kind: 'bad_request',
      retryable: false,
      providerCode: 'email: It should be a valid email address',
    });
  });
});

describe('base URL overrides', () => {
  it('takes a fixed string or a function of the subdomain', async () => {
    const a = fakeFetch([{ body: [] }]);
    await new FreshdeskClient({ fetch: a.fn, baseUrl: 'http://127.0.0.1:9/' }).verify(freshCreds);
    expect(a.calls[0]!.url).toBe('http://127.0.0.1:9/api/v2/tickets?per_page=1');
    const b = fakeFetch([{ body: {} }]);
    await new GorgiasClient({ fetch: b.fn, baseUrl: (s) => `http://fake/${s}` }).verify(
      gorgiasCreds,
    );
    expect(b.calls[0]!.url).toBe('http://fake/acme/api/account');
  });

  it('follows HELPDESK_API_BASE_URL', async () => {
    process.env.HELPDESK_API_BASE_URL = 'http://localhost:4010/';
    const a = fakeFetch([{ body: { id: 1 } }, { body: { id: 2 } }]);
    await new GorgiasClient({ fetch: a.fn }).createTicket(gorgiasCreds, input);
    await new FreshdeskClient({ fetch: a.fn }).createTicket(freshCreds, input);
    expect(a.calls.map((c) => c.url)).toEqual([
      'http://localhost:4010/gorgias/acme/api/tickets',
      'http://localhost:4010/freshdesk/acme/api/v2/tickets',
    ]);
  });
});

describe('SandboxHelpdeskClient', () => {
  it('records calls and hands out incrementing ids', async () => {
    const s = new SandboxHelpdeskClient();
    const t1 = await s.createTicket(freshCreds, input);
    const t2 = await s.createTicket(gorgiasCreds, input);
    expect(Number(t2.id)).toBe(Number(t1.id) + 1);
    expect(t1.url).toBe(`https://acme.freshdesk.com/a/tickets/${t1.id}`);
    await s.addNote(freshCreds, t1.id, '<p>n</p>');
    await s.verify(gorgiasCreds);
    expect(s.calls.map((c) => c.op)).toEqual(['createTicket', 'createTicket', 'addNote', 'verify']);
    const e = await rejection(s.verify({ ...freshCreds, apiKey: 'invalid-key' }));
    expect(e.kind).toBe('auth_expired');
  });
});

describe('helpdeskClientFor', () => {
  it('picks the client for the app', () => {
    expect(helpdeskClientFor('gorgias')).toBeInstanceOf(GorgiasClient);
    expect(helpdeskClientFor('freshdesk')).toBeInstanceOf(FreshdeskClient);
    expect(helpdeskClientFor('freshdesk', { sandbox: true })).toBeInstanceOf(SandboxHelpdeskClient);
    expect(helpdeskClientFor('gorgias', { sandbox: true })).toBe(
      helpdeskClientFor('freshdesk', { sandbox: true }),
    );
  });
});
