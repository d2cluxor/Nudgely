import { voiceBrain, voicePipelineFor, whatsAppProviderFor } from '@nudgely/adapters';
import {
  planVoiceCalls,
  runVoiceAgent,
  workspacesWithVoiceAgent,
  workspacesWithVoiceWork,
  type VoiceDeps,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef, type TaskServices } from '../task';

/** The voice agent's outside world, from the worker's environment. Null when the vault is missing. */
function deps(services: TaskServices): VoiceDeps | null {
  if (!services.vault) return null;
  const rate = Number(process.env.VOICE_AGENT_INR_PER_MINUTE);
  return {
    vault: services.vault,
    providers: whatsAppProviderFor,
    pipelineFor: voicePipelineFor,
    brain: services.voiceBrain ?? voiceBrain(),
    baseUrl: process.env.APP_BASE_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3000',
    // Sandbox sessions never call back, so a missing secret only matters with a real gateway.
    secret: process.env.VOICE_GATEWAY_SECRET || 'sandbox-voice-secret',
    ...(Number.isFinite(rate) && rate >= 0 && process.env.VOICE_AGENT_INR_PER_MINUTE
      ? { ratePerMinute: rate }
      : {}),
  };
}

/** H2: pick up, dial, relay, hang up and close AI voice calls for one brand. */
export const voiceAgentRun = defineTask<{ workspaceId: string }>({
  name: 'voice-agent-run',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `voice:${p.workspaceId}`,
  idempotencyKey: (p) => `voice-agent-run:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const d = deps(services);
    if (!d) return;
    const r = await runVoiceAgent(pool, d, p.workspaceId);
    if (r.pickedUp || r.dialled || r.finalized || r.errors)
      log('info', 'voice agent run', { workspaceId: p.workspaceId, ...r });
  },
});

/** A ringing customer call must be picked up within seconds, so this polls every 3 s. */
export const voiceAgentSweep: ScheduleDef = {
  name: 'voice-agent-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 2,
  pollEverySeconds: 3,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithVoiceWork(pool, 1000))
      enqueue(voiceAgentRun, { workspaceId });
  },
};

/** Queue outbound calls (COD confirmation, address check, delivery failed, abandoned cart). */
export const voiceAgentPlan = defineTask<{ workspaceId: string }>({
  name: 'voice-agent-plan',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `voice-plan:${p.workspaceId}`,
  idempotencyKey: (p) => `voice-agent-plan:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const n = await planVoiceCalls(pool, p.workspaceId);
    if (n) log('info', 'voice calls queued', { workspaceId: p.workspaceId, queued: n });
  },
});

export const voiceAgentPlanSweep: ScheduleDef = {
  name: 'voice-agent-plan-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithVoiceAgent(pool, 2000))
      enqueue(voiceAgentPlan, { workspaceId });
  },
};
