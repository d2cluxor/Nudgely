import { reviewsPublisher, shopifyClient, subscriptionGateways } from '@nudgely/adapters';
import { ORDER_CREATE_MUTATION, ORDER_CREATE_OPTIONS, orderIdFromGid } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import {
  pendingSubscriptionOrders,
  recordSubscriptionOrder,
  runReviewWork,
  runSubscriptionWork,
  workspacesWithReviewWork,
  workspacesWithSubscriptionWork,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';

const linkBase = () => (process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');

/**
 * G8: ask for reviews after delivery, expire old asks and publish finished reviews to Judge.me
 * (all or none, never filtered by rating). Messages are sent by the journeys runner.
 */
export const reviewsWork = defineTask<{ workspaceId: string }>({
  name: 'reviews-work',
  queue: 'commerce',
  retries: 2,
  concurrencyKey: (p) => `reviews:${p.workspaceId}`,
  idempotencyKey: (p) => `reviews-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    if (!services.vault) throw new Error('reviews-work needs the credential vault');
    const r = await runReviewWork(pool, services.vault, reviewsPublisher(), p.workspaceId, {
      linkBase: linkBase(),
      photoSecret: process.env.MEDIA_LINK_SECRET || null,
    });
    if (r.asked) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (r.asked + r.expired + r.pushed + r.pushFailed + r.pushSkipped)
      log(r.pushFailed ? 'warn' : 'info', 'reviews work', { workspaceId: p.workspaceId, ...r });
  },
});

export const reviewsSweep: ScheduleDef = {
  name: 'reviews-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 2,
  catchUpMinutes: 15,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithReviewWork(pool, 1000))
      enqueue(reviewsWork, { workspaceId });
  },
};

/** G10: subscription webhooks, mandates, reminders, charges, retries and customer actions. */
export const subscriptionsWork = defineTask<{ workspaceId: string }>({
  name: 'subscriptions-work',
  queue: 'commerce',
  retries: 2,
  concurrencyKey: (p) => `subs:${p.workspaceId}`,
  idempotencyKey: (p) => `subscriptions-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    if (!services.vault) throw new Error('subscriptions-work needs the credential vault');
    const r = await runSubscriptionWork(
      pool,
      services.vault,
      subscriptionGateways(),
      p.workspaceId,
      {
        linkBase: linkBase(),
      },
    );
    // Confirmations, links and reminders are queued messages: send them now.
    enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (r.charged || r.webhooks) enqueue(subscriptionOrders, { workspaceId: p.workspaceId });
    if (Object.values(r).some((n) => n > 0))
      log(r.rejected || r.failed ? 'warn' : 'info', 'subscriptions work', {
        workspaceId: p.workspaceId,
        ...r,
      });
  },
});

/** A Shopify order for every paid subscription charge, tagged as a subscription. */
export const subscriptionOrders = defineTask<{ workspaceId: string }>({
  name: 'subscription-orders',
  queue: 'commerce',
  retries: 2,
  concurrencyKey: (p) => `subs-orders:${p.workspaceId}`,
  idempotencyKey: (p) => `subscription-orders:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('subscription-orders needs the credential vault');
    const batch = await pendingSubscriptionOrders(pool, services.vault, p.workspaceId);
    if (!batch) return;
    const shopify = shopifyClient();
    let created = 0;
    for (const o of batch.orders) {
      try {
        const d = await shopify.graphql<{
          orderCreate: { order: { id: string } | null; userErrors: Array<{ message: string }> };
        }>(batch.shop, batch.token, ORDER_CREATE_MUTATION, {
          order: o.input,
          options: { ...ORDER_CREATE_OPTIONS },
        });
        const id = orderIdFromGid(d.orderCreate.order?.id);
        if (id) {
          await recordSubscriptionOrder(pool, p.workspaceId, o.chargeId, { orderId: id });
          created++;
        } else
          await recordSubscriptionOrder(pool, p.workspaceId, o.chargeId, {
            error:
              d.orderCreate.userErrors.map((e) => e.message).join('; ') ||
              'Shopify did not create the order.',
            final: true,
          });
      } catch (err) {
        const pe = err instanceof ProviderError ? err : null;
        await recordSubscriptionOrder(pool, p.workspaceId, o.chargeId, {
          error:
            pe?.kind === 'auth_expired'
              ? 'Shopify refused the store token (reinstall the app to grant order access).'
              : (pe?.providerCode ?? 'Shopify could not be reached.'),
          final: pe ? !pe.retryable : false,
        });
      }
    }
    log('info', 'subscription orders', {
      workspaceId: p.workspaceId,
      created,
      total: batch.orders.length,
    });
  },
});

export const subscriptionsSweep: ScheduleDef = {
  name: 'subscriptions-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithSubscriptionWork(pool, 1000)) {
      enqueue(subscriptionsWork, { workspaceId });
      enqueue(subscriptionOrders, { workspaceId });
    }
  },
};
