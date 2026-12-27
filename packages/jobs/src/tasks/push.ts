import {
  expoPushConfigFromEnv,
  expoPushSender,
  webPushConfigFromEnv,
  webPushSender,
} from '@nudgely/adapters';
import { runPushWork, workspacesWithPushWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `push-notify`: turn queued push events (customer messages, assignments) into notifications on
 * the team's phones and computers (BUILD-PLAN B10, C10). Browser subscriptions go out as Web Push
 * (needs VAPID keys; without them the events are still worked through, so the queue never grows,
 * but nothing is sent); phone-app subscriptions go out through the Expo push service, which needs
 * no keys.
 */
let envSender: ReturnType<typeof webPushSender> | null | undefined;
function senderFromEnv() {
  if (envSender === undefined) {
    const cfg = webPushConfigFromEnv();
    envSender = cfg ? webPushSender(cfg) : null;
  }
  return envSender;
}

let envExpoSender: ReturnType<typeof expoPushSender> | undefined;
function expoSenderFromEnv() {
  return (envExpoSender ??= expoPushSender(expoPushConfigFromEnv()));
}

export const pushNotify = defineTask<{ workspaceId: string }>({
  name: 'push-notify',
  queue: 'notify',
  retries: 1,
  concurrencyKey: (p) => `push:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const send = services.pushSender ?? senderFromEnv();
    const sendExpo = services.expoPushSender ?? expoSenderFromEnv();
    const sum = await runPushWork(pool, p.workspaceId, async (t, payload) => {
      if (t.kind === 'expo') return sendExpo(t, payload);
      return send ? send(t, payload) : { status: 0, error: 'push_not_configured' };
    });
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
