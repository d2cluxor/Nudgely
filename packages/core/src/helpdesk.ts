/**
 * Helpdesk integrations: Gorgias and Freshdesk.
 *
 * Outbound: we open tickets and add private notes with the brand's own API key (see the
 * `HelpdeskClient` port and packages/adapters/src/helpdesk.ts).
 *
 * Inbound: the brand sets up a webhook in their helpdesk (Freshdesk automation "Trigger webhook"
 * with an Advanced JSON body; Gorgias HTTP integration with a JSON body) and pastes the body we
 * give them (`helpdeskWebhookBody`). So the shape is ours, the same for both apps:
 *
 *   {"event": "...", "ticket_id": "...", "status": "...", "subject": "...", "email": "...",
 *    "phone": "...", "name": "...", "url": "..."}
 *
 * Helpdesks leave placeholders they cannot fill either empty or unrendered ("{{ticket.x}}"),
 * so both read as missing. Freshdesk renders `{{ticket.status}}` as the status name in most
 * accounts ("Resolved") and as the number (4) in some; both are accepted.
 */

export const HELPDESK_APPS = ['gorgias', 'freshdesk'] as const;
export type HelpdeskApp = (typeof HELPDESK_APPS)[number];

export function isHelpdeskApp(v: unknown): v is HelpdeskApp {
  return typeof v === 'string' && (HELPDESK_APPS as readonly string[]).includes(v);
}

export const HELPDESK_INFO: Record<
  HelpdeskApp,
  { name: string; needsEmail: boolean; keyLabel: string; summary: string }
> = {
  gorgias: {
    name: 'Gorgias',
    needsEmail: true,
    keyLabel: 'REST API key (Settings → REST API)',
    summary:
      'Hand WhatsApp conversations to your Gorgias team as tickets, and message customers when their ticket is closed.',
  },
  freshdesk: {
    name: 'Freshdesk',
    needsEmail: false,
    keyLabel: 'API key (Profile settings → View API key)',
    summary:
      'Hand WhatsApp conversations to your Freshdesk team as tickets, and message customers when their ticket is resolved.',
  },
};

export type HelpdeskEventKind = 'created' | 'resolved' | 'updated';

export interface HelpdeskTicketEvent {
  app: HelpdeskApp;
  ticketId: string;
  kind: HelpdeskEventKind;
  /** Normalised lower-case: open | pending | resolved | closed | other; null when not sent. */
  status: string | null;
  subject: string | null;
  email: string | null;
  phone: string | null;
  name: string | null;
  /** https only, else null. */
  url: string | null;
  /** Identifies this delivery for deduplication: [app, ticketId, kind, status]. */
  dedupeParts: string[];
}

// ---------------------------------------------------------------------------
// Webhook parsing
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const PLACEHOLDER_RE = /\{\{[^}]*\}\}/g;

/** A string or number field; unrendered placeholders are dropped, empty reads as null. */
function field(v: unknown, max = 500): string | null {
  let s: string;
  if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  else if (typeof v === 'string') s = v;
  else return null;
  const t = s.replace(PLACEHOLDER_RE, ' ').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

const FRESHDESK_STATUS: Record<string, string> = {
  '2': 'open',
  '3': 'pending',
  '4': 'resolved',
  '5': 'closed',
};

function normaliseStatus(app: HelpdeskApp, raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.toLowerCase();
  if (app === 'freshdesk' && FRESHDESK_STATUS[s]) return FRESHDESK_STATUS[s]!;
  if (s === 'open' || s === 'pending' || s === 'resolved' || s === 'closed') return s;
  return 'other';
}

function email(v: unknown): string | null {
  const s = field(v, 254)?.toLowerCase() ?? null;
  return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

function phone(v: unknown): string | null {
  const s = field(v, 40);
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? s : null;
}

function httpsUrl(v: unknown): string | null {
  const s = field(v, 2000);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function parseHelpdeskWebhook(
  app: HelpdeskApp,
  body: unknown,
): { ok: true; event: HelpdeskTicketEvent } | { ok: false; reason: string } {
  if (!isObj(body)) return { ok: false, reason: 'not_an_object' };
  const ticketId = field(body.ticket_id, 100);
  if (!ticketId) return { ok: false, reason: 'missing_ticket_id' };

  const eventText = (field(body.event, 200) ?? '').toLowerCase();
  const status = normaliseStatus(app, field(body.status, 50));
  let kind: HelpdeskEventKind;
  if (eventText.includes('creat')) kind = 'created';
  // A rendered status decides (Gorgias "ticket updated" fires on every reply, with our
  // "resolved" body); the event text counts only when the status placeholder did not render.
  else if (
    status
      ? status === 'resolved' || status === 'closed'
      : eventText.includes('resolv') || eventText.includes('clos')
  )
    kind = 'resolved';
  else kind = 'updated';

  return {
    ok: true,
    event: {
      app,
      ticketId,
      kind,
      status,
      subject: field(body.subject, 300),
      email: email(body.email),
      phone: phone(body.phone),
      name: field(body.name, 120),
      url: httpsUrl(body.url),
      dedupeParts: [app, ticketId, kind, status ?? ''],
    },
  };
}

// ---------------------------------------------------------------------------
// Setup helpers
// ---------------------------------------------------------------------------

/** The JSON body the brand pastes into Freshdesk/Gorgias, pretty-printed, for one event kind. */
export function helpdeskWebhookBody(app: HelpdeskApp, event: 'created' | 'resolved'): string {
  const body =
    app === 'freshdesk'
      ? {
          event,
          ticket_id: '{{ticket.id}}',
          status: '{{ticket.status}}',
          subject: '{{ticket.subject}}',
          email: '{{ticket.requester.email}}',
          phone: '{{ticket.requester.phone}}',
          name: '{{ticket.requester.name}}',
          url: '{{ticket.url}}',
        }
      : {
          // Gorgias has no ticket URL placeholder; we build it from the subdomain.
          event,
          ticket_id: '{{ticket.id}}',
          status: '{{ticket.status}}',
          subject: '{{ticket.subject}}',
          channel: '{{ticket.channel}}',
          email: '{{ticket.customer.email}}',
          phone: '{{ticket.customer.integrations.shopify.customer.phone}}',
          name: '{{ticket.customer.firstname}} {{ticket.customer.lastname}}',
        };
  return JSON.stringify(body, null, 2);
}

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** "acme", "acme.freshdesk.com", "https://acme.gorgias.com/app" → "acme"; null if invalid (lowercase letters/digits/hyphens, 2–63 chars). */
export function normaliseHelpdeskSubdomain(app: HelpdeskApp, input: string): string | null {
  let host = input.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.split(/[/?#]/, 1)[0] ?? '';
  host = host.replace(/:\d+$/, '').replace(/\.$/, '');
  const suffix = `.${app}.com`;
  if (host.endsWith(suffix)) host = host.slice(0, -suffix.length);
  return SUBDOMAIN_RE.test(host) ? host : null;
}

export function helpdeskTicketUrl(app: HelpdeskApp, subdomain: string, ticketId: string): string {
  const id = encodeURIComponent(ticketId);
  return app === 'gorgias'
    ? `https://${subdomain}.gorgias.com/app/ticket/${id}`
    : `https://${subdomain}.freshdesk.com/a/tickets/${id}`;
}
