/**
 * Helpdesk tickets (Gorgias, Freshdesk): open a ticket for a WhatsApp conversation the brand's
 * support team should pick up, and add private notes to it. The brand's own API key is used.
 */
export interface HelpdeskCredentials {
  app: 'gorgias' | 'freshdesk';
  /** `acme` for acme.gorgias.com / acme.freshdesk.com. */
  subdomain: string;
  /** Gorgias: the email of the API user (basic auth username). Unused by Freshdesk. */
  email: string | null;
  apiKey: string;
}

export interface HelpdeskTicketInput {
  subject: string;
  html: string;
  text: string;
  requester: { name: string | null; email: string | null; phone: string | null };
  tags: string[];
}

export interface HelpdeskClient {
  createTicket(
    creds: HelpdeskCredentials,
    input: HelpdeskTicketInput,
  ): Promise<{ id: string; url: string }>;
  addNote(creds: HelpdeskCredentials, ticketId: string, html: string): Promise<void>;
  /** Cheap authenticated call to check the key works (e.g. Gorgias GET /api/account, Freshdesk GET /api/v2/tickets?per_page=1). */
  verify(creds: HelpdeskCredentials): Promise<void>;
}
