import type { PayRequestRow } from '@nudgely/db';
import type { PayRequestView } from '@/components/pay-request';

const when = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

/** A payment request as the inbox and the Payments page show it. */
export function payView(r: PayRequestRow, slug: string): PayRequestView {
  const items = r.items.map((i) => `${i.name} ×${i.quantity}`);
  return {
    id: r.id,
    referenceId: r.referenceId,
    contactName: r.contactName ?? r.contactPhone,
    contactHref: r.contactId ? `/w/${slug}/inbox?c=${r.contactId}` : null,
    itemsText:
      items.length > 3
        ? `${items.slice(0, 3).join(', ')} +${items.length - 3} more`
        : items.join(', '),
    totalPaise: r.totalPaise,
    status: r.status,
    orderStatus: r.orderStatus,
    method: r.method,
    lastError: r.lastError,
    checkError: r.checkError,
    sandbox: r.sandbox,
    when: when(r.paidAt ?? r.createdAt),
  };
}
