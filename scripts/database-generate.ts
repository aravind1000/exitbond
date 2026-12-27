import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const internals = require('@prisma/internals') as typeof import('@prisma/internals');
const registry =
  require('@prisma/client-generator-registry') as typeof import('@prisma/client-generator-registry');
for (const name of ['@prisma/internals', '@prisma/client-generator-registry', '@prisma/client']) {
  const installed = JSON.parse(await readFile(resolve('node_modules', name, 'package.json'), 'utf8')) as {
    version: string;
  };
  if (installed.version !== '7.10.0')
    throw new Error('Code-generation adapter requires reviewed exact Prisma 7.10.0 packages');
}
// Prisma CLI prefetches a native migration engine even for Rust-free generation.
// Use the identical official exported generator + WASM schema parser directly.
// No node_modules changes, binary stand-in, validation bypass or handwritten generated client.
const context = await internals.loadSchemaContext({
  schemaPath: { cliProvidedPath: resolve('packages/db/prisma/schema.prisma') },
  printLoadMessage: true,
});
const generators = await internals.getGenerators({
  schemaContext: context,
  registry: registry.createDefaultRegistry('prisma').toInternal(),
  skipDownload: true,
  allowNoModels: false,
  cliCommand: 'prisma',
});
try {
  for (const generator of generators) {
    await generator.generate();
    console.log('Generated Prisma client with official 7.10.0 WASM validation and driver-adapter runtime');
  }
} finally {
  for (const generator of generators) generator.stop();
}
