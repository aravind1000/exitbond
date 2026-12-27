import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
if (!process.env.DATABASE_URL || !process.env.APP_ENV)
  throw new Error(
    'Set DATABASE_URL and APP_ENV in the environment or a local .env file, then run database setup and migrations.',
  );
const children = [];
function start(name, args, extra = {}) {
  const child = spawn(process.execPath, args, {
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...extra },
  });
  children.push(child);
  child.on('exit', (code) => {
    if (code && code !== 0) {
      console.error(name + ' exited with ' + code);
      process.exitCode = code;
      for (const running of children) if (running !== child) running.kill();
    }
  });
}
start(
  'API',
  process.env.EXITBOND_LOCAL_PROFILE
    ? ['scripts/api-local.mjs']
    : ['--import', 'tsx', 'apps/api/src/index.ts'],
);
start(
  'Web',
  [
    'apps/web/node_modules/next/dist/bin/next',
    'dev',
    'apps/web',
    '--port',
    '4311',
    '--hostname',
    '127.0.0.1',
  ],
  { EXITBOND_API_ORIGIN: process.env.EXITBOND_API_ORIGIN || 'http://127.0.0.1:4310' },
);
if (process.env.REDIS_URL && process.env.WORKER_DATABASE_URL)
  start('Worker', ['--import', 'tsx', 'apps/worker/src/index.ts']);
else
  console.error(
    'Worker NOT_STARTED: REDIS_URL and WORKER_DATABASE_URL required; accepted work stays in PostgreSQL.',
  );
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    for (const child of children) child.kill();
  });
