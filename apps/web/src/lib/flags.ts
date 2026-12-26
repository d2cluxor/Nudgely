/** Simulated WhatsApp numbers for dev and demos (never in production unless explicitly set). */
export function sandboxChannelEnabled(): boolean {
  return process.env.ENABLE_SANDBOX_CHANNEL === '1';
}

/** Local development only: webhook endpoints on localhost, private addresses and any port. */
export function webhooksAllowPrivateNetwork(): boolean {
  return process.env.WEBHOOKS_ALLOW_PRIVATE_NETWORK === '1';
}

/** In-memory Gorgias/Freshdesk for dev and e2e: tickets get made-up ids, nothing leaves. */
export function helpdeskSandboxEnabled(): boolean {
  return process.env.HELPDESK_SANDBOX === '1';
}
