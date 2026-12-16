import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['@nudgely/core', '@nudgely/adapters'],
  poweredByHeader: false,
  // Contact CSV imports post the file to a server action (≤ 25,000 rows in P1).
  experimental: { serverActions: { bodySizeLimit: '10mb' } },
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
