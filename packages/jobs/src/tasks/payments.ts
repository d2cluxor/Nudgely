import {
  contextForAccount,
  isSandbox,
  paymentGateways,
  whatsAppProviderFor,
} from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  reconcileWaPayments,
  runPaymentLinkWork,
  runWaPaymentWork,
  workspacesWithWaReconcileWork,
  sendAccount,
  workspacesWithPaymentWork,
  workspacesWithWaPaymentWork,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef, type TaskContext } from '../task';
import { journeysAdvance } from './journeys';

const linkBase = () => (process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');

/**
 * `payment-links-work`: create the gateway links (Razorpay, Cashfree or PayU) journeys asked for,
 * check open ones for payment, and send and check refunds. A payment raises `payment_link.paid`;
 * the journeys task then moves the order on.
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
    const gateways = services.paymentGateway ?? paymentGateways();
    const sum = await runPaymentLinkWork(pool, services.vault, gateways, p.workspaceId, {
      limit: 50,
      deadlineMs: 45_000,
      linkBase: linkBase(),
    });
    if (sum.paid) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    const done = sum.created + sum.paid + sum.closed + sum.failed;
    if (done + sum.refundsSent + sum.refundsDone + sum.refundsFailed)
      log(sum.failed || sum.refundsFailed ? 'warn' : 'info', 'payment links', {
        workspaceId: p.workspaceId,
        ...sum,
      });
  },
});

/** Every minute: links to create at the gateway, due a payment check, or refunds to check. */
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

const NO_CREDENTIALS = {
  use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')),
};

/**
 * `wa-payments-work`: look "Review and pay" payments up at Meta (webhooks only make it look
 * sooner), mark confirmed ones paid and update the order card, and expire old requests.
 */
export const waPaymentsWork = defineTask<{ workspaceId: string }>({
  name: 'wa-payments-work',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `wa-payments:${p.workspaceId}`,
  idempotencyKey: (p) => `wa-payments-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const sum = await runWaPaymentWork(
      pool,
      p.workspaceId,
      async ({ channelAccountId, configurationName, referenceId }) => {
        if (!services.vault) throw new Error('wa-payments-work needs the credential vault');
        const a = await sendAccount(pool, services.vault, p.workspaceId, channelAccountId);
        if (!a) return null;
        const ctx: AdapterContext = isSandbox(a.provider)
          ? {
              workspaceId: p.workspaceId,
              channelAccountId,
              requestId: crypto.randomUUID(),
              credentials: NO_CREDENTIALS,
            }
          : contextForAccount(p.workspaceId, a);
        return whatsAppProviderFor(a.provider).getPayment(ctx, configurationName, referenceId);
      },
      { limit: 50, deadlineMs: 45_000 },
    );
    if (sum.checked)
      log(sum.errors ? 'warn' : 'info', 'whatsapp payments', {
        workspaceId: p.workspaceId,
        ...sum,
      });
  },
});

/** Every minute: payments due a lookup, or past their expiry. */
export const waPaymentsSweep: ScheduleDef = {
  name: 'wa-payments-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithWaPaymentWork(pool, 1000))
      enqueue(waPaymentsWork, { workspaceId });
  },
};

/** Meta's payment lookup for one workspace (the sandbox simulates it in the db layer). */
function metaPaymentLookup(
  workspaceId: string,
  { pool, services }: Pick<TaskContext, 'pool' | 'services'>,
) {
  return async ({
    channelAccountId,
    configurationName,
    referenceId,
  }: {
    channelAccountId: string;
    configurationName: string;
    referenceId: string;
  }) => {
    if (!services.vault) throw new Error('wa-payments-reconcile needs the credential vault');
    const a = await sendAccount(pool, services.vault, workspaceId, channelAccountId);
    if (!a) return null;
    const ctx: AdapterContext = isSandbox(a.provider)
      ? {
          workspaceId,
          channelAccountId,
          requestId: crypto.randomUUID(),
          credentials: NO_CREDENTIALS,
        }
      : contextForAccount(workspaceId, a);
    return whatsAppProviderFor(a.provider).getPayment(ctx, configurationName, referenceId);
  };
}

/**
 * `wa-payments-reconcile` (G12): once a day, look every paid or expired in-chat payment of the
 * last three days up at Meta again: late payments on expired requests become paid (and the order
 * card moves on), and paid ones Meta no longer reports for that amount are flagged.
 */
export const waPaymentsReconcile = defineTask<{ workspaceId: string }>({
  name: 'wa-payments-reconcile',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `wa-payments:${p.workspaceId}`,
  idempotencyKey: (p) => `wa-payments-reconcile:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const sum = await reconcileWaPayments(
      pool,
      p.workspaceId,
      metaPaymentLookup(p.workspaceId, { pool, services }),
      {
        limit: 200,
        deadlineMs: 45_000,
      },
    );
    if (sum.checked)
      log(sum.mismatch || sum.errors ? 'warn' : 'info', 'whatsapp payments reconciled', {
        workspaceId: p.workspaceId,
        ...sum,
      });
  },
});

/** Daily at 02:47 IST: brands with in-chat payments to reconcile. */
export const waPaymentsReconcileNightly: ScheduleDef = {
  name: 'wa-payments-reconcile-nightly',
  cron: '17 21 * * *',
  offsetMinutes: 0,
  catchUpMinutes: 180,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithWaReconcileWork(pool, 1000))
      enqueue(waPaymentsReconcile, { workspaceId });
  },
};
