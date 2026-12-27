import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const local = (candidate, fallback) => (existsSync(candidate) ? candidate : fallback);
const profile = process.env.EXITBOND_LOCAL_PROFILE ?? 'NOT_SELECTED';
const database = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : undefined;
const tools = [
  ['node', process.execPath, ['--version']],
  ['git', 'git', ['--version']],
  ['pnpm', process.execPath, ['node_modules/pnpm/bin/pnpm.cjs', '--version']],
  ['docker', 'docker', ['version', '--format', '{{.Server.Version}}']],
  ['terraform', local('.local/terraform/terraform.exe', 'terraform'), ['version']],
  ['forge', local('.local/foundry/forge.exe', 'forge'), ['--version']],
];
const checks = tools.map(([name, path, args]) => {
  const result = spawnSync(path, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return {
    name,
    status: result.status === 0 ? 'AVAILABLE' : 'MISSING_OR_UNREACHABLE',
    version: result.status === 0 ? result.stdout.split('\n')[0].trim() : null,
  };
});
const services = [];
for (const [name, url] of [
  ['api', 'http://127.0.0.1:4310/health/ready'],
  ['web', 'http://127.0.0.1:4311/'],
  [
    'bookstack',
    process.env.EXITBOND_FIXTURE_PROFILE === 'lts' ? 'http://127.0.0.1:6876/' : 'http://127.0.0.1:6875/',
  ],
  ['identity', 'http://127.0.0.1:8180/realms/exitbond-local/.well-known/openid-configuration'],
]) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
    services.push({
      name,
      status: response.status >= 200 && response.status < 400 ? 'REACHABLE' : 'DEGRADED',
      httpStatus: response.status,
    });
  } catch {
    services.push({ name, status: 'NOT_RUNNING_OR_UNREACHABLE' });
  }
}
console.log(
  JSON.stringify(
    {
      at: new Date().toISOString(),
      runtime: process.version,
      expectedRuntime: 'v24.21.0',
      runtimeMatchesPin: process.version === 'v24.21.0',
      profile,
      database: database
        ? { host: database.hostname, port: database.port, name: database.pathname.slice(1) }
        : 'NOT_CONFIGURED',
      checks,
      services,
      credentials: 'NOT_INSPECTED',
      notes: [
        'Missing Docker blocks Compose evidence; native isolated runtime checks are separate.',
        'Readiness response reachability is not dependency capability verification.',
        'Services may intentionally be stopped during an escape drill.',
      ],
      release: 'NOT_READY',
    },
    null,
    2,
  ),
);
process.exitCode =
  checks.some((check) => check.status !== 'AVAILABLE') ||
  process.version !== 'v24.21.0' ||
  profile === 'NOT_SELECTED'
    ? 2
    : 0;
