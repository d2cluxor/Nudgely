import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@nudgely/core', '@nudgely/adapters'],
  poweredByHeader: false,
  // Contact CSV imports and inbox attachments (PDFs up to 16 MB) post files to server actions.
  experimental: { serverActions: { bodySizeLimit: '17mb' } },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
        ],
      },
      {
        // The service worker must always be fresh, and may only run our own scripts.
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
