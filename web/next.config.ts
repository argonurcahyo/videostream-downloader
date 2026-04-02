import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Allow the Next.js dev server to be reached from the extension popup
  // (extension pages are chrome-extension:// origins)
  async headers() {
    return [
      {
        source: '/api/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin',  value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type' },
        ],
      },
    ];
  },
};

export default nextConfig;
