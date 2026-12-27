import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { z } from 'zod';
import { probeSchema, StatusMonitor } from './monitor.ts';

const config = z
  .strictObject({
    environment: z.enum(['local', 'staging', 'production']),
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1024).max(65535).default(4312),
    directory: z.string().min(1),
    probes: z.array(probeSchema).min(1).max(50),
  })
  .parse(JSON.parse(process.env.STATUS_CONFIG_JSON ?? 'null'));
if (new Set(config.probes.map((p) => p.component)).size !== config.probes.length)
  throw Error('Duplicate status component');
for (const probe of config.probes) {
  if (!probe.url) continue;
  const url = new URL(probe.url);
  if (url.username || url.password || url.search || url.hash)
    throw Error('Status probe URLs cannot contain credentials, query strings or fragments');
  if (config.environment !== 'local' && url.protocol !== 'https:')
    throw Error('Nonlocal probes require HTTPS');
  if (config.environment === 'local' && !['127.0.0.1', 'localhost'].includes(url.hostname))
    throw Error('Local probes are restricted to explicit loopback services');
}
const monitor = new StatusMonitor(config.probes, resolve(config.directory));
await monitor.load();
await monitor.tick();
const server = createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  if (request.method !== 'GET' || !['/status.json', '/health/live', '/'].includes(request.url ?? '')) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(request.url === '/health/live' ? { status: 'alive' } : monitor.snapshot()));
});
server.requestTimeout = 5000;
server.headersTimeout = 5000;
server.maxHeadersCount = 30;
server.listen(config.port, config.host, () =>
  console.log(JSON.stringify({ event: 'status.started', port: config.port, mode: config.environment })),
);
const timer = setInterval(() => {
  void monitor
    .tick()
    .catch(() => console.error(JSON.stringify({ event: 'status.probe_or_persistence_failed' })));
}, 1000);
timer.unref();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    clearInterval(timer);
    server.close();
  });
