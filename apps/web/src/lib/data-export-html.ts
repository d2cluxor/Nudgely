import type { ContactDataExport } from '@nudgely/db';

/**
 * A standalone, readable copy of a data access export (FR-ERA-008) that a merchant can send to
 * the customer or print. Plain HTML with inline styles and no scripts, so it opens anywhere.
 */
const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const when = (iso: string | null | undefined) => (iso ? fmt.format(new Date(iso)) : '—');
const words = (v: string | null | undefined) => (v ? v.replace(/_/g, ' ') : '—');
const CHANNEL: Record<string, string> = {
  whatsapp: 'WhatsApp',
  email: 'Email',
  sms: 'SMS',
  rcs: 'RCS',
};
const PURPOSE: Record<string, string> = {
  marketing: 'Offers',
  transactional: 'Order updates',
  service: 'Service',
};

const STATUS: Record<string, string> = {
  granted: 'Agreed',
  withdrawn: 'Withdrawn',
  unknown: 'Not asked',
};
const ACTION: Record<string, string> = {
  grant: 'Agreed',
  withdraw: 'Withdrew',
  reconfirm: 'Confirmed again',
};
const HOW: Record<string, string> = {
  csv_import_declared: 'From a contact list the business uploaded',
  import: 'From a contact list the business uploaded',
  manual_by_member: 'Recorded by the business’s team',
  checkout_checkbox: 'Checkbox at checkout',
  shopify_customer_accepts_marketing: 'Marketing choice in the online store',
  order_placed_with_phone: 'Placing an order with this number or email',
  inbound_opt_in_keyword: 'Your WhatsApp message asking to subscribe',
  inbound_opt_out_keyword: 'Your WhatsApp message asking to stop',
  keyword_reply: 'Your WhatsApp reply',
  erasure: 'Your request to delete your data',
};

function table(headers: string[], rows: unknown[][], empty: string): string {
  if (!rows.length) return `<p class="muted">${esc(empty)}</p>`;
  return `<table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

function section(title: string, body: string): string {
  return `<section><h2>${esc(title)}</h2>${body}</section>`;
}

export function dataExportHtml(d: ContactDataExport): string {
  const c = d.contact;
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Customer';
  const details: [string, unknown][] = [
    ['Name', [c.firstName, c.lastName].filter(Boolean).join(' ') || '—'],
    ['Phone', c.phone ?? '—'],
    ['Email', c.email ?? '—'],
    ['City', c.city ?? '—'],
    ['Country', c.countryCode ?? '—'],
    ['Language', c.language ?? '—'],
    ['Tags', c.tags.length ? c.tags.join(', ') : '—'],
    ['Customer group', words(c.customerGroup)],
    ['Orders', c.totalOrders],
    ['Total spent', `₹${Number(c.totalSpent).toLocaleString('en-IN')}`],
    ['First recorded', when(c.addedOn)],
    ...Object.entries(c.otherDetails).map(
      ([k, v]) => [words(k), typeof v === 'string' ? v : JSON.stringify(v)] as [string, unknown],
    ),
  ];
  const parts = [
    section(
      'Your details',
      `<dl>${details.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`,
    ),
    section(
      'Phone numbers, emails and store IDs',
      table(
        ['Type', 'Value', 'Recorded'],
        d.identities.map((i) => [words(i.type), i.value ?? '—', when(i.addedOn)]),
        'None on file.',
      ),
    ),
    section(
      'What you agreed to now',
      table(
        ['Channel', 'Messages', 'Status', 'Since'],
        d.consents.map((k) => [
          CHANNEL[k.channel] ?? k.channel,
          PURPOSE[k.purpose] ?? k.purpose,
          STATUS[k.status] ?? words(k.status),
          when(k.since),
        ]),
        'No choices recorded.',
      ),
    ),
    section(
      'History of your choices',
      table(
        ['When', 'Channel', 'Messages', 'Change', 'How', 'What you were told'],
        d.consentHistory.map((e) => [
          when(e.at),
          CHANNEL[e.channel] ?? e.channel,
          PURPOSE[e.purpose] ?? e.purpose,
          ACTION[e.action] ?? words(e.action),
          HOW[e.source] ?? words(e.source),
          e.noticeText ??
            (/^\d+$/.test(e.noticeVersion) ? `Notice version ${e.noticeVersion}` : '—'),
        ]),
        'No changes recorded.',
      ),
    ),
    section(
      'Messages sent to you',
      table(
        ['When', 'Channel', 'Type', 'Message', 'Status', 'Delivered', 'Read', 'Note'],
        d.messages.map((m) => [
          when(m.at),
          CHANNEL[m.channel] ?? m.channel,
          PURPOSE[m.purpose] ?? m.purpose,
          [m.message, m.from].filter(Boolean).join(' · ') || '—',
          words(m.status),
          when(m.deliveredAt),
          when(m.readAt),
          m.note ?? '',
        ]),
        'No messages.',
      ),
    ),
    section(
      'Messages you sent',
      table(
        ['When', 'Type', 'Text'],
        d.replies.map((r) => [when(r.at), words(r.type), r.text ?? '—']),
        'None.',
      ),
    ),
    section(
      'Orders',
      table(
        ['Order', 'Placed', 'Total', 'Payment', 'Payment status', 'Delivery', 'Cancelled'],
        d.orders.map((o) => [
          o.orderNumber ?? '—',
          when(o.placedAt),
          `${o.currency} ${o.total}`,
          words(o.paymentMethod),
          words(o.paymentStatus),
          words(o.fulfilmentStatus),
          o.cancelledAt ? when(o.cancelledAt) : '',
        ]),
        'No orders.',
      ),
    ),
    section(
      'Unfinished checkouts',
      table(
        ['Started', 'Total', 'Status', 'Completed'],
        d.checkouts.map((k) => [
          when(k.startedAt),
          k.total ? `${k.currency ?? ''} ${k.total}` : '—',
          words(k.status),
          when(k.completedAt),
        ]),
        'None.',
      ),
    ),
    section(
      'Automated message series',
      table(
        ['Series', 'Status', 'Started', 'Ended', 'Why it ended'],
        d.journeys.map((j) => [
          j.journey,
          words(j.status),
          when(j.enteredAt),
          when(j.exitedAt),
          words(j.exitReason),
        ]),
        'None.',
      ),
    ),
    section(
      'Customer lists you are in',
      table(
        ['List', 'Added'],
        d.segments.map((s) => [s.name, when(s.addedAt)]),
        'None.',
      ),
    ),
    section(
      'Where this data came from and who handles it',
      `<h3>Sources</h3><ul>${(d.sources.length ? d.sources : ['Not recorded'])
        .map((s) => `<li>${esc(s)}</li>`)
        .join('')}</ul><h3>Handled by</h3><ul>${d.sharedWith
        .map((s) => `<li>${esc(s)}</li>`)
        .join('')}</ul>`,
    ),
  ];
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(`Your data held by ${d.business}`)}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1a1a1a;max-width:960px;margin:24px auto;padding:0 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}h3{font-size:14px;margin:12px 0 4px}
.muted{color:#5c5c5c}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top}
th{background:#f6f6f6}dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 24px;margin:0}dt{color:#5c5c5c}dd{margin:0;word-break:break-word}
@media print{body{margin:0}h2{break-after:avoid}tr{break-inside:avoid}}
</style></head><body>
<h1>${esc(`Your data held by ${d.business}`)}</h1>
<p class="muted">${esc(`Prepared for ${name} on ${when(d.exportedAt)} (India time). This is everything ${d.business} holds about you in Nudgely, its messaging tool. Message wording is not repeated here; you received those messages.`)}</p>
${parts.join('\n')}
</body></html>`;
}
