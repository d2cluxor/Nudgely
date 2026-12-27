import type { NextConfig } from 'next';
import { webStaticHeaders } from './src/lib/security-headers';

const nextConfig: NextConfig = {
  transpilePackages: ['@nudgely/core', '@nudgely/adapters'],
  poweredByHeader: false,
  // Contact CSV imports and inbox attachments (PDFs up to 16 MB) post files to server actions.
  experimental: { serverActions: { bodySizeLimit: '17mb' } },
  // Pages also get a per-request Content-Security-Policy from src/proxy.ts.
  async headers() {
    return webStaticHeaders(process.env.NODE_ENV === 'production');
  },
};

export default nextConfig;
