import { join, resolve } from 'node:path';
import { localProfile } from './local-profile.mjs';

type Environment = Readonly<Record<string, string | undefined>>;

function databaseIdentity(value: string) {
  const url = new URL(value);
  const validation = new URL(localProfile('validation').DATABASE_ADMIN_URL);
  const release = new URL(localProfile('release035').DATABASE_ADMIN_URL);
  const name =
    url.hostname === release.hostname && url.port === release.port && url.pathname === release.pathname
      ? 'release035'
      : url.hostname === validation.hostname &&
          url.port === validation.port &&
          url.pathname === validation.pathname
        ? 'validation'
        : url.hostname === '127.0.0.1' && url.port === '55438' && url.pathname === '/exitbond_local'
          ? 'legacy'
          : undefined;
  if (
    !name ||
    url.protocol !== 'postgresql:' ||
    url.username !== 'exitbond_migrator' ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('EXACT_ISOLATED_MIGRATOR_PROFILE_REQUIRED');
  return { name, url } as const;
}

/** Pure profile metadata only: never reads fixture credentials or mutates runtime state. */
export function sourceFixtureProfile(env: Environment = process.env, databaseAdminUrl?: string) {
  const name = env.EXITBOND_FIXTURE_PROFILE;
  if (name !== 'lts' && name !== 'legacy') throw new Error('EXPLICIT_SOURCE_FIXTURE_PROFILE_REQUIRED');
  const databaseName = databaseAdminUrl ? databaseIdentity(databaseAdminUrl).name : undefined;
  const local = env.EXITBOND_LOCAL_PROFILE;
  if (local && local !== 'validation' && local !== 'release035' && local !== 'legacy')
    throw new Error('UNKNOWN_LOCAL_PROFILE');
  if (
    ((local === 'validation' ||
      local === 'release035' ||
      databaseName === 'validation' ||
      databaseName === 'release035') &&
      name !== 'lts') ||
    ((local === 'legacy' || databaseName === 'legacy') && name !== 'legacy') ||
    (local && databaseName && local !== databaseName)
  )
    throw new Error('SOURCE_DATABASE_PROFILE_MISMATCH');
  const directory = resolve('infra/bookstack/generated', ...(name === 'lts' ? ['lts'] : []));
  return Object.freeze({
    name,
    directory,
    config: join(directory, 'export-config.json'),
    customerIdentity: join(directory, 'customer.identity.txt'),
    nativePaths: join(directory, 'native-paths.json'),
    sourceParent: resolve('.local', name === 'lts' ? 'bookstack-lts' : 'bookstack'),
    origin: name === 'lts' ? 'http://127.0.0.1:6876' : 'http://127.0.0.1:6875',
    networkPathId: name === 'lts' ? 'bookstack_fixture_lts' : 'bookstack_fixture',
  });
}

/** Explicit historical backup selection is separate from current API startup support. */
export function backupFixtureProfile(env: Environment = process.env) {
  const name = env.EXITBOND_LOCAL_PROFILE;
  if (name !== 'validation' && name !== 'release035' && name !== 'legacy')
    throw new Error('EXPLICIT_BACKUP_PROFILE_REQUIRED');
  if (!env.DATABASE_ADMIN_URL) throw new Error('DATABASE_ADMIN_URL_REQUIRED');
  const selected = databaseIdentity(env.DATABASE_ADMIN_URL);
  if (selected.name !== name) throw new Error('BACKUP_DATABASE_PROFILE_MISMATCH');
  return Object.freeze({
    name,
    host: selected.url.hostname,
    port: selected.url.port,
    database: selected.url.pathname.slice(1),
    username: selected.url.username,
    adminUrl: selected.url.toString(),
  });
}
