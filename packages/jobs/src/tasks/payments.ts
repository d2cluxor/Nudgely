import { razorpayProvider } from '@nudgely/adapters';
import type { PaymentGatewayProvider } from '@nudgely/core/ports';
import { runPaymentLinkWork, workspacesWithPaymentWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';

const linkBase = () => (process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');

/**
 * `payment-links-work`: create the Razorpay links journeys asked for and check open ones for
 * payment. A payment raises `payment_link.paid`; the journeys task then moves the order on.
 */
export const paymentLinksWork = defineTask<{ workspaceId: string }>({
  name: 'payment-links-work',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `payments:${p.workspaceId}`,
  idempotencyKey: (p) => `payment-links-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    if (!services.vault) throw new Error('payment-links-work needs the credential vault');
    const gateway: PaymentGatewayProvider = services.paymentGateway ?? razorpayProvider();
    const sum = await runPaymentLinkWork(pool, services.vault, gateway, p.workspaceId, {
      limit: 50,
      deadlineMs: 45_000,
      linkBase: linkBase(),
    });
    if (sum.paid) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (sum.created + sum.paid + sum.closed + sum.failed)
      log(sum.failed ? 'warn' : 'info', 'payment links', { workspaceId: p.workspaceId, ...sum });
  },
});

/** Every minute: links to create at Razorpay, or due a payment check. */
export const paymentLinksSweep: ScheduleDef = {
  name: 'payment-links-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPaymentWork(pool, 1000))
      enqueue(paymentLinksWork, { workspaceId });
  },
};
