import 'server-only';
import { voiceBrain, voicePipelineFor, whatsAppProviderFor } from '@nudgely/adapters';
import type { VoiceDeps } from '@nudgely/db';
import { credentialVault } from './keys';

/** The AI voice agent's outside world for the web app (turn and event routes, test calls). */
export function voiceDeps(): VoiceDeps {
  const rate = Number(process.env.VOICE_AGENT_INR_PER_MINUTE);
  return {
    vault: credentialVault(),
    providers: whatsAppProviderFor,
    pipelineFor: voicePipelineFor,
    brain: voiceBrain(),
    baseUrl: process.env.APP_BASE_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3000',
    secret: process.env.VOICE_GATEWAY_SECRET ?? '',
    ...(process.env.VOICE_AGENT_INR_PER_MINUTE && Number.isFinite(rate) && rate >= 0
      ? { ratePerMinute: rate }
      : {}),
  };
}
