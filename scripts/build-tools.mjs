import { spawnSync } from 'node:child_process';
import { cp, mkdir } from 'node:fs/promises';

for (const entry of [
  'apps/recovery-reader/build.mjs',
  'contracts/scripts/compile.mjs',
  'scripts/build-drill-broker.mjs',
]) {
  const result = spawnSync(process.execPath, [entry], { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
await mkdir('apps/web/.next/standalone/apps/web/.next', { recursive: true });
await cp('apps/web/.next/static', 'apps/web/.next/standalone/apps/web/.next/static', { recursive: true });
await cp('apps/web/public', 'apps/web/.next/standalone/apps/web/public', { recursive: true });
console.log('Built independent recovery distribution, escrow ABI, and standalone web static assets.');
