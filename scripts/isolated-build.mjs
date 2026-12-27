import { spawn } from 'node:child_process';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  statfs,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const excludedDirectories = new Set([
  '.git',
  '.local',
  '.next',
  'dist',
  'test-evidence',
  'test-results',
  'playwright-report',
  'coverage',
  '.terraform',
  'cache',
  'out',
  'broadcast',
]);
const roots = [
  'apps',
  'packages',
  'contracts',
  'scripts',
  'infra',
  'examples',
  'node_modules',
];
const files = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'biome.json',
  '.node-version',
];
const optionalVerificationPaths = [
  'tests',
  'vitest.config.ts',
  'vitest.rollout.config.ts',
  'playwright.config.ts',
];

export function rebaseBuildShim(text, source, target) {
  return text
    .replaceAll(source.replaceAll('\\', '/') + '/', target.replaceAll('\\', '/') + '/')
    .replaceAll(source.replaceAll('/', '\\') + '\\', target.replaceAll('/', '\\') + '\\');
}
export function allowedBuildPath(path) {
  const normalized = path.replaceAll('\\', '/');
  const parts = normalized.split('/');
  const dependency = parts.includes('node_modules');
  return (
    !parts.some(
      (part) =>
        (!dependency && excludedDirectories.has(part)) ||
        part === '.cache' ||
        (part.startsWith('.env') && part !== '.env.example') ||
        /\.(?:log|tsbuildinfo|tfstate)(?:\.|$)/.test(part),
    ) &&
    !['apps/web/public/downloads', 'infra/bookstack/generated'].some(
      (root) => normalized === root || normalized.startsWith(root + '/'),
    )
  );
}
function childOf(parent, path) {
  const part = relative(parent, path);
  return (
    part !== '' && !isAbsolute(part) && part !== '..' && !part.startsWith('..\\') && !part.startsWith('../')
  );
}
/** Copy pinned dependencies and source; rebase internal pnpm junctions, never modify the original. */
export async function copyBuildTree(source, target) {
  source = await realpath(source);
  target = await realpath(target);
  if (source === target || childOf(source, target) || childOf(target, source))
    throw Error('ISOLATED_BUILD_PATH_OVERLAP');
  const verificationPaths = await Promise.all(
    optionalVerificationPaths.map(async (path) => {
      try {
        await access(join(source, path));
        return path;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    }),
  );
  const queue = [...roots, ...files, ...verificationPaths.filter(Boolean)];
  let copied = 0;
  while (queue.length) {
    const batch = queue.splice(0, 24);
    await Promise.all(
      batch.map(async (path) => {
        if (!allowedBuildPath(path)) return;
        const from = join(source, path),
          to = join(target, path),
          stat = await lstat(from);
        await mkdir(dirname(to), { recursive: true });
        if (stat.isSymbolicLink()) {
          const original = await realpath(from);
          if (!childOf(source, original)) throw Error('EXTERNAL_BUILD_SYMLINK_DENIED:' + path);
          const inside = relative(source, original);
          if (!allowedBuildPath(inside)) throw Error('EXCLUDED_BUILD_SYMLINK_DENIED:' + path);
          const linked = await lstat(original);
          if (linked.isDirectory()) await symlink(join(target, inside), to, 'junction');
          else if (linked.isFile()) await copyFile(original, to);
          else throw Error('SPECIAL_BUILD_FILE_DENIED');
        } else if (stat.isDirectory()) {
          await mkdir(to, { recursive: true });
          queue.push(...(await readdir(from)).map((name) => join(path, name)));
        } else if (stat.isFile()) {
          if (path.replaceAll('\\', '/').includes('/.bin/')) {
            await writeFile(to, rebaseBuildShim(await readFile(from, 'utf8'), source, target), {
              mode: stat.mode,
            });
          } else await copyFile(from, to);
          copied++;
        } else throw Error('SPECIAL_BUILD_FILE_DENIED');
      }),
    );
  }
  return copied;
}
async function main() {
  const source = fileURLToPath(new URL('../', import.meta.url));
  const parent = await realpath(tmpdir()),
    capacity = await statfs(parent, { bigint: true });
  if (capacity.bavail * capacity.bsize < 4n * 1024n ** 3n)
    throw Error('ISOLATED_BUILD_REQUIRES_4GIB_TEMP_CAPACITY');
  const target = await mkdtemp(join(parent, 'exitbond-isolated-build-'));
  console.log('Isolated build directory:', target);
  console.log('Copied ordinary files:', await copyBuildTree(source, target));
  // Loopback is a build-time rewrite target, not a production deployment configuration.
  const env = {
    ...process.env,
    PATH: dirname(process.execPath) + (process.platform === 'win32' ? ';' : ':') + process.env.PATH,
    EXITBOND_API_ORIGIN: 'http://127.0.0.1:4310',
    EXITBOND_RUNTIME_SCHEMA: process.env.EXITBOND_RUNTIME_SCHEMA ?? 'release035',
    NEXT_TELEMETRY_DISABLED: '1',
  };
  const code = await new Promise((done, reject) => {
    const child = spawn(process.execPath, ['node_modules/pnpm/bin/pnpm.cjs', 'build'], {
      cwd: target,
      env,
      windowsHide: true,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (status) => done(status ?? 1));
  });
  console.log('Build artifacts retained only in:', target);
  process.exitCode = code;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
