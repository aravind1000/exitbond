import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const manifest = JSON.parse(await readFile('dist/isolated-drill-broker/distribution.json', 'utf8'));
if (manifest.handler !== 'handler.handler') throw new Error('UNEXPECTED_BROKER_HANDLER');
const environment = { ...process.env };
delete environment.APP_ENV;
delete environment.DRILL_BROKER_CONFIG;
const result = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const {handler}=await import(${JSON.stringify(pathToFileURL(resolve('dist/isolated-drill-broker/handler.mjs')).href)});const r=await handler({},{});if(r.statusCode!==503)throw new Error('MISSING_CONFIGURATION_MUST_DENY');console.log(JSON.stringify({bundleImport:'PASSED',missingConfiguration:'DENIED',cloudCalls:'NOT_RUN'}));`,
  ],
  { encoding: 'utf8', windowsHide: true, timeout: 30000, env: environment },
);
if (result.status !== 0) throw new Error('BROKER_BUNDLE_IMPORT_OR_FAIL_CLOSED_CHECK_FAILED');
process.stdout.write(result.stdout);
