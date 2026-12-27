import type { NextConfig } from 'next';
import { ingressHeaders } from './src/lib/security-headers';

// Separate Vercel project for provider webhooks and /l/:code redirects (doc 00 §6.5, doc 04 §5.3).
// It connects to Postgres as a login role that is a member of app_ingress only (insert into inbound_events).
const nextConfig: NextConfig = {
  transpilePackages: ['@nudgely/crypto', '@nudgely/db', '@nudgely/core', '@nudgely/adapters'],
  serverExternalPackages: ['pg'],
  poweredByHeader: false,
  async headers() {
    return ingressHeaders(process.env.NODE_ENV === 'production');
  },
};

export default nextConfig;
