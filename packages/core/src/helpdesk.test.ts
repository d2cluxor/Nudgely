import { describe, expect, it } from 'vitest';
import {
  HELPDESK_APPS,
  HELPDESK_INFO,
  helpdeskTicketUrl,
  helpdeskWebhookBody,
  isHelpdeskApp,
  normaliseHelpdeskSubdomain,
  parseHelpdeskWebhook,
} from './helpdesk';

describe('isHelpdeskApp', () => {
  it('accepts the two apps only', () => {
    expect(HELPDESK_APPS.every(isHelpdeskApp)).toBe(true);
    expect(isHelpdeskApp('zendesk')).toBe(false);
    expect(isHelpdeskApp(1)).toBe(false);
    expect(isHelpdeskApp(null)).toBe(false);
  });

  it('needs the API user email for Gorgias only', () => {
    expect(HELPDESK_INFO.gorgias.needsEmail).toBe(true);
    expect(HELPDESK_INFO.freshdesk.needsEmail).toBe(false);
    expect(HELPDESK_INFO.freshdesk.name).toBe('Freshdesk');
  });
});

describe('parseHelpdeskWebhook', () => {
  it('reads a Freshdesk created event', () => {
    const r = parseHelpdeskWebhook('freshdesk', {
      event: 'Ticket is Created',
      ticket_id: '1042',
      status: 'Open',
      subject: 'Where is my order?',
      email: 'Asha@Example.com ',
      phone: '+91 98123 45678',
      name: 'Asha Rao',
      url: 'https://acme.freshdesk.com/helpdesk/tickets/1042',
    });
    expect(r).toEqual({
      ok: true,
      event: {
        app: 'freshdesk',
        ticketId: '1042',
        kind: 'created',
        status: 'open',
        subject: 'Where is my order?',
        email: 'asha@example.com',
        phone: '+91 98123 45678',
        name: 'Asha Rao',
        url: 'https://acme.freshdesk.com/helpdesk/tickets/1042',
        dedupeParts: ['freshdesk', '1042', 'created', 'open'],
      },
    });
  });

  it('maps Freshdesk status numbers and names to resolved', () => {
    for (const status of [4, '4', 'Resolved', 5, 'Closed']) {
      const r = parseHelpdeskWebhook('freshdesk', { event: 'updated', ticket_id: 7, status });
      expect(r.ok && r.event.kind).toBe('resolved');
    }
    const r = parseHelpdeskWebhook('freshdesk', { ticket_id: 7, status: 3 });
    expect(r.ok && r.event).toMatchObject({ kind: 'updated', status: 'pending' });
    const c = parseHelpdeskWebhook('freshdesk', { ticket_id: 7, status: 5 });
    expect(c.ok && c.event.status).toBe('closed');
  });

  it('keeps created ahead of a resolved status', () => {
    const r = parseHelpdeskWebhook('freshdesk', {
      event: 'created',
      ticket_id: '9',
      status: 'Resolved',
    });
    expect(r.ok && r.event.kind).toBe('created');
  });

  it('reads Gorgias closed as resolved', () => {
    const r = parseHelpdeskWebhook('gorgias', {
      event: 'resolved',
      ticket_id: '555',
      status: 'closed',
      name: 'Asha {{ticket.customer.lastname}}',
    });
    expect(r.ok && r.event).toMatchObject({
      app: 'gorgias',
      kind: 'resolved',
      status: 'closed',
      name: 'Asha',
      dedupeParts: ['gorgias', '555', 'resolved', 'closed'],
    });
  });

  it('treats a resolved event without status as resolved, else updated', () => {
    const a = parseHelpdeskWebhook('gorgias', { event: 'resolved', ticket_id: '1' });
    expect(a.ok && a.event).toMatchObject({ kind: 'resolved', status: null });
    const b = parseHelpdeskWebhook('gorgias', { event: 'updated', ticket_id: '1', status: 'open' });
    expect(b.ok && b.event.kind).toBe('updated');
    const c = parseHelpdeskWebhook('gorgias', { ticket_id: '1', status: 'snoozed' });
    expect(c.ok && c.event).toMatchObject({ kind: 'updated', status: 'other' });
  });

  it('reads unrendered placeholders and empty strings as missing', () => {
    const r = parseHelpdeskWebhook('freshdesk', {
      event: '{{Triggered event}}',
      ticket_id: '12',
      status: '{{ticket.status}}',
      subject: '',
      email: '{{ticket.requester.email}}',
      phone: '{{ticket.requester.phone}}',
      name: '{{ticket.customer.firstname}} {{ticket.customer.lastname}}',
      url: '   ',
    });
    expect(r.ok && r.event).toMatchObject({
      kind: 'updated',
      status: null,
      subject: null,
      email: null,
      phone: null,
      name: null,
      url: null,
      dedupeParts: ['freshdesk', '12', 'updated', ''],
    });
  });

  it('drops non-https urls, bad emails and short phones', () => {
    const r = parseHelpdeskWebhook('freshdesk', {
      ticket_id: '3',
      url: 'http://acme.freshdesk.com/a/tickets/3',
      email: 'not-an-email',
      phone: '123',
    });
    expect(r.ok && r.event).toMatchObject({ url: null, email: null, phone: null });
    const js = parseHelpdeskWebhook('freshdesk', { ticket_id: '3', url: 'javascript:alert(1)' });
    expect(js.ok && js.event.url).toBeNull();
  });

  it('rejects bodies that are not objects or have no ticket id', () => {
    expect(parseHelpdeskWebhook('gorgias', null)).toEqual({ ok: false, reason: 'not_an_object' });
    expect(parseHelpdeskWebhook('gorgias', [1])).toEqual({ ok: false, reason: 'not_an_object' });
    expect(parseHelpdeskWebhook('gorgias', 'x')).toEqual({ ok: false, reason: 'not_an_object' });
    expect(parseHelpdeskWebhook('gorgias', {})).toEqual({
      ok: false,
      reason: 'missing_ticket_id',
    });
    expect(parseHelpdeskWebhook('gorgias', { ticket_id: '{{ticket.id}}' })).toEqual({
      ok: false,
      reason: 'missing_ticket_id',
    });
  });
});

describe('helpdeskWebhookBody', () => {
  it('gives valid JSON with Freshdesk placeholders', () => {
    const body = helpdeskWebhookBody('freshdesk', 'resolved');
    expect(body).toContain('\n  "event"');
    expect(JSON.parse(body)).toMatchObject({
      event: 'resolved',
      ticket_id: '{{ticket.id}}',
      status: '{{ticket.status}}',
      email: '{{ticket.requester.email}}',
      phone: '{{ticket.requester.phone}}',
      url: '{{ticket.url}}',
    });
  });

  it('gives valid JSON with Gorgias placeholders', () => {
    const parsed = JSON.parse(helpdeskWebhookBody('gorgias', 'created'));
    expect(parsed).toMatchObject({
      event: 'created',
      ticket_id: '{{ticket.id}}',
      email: '{{ticket.customer.email}}',
      phone: '{{ticket.customer.integrations.shopify.customer.phone}}',
    });
  });

  it('round-trips: an unrendered body parses with everything missing', () => {
    const r = parseHelpdeskWebhook(
      'gorgias',
      JSON.parse(helpdeskWebhookBody('gorgias', 'created').replace('{{ticket.id}}', '77')),
    );
    expect(r.ok && r.event).toMatchObject({ ticketId: '77', kind: 'created', email: null });
  });
});

describe('normaliseHelpdeskSubdomain', () => {
  it('accepts plain subdomains, hosts and URLs', () => {
    expect(normaliseHelpdeskSubdomain('freshdesk', 'acme')).toBe('acme');
    expect(normaliseHelpdeskSubdomain('freshdesk', ' ACME.freshdesk.com ')).toBe('acme');
    expect(normaliseHelpdeskSubdomain('gorgias', 'https://acme.gorgias.com/app')).toBe('acme');
    expect(normaliseHelpdeskSubdomain('gorgias', 'acme-store.gorgias.com/')).toBe('acme-store');
  });

  it('refuses other hosts and invalid names', () => {
    expect(normaliseHelpdeskSubdomain('gorgias', 'acme.freshdesk.com')).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', 'evil.com')).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', 'a')).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', '-acme')).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', 'ac_me')).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', 'x'.repeat(64))).toBeNull();
    expect(normaliseHelpdeskSubdomain('freshdesk', 'x'.repeat(63))).toBe('x'.repeat(63));
    expect(normaliseHelpdeskSubdomain('freshdesk', '')).toBeNull();
  });
});

describe('helpdeskTicketUrl', () => {
  it('links to the agent view of the ticket', () => {
    expect(helpdeskTicketUrl('gorgias', 'acme', '555')).toBe(
      'https://acme.gorgias.com/app/ticket/555',
    );
    expect(helpdeskTicketUrl('freshdesk', 'acme', '1042')).toBe(
      'https://acme.freshdesk.com/a/tickets/1042',
    );
  });

  it('a "resolved" body on an open ticket is only an update (Gorgias fires it on every change)', () => {
    const open = parseHelpdeskWebhook('gorgias', {
      event: 'resolved',
      ticket_id: '55',
      status: 'open',
    });
    expect(open.ok && open.event.kind).toBe('updated');
    const closed = parseHelpdeskWebhook('gorgias', {
      event: 'resolved',
      ticket_id: '55',
      status: 'closed',
    });
    expect(closed.ok && closed.event.kind).toBe('resolved');
    const noStatus = parseHelpdeskWebhook('gorgias', {
      event: 'resolved',
      ticket_id: '55',
      status: '{{ticket.status}}',
    });
    expect(noStatus.ok && noStatus.event.kind).toBe('resolved');
  });
});
