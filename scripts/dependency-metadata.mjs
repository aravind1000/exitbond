// Read-only registry metadata collection. No install or moving dependency selection.
const names = [
  'react-dom',
  '@types/react',
  '@types/react-dom',
  '@types/node',
  '@types/pg',
  '@types/sanitize-html',
  '@fastify/swagger',
  '@fastify/cookie',
  '@fastify/helmet',
  '@fastify/rate-limit',
  '@prisma/client',
  '@prisma/adapter-pg',
  'pg',
  'bullmq',
  'ioredis',
  'jose',
  'zod',
  'sanitize-html',
  'age-encryption',
  '@aws-sdk/client-s3',
  '@aws-sdk/client-sts',
  '@aws-sdk/client-kms',
  '@aws-sdk/client-iam',
  '@aws-sdk/lib-storage',
  'stripe',
  'viem',
  'wagmi',
  'tailwindcss',
  '@tailwindcss/postcss',
  '@playwright/test',
  '@axe-core/playwright',
  'fast-check',
  'tsx',
  '@biomejs/biome',
  'solc',
  '@openzeppelin/contracts',
  'openapi-typescript',
];
const results = await Promise.all(
  names.map(async (name) => {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    const metadata = await response.json();
    const version = name.startsWith('@prisma/') ? '7.10.0' : metadata['dist-tags'].latest;
    return { name, version, engines: metadata.versions[version]?.engines };
  }),
);
console.log(JSON.stringify({ retrievedAt: new Date().toISOString(), results }, null, 2));
