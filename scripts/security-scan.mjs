import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);
const findings = [];
const patterns = [
  ['private-key-material', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['stripe-live-secret', /\bsk_live_[A-Za-z0-9]{20,}\b/],
  ['unreviewed-test-skip', /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(/],
  ['disabled-typecheck', /ignoreBuildErrors\s*:\s*true/],
  ['blanket-lint-disable', /(?:\/\/|\/\*)\s*(?:eslint-disable\b(?!-next-line)|biome-ignore-all)/],
];
for (const file of files) {
  if (
    !/\.(?:ts|tsx|js|mjs|json|ya?ml|tf|sol|md)$/.test(file) ||
    file.startsWith('test-evidence/') ||
    file.startsWith('docs/requirements')
  )
    continue;
  const content = await readFile(file, 'utf8');
  for (const [rule, pattern] of patterns) if (pattern.test(content)) findings.push({ file, rule });
}
console.log(
  JSON.stringify(
    {
      at: new Date().toISOString(),
      kind: 'BOUNDED_SOURCE_SCAN',
      files: files.length,
      findings,
      limitations:
        'Pattern scan only; not independent penetration testing or a substitute for dependency/container/IaC scanners and semantic review.',
    },
    null,
    2,
  ),
);
process.exitCode = findings.length ? 1 : 0;
