import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const directory = resolve('dist/standing-automation');
await mkdir(directory, { recursive: true });
const result = await build({
  entryPoints: ['apps/recovery-reader/src/standing-automation-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: resolve(directory, 'standing-automation.mjs'),
  metafile: true,
  legalComments: 'eof',
  minifySyntax: true,
  banner: {
    js: "import {createRequire as exitbondCreateRequire} from 'node:module'; const require=exitbondCreateRequire(import.meta.url);",
  },
});
const roots = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const normalized = input.replaceAll('\\', '/'),
    marker = normalized.lastIndexOf('node_modules/');
  if (marker < 0) continue;
  const tail = normalized.slice(marker + 13).split('/'),
    name = tail[0]?.startsWith('@') ? tail.slice(0, 2).join('/') : tail[0];
  if (name) roots.add(resolve(normalized.slice(0, marker + 13), name));
}
const dependencies = [],
  notices = [];
for (const root of [...roots].sort()) {
  const metadata = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const names = (await readdir(root)).filter((name) =>
    /^(LICENSE|LICENCE|COPYING|NOTICE)([.-]|$)/i.test(name),
  );
  if (!names.length) throw new Error('BUNDLED_DEPENDENCY_LICENSE_MISSING:' + metadata.name);
  dependencies.push({
    name: metadata.name,
    version: metadata.version,
    license: metadata.license ?? 'SEE_INCLUDED_LICENSE',
  });
  for (const name of names)
    notices.push(
      `${metadata.name}@${metadata.version} / ${name}\n${await readFile(resolve(root, name), 'utf8')}`,
    );
}
const output = Object.values(result.metafile.outputs).find(
  (value) => value.entryPoint === 'apps/recovery-reader/src/standing-automation-cli.ts',
);
if (!output || output.imports.some((item) => !isBuiltin(item.path)))
  throw new Error('STANDING_AUTOMATION_EXTERNAL_PACKAGE_DEPENDENCY');
const bytes = await readFile(resolve(directory, 'standing-automation.mjs'));
const distribution = {
  format: 'exitbond-standing-automation-distribution-v1',
  entrypoint: 'standing-automation.mjs',
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length,
  runtime: 'Node.js 24.21.0 or separately verified compatible patched 24.x',
  dependenciesBundled: true,
  platformApiDependency: true,
  independentCustomerRecoveryKeyRequired: false,
  customerDistinctDrillKeyRemainsLocal: true,
  dependencies,
  externalImports: output.imports,
};
await writeFile(resolve(directory, 'distribution.json'), JSON.stringify(distribution, null, 2) + '\n');
await writeFile(resolve(directory, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'));
await copyFile('scripts/standing-automation-guide.md', resolve(directory, 'README.md'));
const publicDirectory = resolve('apps/web/public/downloads/standing-automation');
await mkdir(publicDirectory, { recursive: true });
for (const name of ['standing-automation.mjs', 'distribution.json', 'README.md', 'THIRD_PARTY_NOTICES.txt'])
  await copyFile(resolve(directory, name), resolve(publicDirectory, name));
console.log(JSON.stringify({ directory, ...distribution }, null, 2));
