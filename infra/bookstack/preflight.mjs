import { spawnSync } from 'node:child_process';

const image = process.env.EXITBOND_FIXTURE_BOOKSTACK_IMAGE ?? '';
const dbImage = process.env.EXITBOND_FIXTURE_MARIADB_IMAGE ?? '';
if (
  !/^lscr\.io\/linuxserver\/bookstack:[A-Za-z0-9._-]*26\.05\.5[A-Za-z0-9._-]*@sha256:[a-f0-9]{64}$/.test(
    image,
  )
)
  throw new Error('BLOCKED_VERIFIED_BOOKSTACK_V26_05_5_IMAGE_DIGEST_REQUIRED');
if (!/^mariadb:11\.4(?:\.[0-9]+)?@sha256:[a-f0-9]{64}$/.test(dbImage))
  throw new Error('BLOCKED_VERIFIED_MARIADB_IMAGE_DIGEST_REQUIRED');
for (const name of ['EXITBOND_FIXTURE_DB_PASSWORD', 'EXITBOND_FIXTURE_DB_ROOT_PASSWORD'])
  if ((process.env[name] ?? '').length < 24) throw new Error('DEDICATED_RANDOM_FIXTURE_PASSWORDS_REQUIRED');
if (!/^base64:[A-Za-z0-9+/]{43}=$/.test(process.env.EXITBOND_FIXTURE_APP_KEY ?? ''))
  throw new Error('RANDOM_LARAVEL_KEY_REQUIRED');
const docker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], {
  encoding: 'utf8',
  windowsHide: true,
});
if (docker.error || docker.status !== 0) throw new Error('BLOCKED_DOCKER_RUNTIME_REQUIRED');
console.log(
  JSON.stringify({
    status: 'FIXTURE_CONFIGURATION_PREFLIGHT_PASSED',
    bookstackImage: image,
    mariadbImage: dbImage,
    dockerVersion: docker.stdout.trim(),
    warning:
      'Image content and source API version are checked by the live seed/test; this preflight is not integration proof.',
  }),
);
