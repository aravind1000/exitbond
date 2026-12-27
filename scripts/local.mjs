import { spawn } from 'node:child_process';
import { localProfile } from './local-profile.mjs';

const profile = localProfile(process.argv[2]),
  action = process.argv[3];
const commands = {
  doctor: ['scripts/doctor.mjs'],
  migrate: ['--import', 'tsx', 'scripts/database-migrate.ts'],
  seed: ['--import', 'tsx', 'infra/bookstack/seed.ts'],
  api: ['scripts/api-local.mjs'],
  dev: ['scripts/dev.mjs'],
  test: ['node_modules/vitest/vitest.mjs', 'run'],
};
if (!Object.hasOwn(commands, action ?? ''))
  throw new Error(
    'Usage: node scripts/local.mjs release035|validation doctor|migrate|seed|api|dev|test [test paths]',
  );
console.log(
  JSON.stringify({
    localProfile: profile.EXITBOND_LOCAL_PROFILE,
    database: new URL(profile.DATABASE_URL).host + new URL(profile.DATABASE_URL).pathname,
    preservedDatabases: ['127.0.0.1:55438/exitbond_local', '127.0.0.1:55440/exitbond_validation'],
    action,
  }),
);
const child = spawn(
  process.execPath,
  [...commands[action], ...(action === 'test' ? process.argv.slice(4) : [])],
  { windowsHide: true, stdio: 'inherit', env: { ...process.env, ...profile } },
);
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
child.on('error', () => {
  console.error('LOCAL_PROFILE_PROCESS_FAILED');
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill());
