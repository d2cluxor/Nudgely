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
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
