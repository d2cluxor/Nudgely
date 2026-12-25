import { webPushConfigFromEnv, webPushSender } from '@nudgely/adapters';
import { runPushWork, workspacesWithPushWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `push-notify`: turn queued push events (customer messages, assignments) into Web Push
 * notifications on the team's phones and computers (BUILD-PLAN B10). Without VAPID keys the
 * events are still worked through, so the queue never grows, but nothing is sent.
 */
let envSender: ReturnType<typeof webPushSender> | null | undefined;
function senderFromEnv() {
  if (envSender === undefined) {
    const cfg = webPushConfigFromEnv();
    envSender = cfg ? webPushSender(cfg) : null;
  }
  return envSender;
}

export const pushNotify = defineTask<{ workspaceId: string }>({
  name: 'push-notify',
  queue: 'notify',
  retries: 1,
  concurrencyKey: (p) => `push:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const send = services.pushSender ?? senderFromEnv();
    const sum = await runPushWork(pool, p.workspaceId, async (t, payload) =>
      send ? send(t, payload) : { status: 0, error: 'push_not_configured' },
    );
    if (sum.events)
      log(sum.failed ? 'warn' : 'info', 'push notifications', {
        workspaceId: p.workspaceId,
        configured: Boolean(send),
        ...sum,
      });
  },
});

/** Every minute: anything the immediate runs missed (postponed for the AI assistant, retries). */
export const pushNotifySweep: ScheduleDef = {
  name: 'push-notify-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPushWork(pool, 1000))
      enqueue(pushNotify, { workspaceId });
  },
};
