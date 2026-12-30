import { platformBillingFromEnv } from '@nudgely/adapters';
import {
  checkOpenPayments,
  runBillingLifecycle,
  workspacesForBilling,
  workspacesWithOpenPayments,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { emailBillingNotices } from './fair-billing';

/** `billing-payments`: asks Razorpay about a workspace's open plan and top-up payments. */
export const billingPaymentsCheck = defineTask<{ workspaceId: string }>({
  name: 'billing-payments',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => `billing:${p.workspaceId}`,
  idempotencyKey: (p) => `billing-payments:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const { gateway, supplier } = platformBillingFromEnv();
    const r = await checkOpenPayments(pool, p.workspaceId, { gateway, supplier });
    if (r.paid || r.failed)
      log('info', 'billing payments checked', { workspaceId: p.workspaceId, ...r });
  },
});

/** `billing-lifecycle`: trial end, renewal reminders, and what pauses when a plan is unpaid. */
export const billingLifecycle = defineTask<{ workspaceId: string }>({
  name: 'billing-lifecycle',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => `billing:${p.workspaceId}`,
  idempotencyKey: (p) => `billing-lifecycle:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const r = await runBillingLifecycle(pool, p.workspaceId);
    // F4: trial and renewal reminders go by email too, not only in-app.
    if (r.notices.length) await emailBillingNotices(pool, p.workspaceId, r.notices, services, log);
    if (r.changed || r.reminded)
      log('info', 'billing lifecycle', {
        workspaceId: p.workspaceId,
        hold: r.hold,
        status: r.status,
        reminded: r.reminded,
      });
  },
});

/** Every 5 minutes: open payments (the merchant may have paid and closed the tab). */
export const billingPaymentsSweep: ScheduleDef = {
  name: 'billing-payments-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithOpenPayments(pool, 500))
      enqueue(billingPaymentsCheck, { workspaceId });
  },
};

/** Hourly: workspaces whose trial or paid period ends within 7 days or has ended. */
export const billingLifecycleSweep: ScheduleDef = {
  name: 'billing-lifecycle-sweep',
  cron: '7 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 120,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesForBilling(pool, 1000))
      enqueue(billingLifecycle, { workspaceId });
  },
};
