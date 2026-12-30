import {
  attributeOrder,
  ordersNeedingAttribution,
  processLinkClicks,
  workspacesWithPendingClicks,
  mapLinkEvents,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** Turn one workspace's raw clicks into clicked events and attribution touches (doc 14 §4.2). */
export const linkClicksProcess = defineTask<{ workspaceId: string }>({
  name: 'link-clicks-process',
  queue: 'analytics',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `link-clicks:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    let total = 0;
    let touches = 0;
    for (let i = 0; i < 20; i++) {
      const r = await processLinkClicks(pool, p.workspaceId, 1000);
      total += r.processed;
      touches += r.touches;
      if (r.processed < 1000) break;
    }
    // A6: a short link opened after Meta's click event arrived can now be matched to it.
    const mapped = total ? await mapLinkEvents(pool, p.workspaceId) : null;
    if (total)
      log('info', 'clicks processed', {
        workspaceId: p.workspaceId,
        clicks: total,
        touches,
        metaEventsMatched: mapped ? mapped.byClickId + mapped.byToken + mapped.byTime : 0,
      });
  },
});

/** `conversion-match` in doc 04 §7: (re)attribute one order. */
export const orderAttribute = defineTask<{ workspaceId: string; orderId: string }>({
  name: 'order-attribute',
  queue: 'analytics',
  retries: 3,
  concurrencyKey: (p) => p.orderId,
  idempotencyKey: (p) => `order-attribute:${p.orderId}`,
  parse: uuidPayload('workspaceId', 'orderId'),
  async run(p, { pool }) {
    await attributeOrder(pool, p.workspaceId, p.orderId);
  },
});

/** Every minute: workspaces with new clicks. */
export const linkClicksSweep: ScheduleDef = {
  name: 'link-clicks-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingClicks(pool, 500))
      enqueue(linkClicksProcess, { workspaceId });
  },
};

/** Every 5 minutes: orders new or changed recently, plus a second pass 15 min after each order. */
export const attributionSweep: ScheduleDef = {
  name: 'attribution-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 30,
  async run({ pool, enqueue, log }) {
    const due = await ordersNeedingAttribution(pool, 2000);
    for (const d of due) enqueue(orderAttribute, d);
    if (due.length) log('info', 'orders to attribute', { count: due.length });
  },
};
