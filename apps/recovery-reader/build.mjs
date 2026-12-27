import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
export async function buildRecoveryTool(outdir = join(root, 'apps/recovery-reader/dist')) {
  await mkdir(outdir, { recursive: true });
  const result = await build({
    entryPoints: {
      'exitbond-recovery': join(root, 'apps/recovery-reader/src/cli.ts'),
      'exitbond-migration': join(root, 'apps/recovery-reader/src/migration-cli.ts'),
    },
    outdir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: false,
    metafile: true,
    legalComments: 'external',
    banner: {
      js: "import { createRequire as _createRequire } from 'node:module'; const require = _createRequire(import.meta.url);",
    },
  });
  const forbidden = Object.keys(result.metafile.inputs).filter((path) =>
    /(?:apps\/(?:api|worker|web)|packages\/db)\//.test(path.replaceAll('\\', '/')),
  );
  if (forbidden.length) throw new Error('PLATFORM_DEPENDENCY_IN_RECOVERY_BUNDLE');
  const packages = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    if (!input.includes('node_modules')) continue;
    let directory = dirname(resolve(root, input));
    while (directory.includes('node_modules')) {
      try {
        const info = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
        if (info.name && info.version) {
          packages.set(`${info.name}@${info.version}`, { directory, info });
          break;
        }
      } catch {
        /* Walk to this dependency's package root. */
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  const notices = [];
  for (const [name, { directory, info }] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    let license = '';
    for (const filename of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'license.md', 'COPYING']) {
      try {
        license = await readFile(join(directory, filename), 'utf8');
        break;
      } catch {
        /* Check documented common notice filenames. */
      }
    }
    notices.push(
      `${name}\nDeclared license: ${JSON.stringify(info.license ?? 'See upstream package')}\n${license || 'License text unavailable in installed package; resolve before redistributing publicly.'}`,
    );
  }
  await writeFile(join(outdir, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n---\n\n'));
  await writeFile(
    join(outdir, 'bundle-inputs.json'),
    JSON.stringify(
      {
        node: process.version,
        inputs: Object.keys(result.metafile.inputs),
        thirdPartyPackages: [...packages.keys()].sort(),
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(outdir, 'README.txt'),
    'ExitBond independent recovery and scoped migration CLIs. Requires Node 24 LTS only. No npm install, platform login, API, database, or source connection is needed for local file commands.\nRun: node exitbond-recovery.mjs verify --package PATH --identity KEY_FILE --digest TRUSTED_SHA256\nRun: node exitbond-recovery.mjs serve --package PATH --identity KEY_FILE --digest TRUSTED_SHA256 --auth CUSTOMER_AUTH_JSON\nRun: node exitbond-migration.mjs prepare --grant TRUSTED_GRANT_JSON --source CUSTOMER_PACKAGE --source-digest TRUSTED_SOURCE_SHA256 --customer-identity-file CUSTOMER_KEY_FILE --out NEW_PROVIDER_PACKAGE\nRun: node exitbond-migration.mjs verify --grant TRUSTED_GRANT_JSON --package PROVIDER_PACKAGE --package-digest TRUSTED_PACKAGE_SHA256 --provider-identity-file PROVIDER_KEY_FILE\nUse extract with the same provider options plus --out NEW_DIRECTORY to write scoped binary files. Never share customer private keys. Independently authenticate grant/digests, protect plaintext and key files with owner-only OS permissions, and retain historical public signer material. Migration source handoff is not completed work or payment. Offline copies cannot be recalled; source completeness and current online revocation are separate checks.\n',
  );
  return {
    executable: join(outdir, 'exitbond-recovery.mjs'),
    migrationExecutable: join(outdir, 'exitbond-migration.mjs'),
    includedPackages: packages.size,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await buildRecoveryTool();
  console.log(JSON.stringify(result));
}
