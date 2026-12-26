import { helpdeskTicketUrl } from '@nudgely/core';
import {
  ProviderError,
  type HelpdeskClient,
  type HelpdeskCredentials,
  type HelpdeskTicketInput,
} from '@nudgely/core/ports';

/**
 * Gorgias and Freshdesk REST clients, with the brand's own API key (HTTP basic auth).
 *
 * - Gorgias: https://{subdomain}.gorgias.com/api, username = API user email, password = API key.
 * - Freshdesk: https://{subdomain}.freshdesk.com/api/v2, username = API key, password = "X".
 *
 * Where requests go, first match wins:
 * 1. `baseUrl` option: a function of the subdomain, or a fixed string (tests).
 * 2. HELPDESK_API_BASE_URL: `${HELPDESK_API_BASE_URL}/${app}/${subdomain}` (an e2e stand-in).
 * 3. The real host, `https://{subdomain}.{app}.com`.
 * The API path (`/api/...` for Gorgias, `/api/v2/...` for Freshdesk) is appended to that base.
 */
export interface HelpdeskClientOptions {
  baseUrl?: string | ((subdomain: string) => string);
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
type App = HelpdeskCredentials['app'];

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const TICKET_ID_RE = /^\d{1,20}$/;

function retryAfterMs(res: Response): number {
  const s = Number(res.headers.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? Math.min(s, 3600) * 1000 : 5_000;
}

/** A short, human-readable reason from either app's error body. */
function errorText(data: Json): string {
  const pick = (v: unknown) => (typeof v === 'string' ? v : '');
  const err = data.error;
  const errors = Array.isArray(data.errors) ? (data.errors as Json[]) : [];
  const fieldErrors = errors
    .map((e) => [pick(e.field), pick(e.message)].filter(Boolean).join(': '))
    .filter(Boolean)
    .join('; ');
  return (
    fieldErrors ||
    pick(data.description) ||
    pick(data.message) ||
    (typeof err === 'object' && err
      ? pick((err as Json).msg) || pick((err as Json).message)
      : '') ||
    pick(err)
  ).slice(0, 160);
}

abstract class RestHelpdeskClient implements HelpdeskClient {
  protected abstract readonly app: App;
  readonly #baseUrl: HelpdeskClientOptions['baseUrl'];
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: HelpdeskClientOptions = {}) {
    this.#baseUrl = opts.baseUrl;
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  protected abstract authUser(creds: HelpdeskCredentials): string;
  protected abstract authPassword(creds: HelpdeskCredentials): string;
  abstract createTicket(
    creds: HelpdeskCredentials,
    input: HelpdeskTicketInput,
  ): Promise<{ id: string; url: string }>;
  abstract addNote(creds: HelpdeskCredentials, ticketId: string, html: string): Promise<void>;
  abstract verify(creds: HelpdeskCredentials): Promise<void>;

  #base(subdomain: string): string {
    // The subdomain goes into a host name: refuse anything that could change the host.
    if (!SUBDOMAIN_RE.test(subdomain))
      throw new ProviderError('bad_request', false, `${this.app}_invalid_subdomain`);
    const opt = this.#baseUrl;
    const base =
      typeof opt === 'function'
        ? opt(subdomain)
        : opt ||
          (process.env.HELPDESK_API_BASE_URL
            ? `${process.env.HELPDESK_API_BASE_URL.replace(/\/+$/, '')}/${this.app}/${subdomain}`
            : `https://${subdomain}.${this.app}.com`);
    return base.replace(/\/+$/, '');
  }

  protected ticketId(id: string): string {
    if (!TICKET_ID_RE.test(id))
      throw new ProviderError('bad_request', false, `${this.app}_invalid_ticket_id`);
    return id;
  }

  protected async call(
    creds: HelpdeskCredentials,
    method: 'GET' | 'POST',
    path: string,
    body?: Json,
  ): Promise<Json> {
    const url = `${this.#base(creds.subdomain)}${path}`;
    const basic = Buffer.from(`${this.authUser(creds)}:${this.authPassword(creds)}`).toString(
      'base64',
    );
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers: {
          authorization: `Basic ${basic}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, `${this.app}_network`);
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
    if (res.ok) return data;
    const app = this.app;
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, `${app}_${res.status}`);
    if (res.status === 429)
      throw new ProviderError('rate_limited', true, `${app}_429`, retryAfterMs(res));
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `${app}_${res.status}`);
    if (res.status === 404) throw new ProviderError('bad_request', false, `${app}_404`);
    throw new ProviderError('bad_request', false, errorText(data) || `${app}_${res.status}`);
  }

  protected idOf(data: Json): string {
    const id = data.id;
    if ((typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id))
      return String(id);
    throw new ProviderError('unknown', true, `${this.app}_bad_response`);
  }
}

function requireContact(app: App, input: HelpdeskTicketInput) {
  const email = input.requester.email?.trim() || null;
  const phone = input.requester.phone?.trim() || null;
  const name = input.requester.name?.trim() || null;
  if (!email && !phone) throw new ProviderError('bad_request', false, `${app}_requester_missing`);
  return { email, phone: phone ? phoneE164(phone) : null, name };
}

/** "+91 98123 45678" / "919812345678" → "+919812345678". */
function phoneE164(phone: string): string {
  const d = phone.replace(/\D/g, '');
  return d ? `+${d}` : phone;
}

export class GorgiasClient extends RestHelpdeskClient {
  protected readonly app = 'gorgias' as const;

  protected authUser(creds: HelpdeskCredentials): string {
    if (!creds.email) throw new ProviderError('auth_expired', false, 'gorgias_email_missing');
    return creds.email;
  }
  protected authPassword(creds: HelpdeskCredentials): string {
    return creds.apiKey;
  }

  async createTicket(
    creds: HelpdeskCredentials,
    input: HelpdeskTicketInput,
  ): Promise<{ id: string; url: string }> {
    const { email, phone, name } = requireContact('gorgias', input);
    // Gorgias identifies the customer by email when we have one. For phone-only customers
    // (common on WhatsApp) the customer and the message sender carry a phone channel instead,
    // so Gorgias matches or creates the customer by phone; no made-up email address is used.
    const phoneChannels = phone ? [{ type: 'phone', address: phone }] : undefined;
    const customer = {
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
      ...(phoneChannels ? { channels: phoneChannels } : {}),
    };
    const sender = email
      ? { email, ...(name ? { name } : {}) }
      : { ...(name ? { name } : {}), channels: phoneChannels };
    const data = await this.call(creds, 'POST', '/api/tickets', {
      customer,
      subject: input.subject.slice(0, 998),
      channel: 'api',
      via: 'api',
      from_agent: false,
      messages: [
        {
          channel: 'api',
          via: 'api',
          from_agent: false,
          sender,
          body_text: input.text,
          body_html: input.html,
        },
      ],
      tags: input.tags.map((t) => ({ name: t })),
    });
    const id = this.idOf(data);
    return { id, url: helpdeskTicketUrl('gorgias', creds.subdomain, id) };
  }

  async addNote(creds: HelpdeskCredentials, ticketId: string, html: string): Promise<void> {
    const id = this.ticketId(ticketId);
    await this.call(creds, 'POST', `/api/tickets/${id}/messages`, {
      channel: 'internal-note',
      via: 'api',
      from_agent: true,
      source: { type: 'internal-note' },
      body_text: htmlToText(html),
      body_html: html,
    });
  }

  async verify(creds: HelpdeskCredentials): Promise<void> {
    await this.call(creds, 'GET', '/api/account');
  }
}

export class FreshdeskClient extends RestHelpdeskClient {
  protected readonly app = 'freshdesk' as const;

  protected authUser(creds: HelpdeskCredentials): string {
    return creds.apiKey;
  }
  protected authPassword(): string {
    return 'X';
  }

  async createTicket(
    creds: HelpdeskCredentials,
    input: HelpdeskTicketInput,
  ): Promise<{ id: string; url: string }> {
    const { email, phone, name } = requireContact('freshdesk', input);
    const data = await this.call(creds, 'POST', '/api/v2/tickets', {
      subject: input.subject.slice(0, 255),
      description: input.html,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      // Freshdesk requires a name when the requester is identified by phone only.
      ...(name || (!email && phone) ? { name: name ?? phone } : {}),
      status: 2, // Open
      priority: 1, // Low
      source: 7, // Chat
      tags: input.tags,
    });
    const id = this.idOf(data);
    return { id, url: helpdeskTicketUrl('freshdesk', creds.subdomain, id) };
  }

  async addNote(creds: HelpdeskCredentials, ticketId: string, html: string): Promise<void> {
    const id = this.ticketId(ticketId);
    await this.call(creds, 'POST', `/api/v2/tickets/${id}/notes`, { body: html, private: true });
  }

  async verify(creds: HelpdeskCredentials): Promise<void> {
    await this.call(creds, 'GET', '/api/v2/tickets?per_page=1');
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export type SandboxHelpdeskCall =
  | { op: 'createTicket'; app: App; subdomain: string; input: HelpdeskTicketInput; id: string }
  | { op: 'addNote'; app: App; subdomain: string; ticketId: string; html: string }
  | { op: 'verify'; app: App; subdomain: string };

/**
 * In-memory helpdesk for local dev and e2e: tickets get incrementing ids and every call is
 * recorded in `calls`. An API key starting with "invalid" fails like a wrong key would.
 */
export class SandboxHelpdeskClient implements HelpdeskClient {
  readonly calls: SandboxHelpdeskCall[] = [];
  #next = 1000;

  #check(creds: HelpdeskCredentials) {
    if (creds.apiKey.startsWith('invalid'))
      throw new ProviderError('auth_expired', false, `${creds.app}_401`);
  }

  async createTicket(
    creds: HelpdeskCredentials,
    input: HelpdeskTicketInput,
  ): Promise<{ id: string; url: string }> {
    this.#check(creds);
    const id = String(++this.#next);
    this.calls.push({ op: 'createTicket', app: creds.app, subdomain: creds.subdomain, input, id });
    return { id, url: helpdeskTicketUrl(creds.app, creds.subdomain, id) };
  }

  async addNote(creds: HelpdeskCredentials, ticketId: string, html: string): Promise<void> {
    this.#check(creds);
    this.calls.push({ op: 'addNote', app: creds.app, subdomain: creds.subdomain, ticketId, html });
  }

  async verify(creds: HelpdeskCredentials): Promise<void> {
    this.#check(creds);
    this.calls.push({ op: 'verify', app: creds.app, subdomain: creds.subdomain });
  }
}

const sandboxHelpdesk = new SandboxHelpdeskClient();
let gorgias: GorgiasClient | undefined;
let freshdesk: FreshdeskClient | undefined;

/** The helpdesk client for an app; `sandbox` gives the shared in-memory one. */
export function helpdeskClientFor(
  app: 'gorgias' | 'freshdesk',
  opts: { sandbox?: boolean } = {},
): HelpdeskClient {
  if (opts.sandbox) return sandboxHelpdesk;
  if (app === 'gorgias') return (gorgias ??= new GorgiasClient());
  if (app === 'freshdesk') return (freshdesk ??= new FreshdeskClient());
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${String(app)}`);
}
