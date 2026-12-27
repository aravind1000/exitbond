import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { localProfile } from './local-profile.mjs';

const profile = localProfile(
  process.env.EXITBOND_LOCAL_PROFILE ?? process.argv[process.argv.indexOf('--profile') + 1],
);
const runtime = JSON.parse(await readFile('.local/identity-runtime.json', 'utf8'));
if (!runtime.clientSecret || runtime.clientSecret.length < 32)
  throw new Error('Run local identity setup/configuration first; generated OIDC secret is missing');
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/api/src/index.ts'], {
  windowsHide: true,
  stdio: 'inherit',
  env: {
    ...process.env,
    APP_ENV: 'development',
    DATABASE_URL: profile.DATABASE_URL,
    OIDC_ISSUER: 'http://localhost:8180/realms/exitbond-local',
    OIDC_CLIENT_ID: 'exitbond-web',
    OIDC_CLIENT_SECRET: runtime.clientSecret,
    OIDC_REDIRECT_URI: 'http://localhost:4311/auth/callback',
    WEB_ORIGIN: 'http://localhost:4311',
    LOCAL_CREDENTIAL_VAULT: 'true',
    LOCAL_INVITATION_DELIVERY: 'true',
    CONNECTION_PROFILES_FILE: profile.CONNECTION_PROFILES_FILE,
  },
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
child.on('error', () => {
  console.error('Local API launcher failed');
  process.exitCode = 1;
});
