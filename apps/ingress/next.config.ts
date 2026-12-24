import type { NextConfig } from 'next';

// Separate Vercel project for provider webhooks and /l/:code redirects (doc 00 §6.5, doc 04 §5.3).
// It connects to Postgres as a login role that is a member of app_ingress only (insert into inbound_events).
const nextConfig: NextConfig = {
  transpilePackages: ['@nudgely/crypto', '@nudgely/db', '@nudgely/core', '@nudgely/adapters'],
  serverExternalPackages: ['pg'],
  poweredByHeader: false,
};

export default nextConfig;
