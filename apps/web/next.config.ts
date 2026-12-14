import type { NextConfig } from 'next';

/**
 * Dev origins allowed to reach the Next dev server (L7). No host-specific
 * LAN addresses in git: set VOW_ALLOWED_DEV_ORIGINS to a comma-separated
 * list (e.g. "192.168.1.20,192.168.1.20:3000") when developing from
 * another machine on the LAN.
 */
const allowedDevOrigins = [
  'localhost',
  'localhost:3000',
  ...(process.env.VOW_ALLOWED_DEV_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
];

const nextConfig: NextConfig = {
  transpilePackages: ['@vow/orchestrator'],
  serverExternalPackages: ['@kubernetes/client-node', 'yaml'],
  allowedDevOrigins,
  experimental: {
    agentUpgrade: 'security',
  },
};

export default nextConfig;
