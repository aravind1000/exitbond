import { spawn } from 'node:child_process';

const config = {
  environment: 'local',
  host: '127.0.0.1',
  port: 4312,
  directory: '.local/status',
  probes: [
    { component: 'Application API', url: 'http://127.0.0.1:4310/health/ready' },
    {
      component: 'Identity provider',
      url: 'http://localhost:8180/realms/exitbond-local/.well-known/openid-configuration',
    },
    { component: 'Customer storage', url: null },
    { component: 'Settlement indexing', url: null },
  ],
};
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/status/src/index.ts'], {
  windowsHide: true,
  stdio: 'inherit',
  env: { ...process.env, STATUS_CONFIG_JSON: JSON.stringify(config) },
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
child.on('error', () => {
  console.error('Status local launcher failed');
  process.exitCode = 1;
});
