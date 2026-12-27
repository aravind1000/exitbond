#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readCustomerIdentity } from '../../../packages/crypto/src/recovery-package.ts';
import { canonicalJson } from '../../../packages/domain/src/recovery.ts';
import {
  PendingStandingEnvelopeSchema,
  runStandingAutomationOnce,
  StandingAutomationConfigSchema,
  type StandingPendingStore,
  standingAutomationTransport,
} from '../../../packages/integrations/src/standing-drill-automation.ts';

async function protectedJson(path: string, limit: number) {
  const metadata = await lstat(path);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size > limit ||
    (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0)
  )
    throw new Error('PROTECTED_CUSTOMER_CONFIGURATION_REQUIRED');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function main() {
  const [mode, rawConfig, rawState, ...extra] = process.argv.slice(2);
  if (!['once', 'watch'].includes(mode ?? '') || !rawConfig || !rawState || extra.length)
    throw new Error('USAGE_ONCE_OR_WATCH_CONFIG_PATH_STATE_DIRECTORY');
  const configPath = resolve(rawConfig),
    stateRoot = resolve(rawState);
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const rootStat = await lstat(stateRoot);
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    (process.platform !== 'win32' && (rootStat.mode & 0o077) !== 0)
  )
    throw new Error('PROTECTED_CUSTOMER_STATE_DIRECTORY_REQUIRED');
  const lockPath = join(stateRoot, 'standing-automation.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('CUSTOMER_AUTOMATION_STOPPED'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const pendingPath = join(stateRoot, 'pending-envelope.json');
    const pending: StandingPendingStore = {
      async read() {
        try {
          return PendingStandingEnvelopeSchema.parse(await protectedJson(pendingPath, 131072));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        }
      },
      async save(value) {
        const temporary = join(stateRoot, `pending-${randomUUID()}.json`);
        await writeFile(temporary, JSON.stringify(PendingStandingEnvelopeSchema.parse(value)), {
          flag: 'wx',
          mode: 0o600,
        });
        // This exclusively locked customer-owned state file contains wrapped ciphertext, not a private age key.
        await rename(temporary, pendingPath);
      },
      async clear(expected) {
        const current = await this.read();
        if (
          !current ||
          createHash('sha256').update(canonicalJson(current)).digest('hex') !==
            createHash('sha256').update(canonicalJson(expected)).digest('hex')
        )
          throw new Error('CUSTOMER_PENDING_STATE_CHANGED');
        await unlink(pendingPath);
      },
    };
    let failures = 0;
    do {
      controller.signal.throwIfAborted();
      const config = StandingAutomationConfigSchema.parse(await protectedJson(configPath, 131072));
      const identityPath = isAbsolute(config.identityPath)
        ? config.identityPath
        : resolve(dirname(configPath), config.identityPath);
      const identityStat = await lstat(identityPath);
      if (process.platform !== 'win32' && (identityStat.mode & 0o077) !== 0)
        throw new Error('PROTECTED_DISTINCT_DRILL_IDENTITY_REQUIRED');
      if (Date.parse(config.consent.expiresAt) <= Date.now())
        throw new Error('FINITE_CUSTOMER_AUTHORITY_EXPIRED');
      try {
        const result = await runStandingAutomationOnce({
          config,
          identity: await readCustomerIdentity(identityPath),
          pending,
          transport: standingAutomationTransport(
            config,
            AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
          ),
        });
        process.stdout.write(JSON.stringify({ event: 'customer.drill.automation', ...result }) + '\n');
        failures = 0;
      } catch {
        process.stderr.write(
          JSON.stringify({
            event: 'customer.drill.automation.blocked',
            code: 'AUTHORITY_OR_DEPENDENCY_FAILED',
            pendingStateRetained: true,
          }) + '\n',
        );
        if (mode === 'once') {
          process.exitCode = 1;
          return;
        }
        failures++;
      }
      if (mode === 'watch')
        await delay(Math.min(60000, 5000 * 2 ** Math.min(failures, 4)), undefined, {
          signal: controller.signal,
        });
    } while (mode === 'watch');
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await lock.close();
    await unlink(lockPath);
  }
}
main().catch(() => {
  process.stderr.write(
    JSON.stringify({
      event: 'customer.drill.automation.stopped',
      code: 'CONFIGURATION_LOCK_AUTHORITY_OR_SIGNAL',
      privateKeyNeverLogged: true,
    }) + '\n',
  );
  process.exitCode = 1;
});
