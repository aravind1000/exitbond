import type { NextConfig } from 'next';

const api = process.env.EXITBOND_API_ORIGIN || 'http://127.0.0.1:4310';
if (process.env.NODE_ENV === 'production' && !process.env.EXITBOND_API_ORIGIN) {
  throw new Error('EXITBOND_API_ORIGIN must be explicitly configured for production-mode build/start.');
}
const config: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  async rewrites() {
    return [
      { source: '/api/:path*', destination: api + '/api/:path*' },
      { source: '/auth/:path*', destination: api + '/auth/:path*' },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};
export default config;
