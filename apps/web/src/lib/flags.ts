/** Simulated WhatsApp numbers for dev and demos (never in production unless explicitly set). */
export function sandboxChannelEnabled(): boolean {
  return process.env.ENABLE_SANDBOX_CHANNEL === '1';
}
