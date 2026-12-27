import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const directory = resolve('dist/settlement');
await mkdir(directory, { recursive: true });
const result = await build({
  entryPoints: ['contracts/scripts/customer-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: resolve(directory, 'customer-settlement.mjs'),
  metafile: true,
  legalComments: 'eof',
  minifySyntax: true,
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  banner: {
    js: "import {createRequire as exitbondCreateRequire} from 'node:module'; const require=exitbondCreateRequire(import.meta.url);",
  },
});
const bytes = await readFile(resolve(directory, 'customer-settlement.mjs'));
const packageRoots = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const normalized = input.replaceAll('\\', '/'),
    marker = normalized.lastIndexOf('node_modules/');
  if (marker < 0) continue;
  const tail = normalized.slice(marker + 13).split('/'),
    name = tail[0]?.startsWith('@') ? tail.slice(0, 2).join('/') : tail[0];
  if (name) packageRoots.add(resolve(normalized.slice(0, marker + 13), name));
}
const bundledDependencies = [],
  notices = [];
for (const root of [...packageRoots].sort()) {
  const metadata = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const licenses = (await readdir(root)).filter((name) =>
    /^(LICENSE|LICENCE|COPYING|NOTICE)([.-]|$)/i.test(name),
  );
  if (!licenses.length) throw new Error('BUNDLED_DEPENDENCY_LICENSE_MISSING:' + metadata.name);
  bundledDependencies.push({
    name: metadata.name,
    version: metadata.version,
    license: metadata.license ?? 'SEE_INCLUDED_LICENSE',
  });
  for (const file of licenses)
    notices.push(
      metadata.name +
        '@' +
        metadata.version +
        ' / ' +
        file +
        '\n' +
        (await readFile(resolve(root, file), 'utf8')),
    );
}
const manifest = {
  format: 'exitbond-customer-cli-v1',
  runtime: 'Node.js24.21.0 LTS or separately verified compatible patched24.x',
  entrypoint: 'customer-settlement.mjs',
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length,
  dependenciesBundled: true,
  platformApiDependency: false,
  inputModules: Object.keys(result.metafile.inputs).length,
  bundledDependencies,
  externalImports: result.metafile.outputs['dist/settlement/customer-settlement.mjs']?.imports ?? [],
};
if (manifest.externalImports.some((item) => !isBuiltin(item.path)))
  throw new Error(
    'CUSTOMER_BUNDLE_HAS_EXTERNAL_PACKAGE_DEPENDENCY:' +
      manifest.externalImports
        .filter((item) => !isBuiltin(item.path))
        .map((item) => item.path)
        .join(','),
  );
await writeFile(resolve(directory, 'distribution.json'), JSON.stringify(manifest, null, 2));
await writeFile(resolve(directory, 'README.md'), await readFile('contracts/scripts/customer-settlement-guide.md'));
await writeFile(resolve(directory, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'));
const publicDirectory = resolve('apps/web/public/downloads');
await mkdir(publicDirectory, { recursive: true });
for (const name of ['customer-settlement.mjs', 'distribution.json', 'README.md', 'THIRD_PARTY_NOTICES.txt'])
  await copyFile(resolve(directory, name), resolve(publicDirectory, name));
console.log(JSON.stringify({ directory, ...manifest }, null, 2));
