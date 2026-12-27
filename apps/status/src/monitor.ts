import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const instant = z.iso.datetime();
const sample = z.strictObject({
  component: z.string(),
  status: z.enum(['OPERATIONAL', 'DEGRADED', 'UNREACHABLE', 'UNKNOWN', 'STALE']),
  observedAt: instant.nullable(),
  detail: z.string(),
  successes: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
});
const incident = z.strictObject({
  id: z.uuid(),
  component: z.string(),
  openedAt: instant,
  resolvedAt: instant.nullable(),
  basis: z.literal('THREE_CONSECUTIVE_FAILED_OBSERVATIONS'),
  resolution: z.literal('TWO_CONSECUTIVE_SUCCESSFUL_OBSERVATIONS').nullable(),
});
const stateSchema = z.strictObject({
  version: z.literal(1),
  components: z.array(sample).max(50),
  incidents: z.array(incident).max(1000),
});
export type StatusState = z.infer<typeof stateSchema>;
export interface Probe {
  component: string;
  url: string | null;
  expectedStatus: number;
  intervalSeconds: number;
  timeoutMs: number;
}
export type ProbeResult = { status: 'OPERATIONAL' | 'DEGRADED' | 'UNREACHABLE' | 'UNKNOWN'; detail: string };
export const probeSchema = z.strictObject({
  component: z.string().min(3).max(80),
  url: z.string().url().nullable(),
  expectedStatus: z.number().int().min(200).max(299).default(200),
  intervalSeconds: z.number().int().min(10).max(3600).default(60),
  timeoutMs: z.number().int().min(100).max(10000).default(3000),
});
export async function observe(probe: Probe, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
  if (!probe.url) return { status: 'UNKNOWN', detail: 'No authorized probe is configured.' };
  try {
    const r = await fetcher(probe.url, {
      signal: AbortSignal.timeout(probe.timeoutMs),
      redirect: 'error',
      cache: 'no-store',
      headers: { accept: 'application/json', 'user-agent': 'ExitBond-Status-Probe/1' },
    });
    await r.body?.cancel();
    return r.status === probe.expectedStatus
      ? {
          status: 'OPERATIONAL',
          detail:
            'Configured endpoint responded with the expected HTTP status; this is not a recovery or settlement guarantee.',
        }
      : { status: 'DEGRADED', detail: 'Configured endpoint responded with an unexpected HTTP status.' };
  } catch {
    return { status: 'UNREACHABLE', detail: 'The bounded endpoint observation did not complete.' };
  }
}
export class StatusMonitor {
  private state: StatusState = { version: 1, components: [], incidents: [] };
  private running = false;
  constructor(
    readonly probes: Probe[],
    private directory: string,
    private probe: (value: Probe) => Promise<ProbeResult> = observe,
    private clock: () => Date = () => new Date(),
  ) {}
  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      this.state = stateSchema.parse(JSON.parse(await readFile(join(this.directory, 'status.json'), 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('STATUS_STATE_INVALID');
    }
  }
  snapshot() {
    const now = this.clock().getTime();
    return {
      ...this.state,
      observedAt: this.clock().toISOString(),
      components: this.probes.map((p) => {
        const row = this.state.components.find((c) => c.component === p.component) ?? {
          component: p.component,
          status: 'UNKNOWN',
          observedAt: null,
          detail: 'No observation recorded.',
          successes: 0,
          failures: 0,
        };
        const stale =
          row.observedAt !== null &&
          (now - Date.parse(row.observedAt) >= p.intervalSeconds * 3000 || Date.parse(row.observedAt) > now);
        return {
          component: row.component,
          status: stale ? 'STALE' : row.status,
          observedAt: row.observedAt,
          detail: stale
            ? 'Observation exceeded three scheduled intervals. Current health is unknown.'
            : row.detail,
        };
      }),
      limitations: [
        'Endpoint reachability is not end-to-end product health.',
        'Incident entries record repeated probe observations, not an adjudicated company failure.',
        'This independent process requires its own host, storage and network availability.',
      ],
    };
  }
  async tick() {
    if (this.running) return false;
    this.running = true;
    try {
      for (const config of this.probes) {
        const previous = this.state.components.find((c) => c.component === config.component);
        if (
          previous?.observedAt &&
          this.clock().getTime() - Date.parse(previous.observedAt) < config.intervalSeconds * 1000
        )
          continue;
        const result = await this.probe(config);
        const at = this.clock().toISOString();
        const success = result.status === 'OPERATIONAL';
        const row = {
          component: config.component,
          ...result,
          observedAt: config.url ? at : null,
          successes: success ? (previous?.successes ?? 0) + 1 : 0,
          failures: !success && result.status !== 'UNKNOWN' ? (previous?.failures ?? 0) + 1 : 0,
        };
        this.state.components = this.state.components
          .filter((c) => c.component !== config.component)
          .concat(row);
        const active = this.state.incidents.find(
          (i) => i.component === config.component && i.resolvedAt === null,
        );
        if (row.failures >= 3 && !active) {
          if (this.state.incidents.length >= 1000) throw Error('INCIDENT_ARCHIVE_REQUIRED');
          this.state.incidents.push({
            id: randomUUID(),
            component: config.component,
            openedAt: at,
            resolvedAt: null,
            basis: 'THREE_CONSECUTIVE_FAILED_OBSERVATIONS',
            resolution: null,
          });
        }
        if (row.successes >= 2 && active) {
          active.resolvedAt = at;
          active.resolution = 'TWO_CONSECUTIVE_SUCCESSFUL_OBSERVATIONS';
        }
      }
      const temporary = join(this.directory, 'status-' + randomUUID() + '.tmp');
      await writeFile(temporary, JSON.stringify(this.state), { mode: 0o600, flag: 'wx' });
      await rename(temporary, join(this.directory, 'status.json'));
      return true;
    } finally {
      this.running = false;
    }
  }
}
