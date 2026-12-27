import { lstat, readFile, writeFile } from 'node:fs/promises';
import {
  DrillGrantBindingSchema,
  DrillWrappingKeySchema,
  sealDrillGrant,
} from '../packages/crypto/src/drill-grant.ts';
import {
  generateIdentity,
  identityToRecipient,
  readCustomerIdentity,
  sha256,
} from '../packages/crypto/src/recovery-package.ts';

async function json(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
    throw new Error('BOUNDED_ORDINARY_CONFIGURATION_FILE_REQUIRED');
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}
const [action, ...args] = process.argv.slice(2);
if (action === 'generate' && args.length === 2) {
  const [identityFile, recipientFile] = args;
  if (!identityFile || !recipientFile) throw new Error('OUTPUT_PATHS_REQUIRED');
  const identity = await generateIdentity(),
    recipient = await identityToRecipient(identity);
  await writeFile(identityFile, identity + '\n', { flag: 'wx', mode: 0o600 });
  await writeFile(
    recipientFile,
    JSON.stringify(
      { profile: 'distinct-customer-approved-drill-key-v1', recipient, fingerprint: sha256(recipient) },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  process.stdout.write(
    'Created a new distinct drill identity and public recipient metadata. Do not replace or upload the independent customer recovery identity.\n',
  );
} else if (action === 'seal' && args.length === 4) {
  const [identityFile, bindingFile, pinnedKeyFile, output] = args;
  if (!identityFile || !bindingFile || !pinnedKeyFile || !output) throw new Error('EXPLICIT_FILES_REQUIRED');
  const binding = DrillGrantBindingSchema.parse(await json(bindingFile)),
    key = DrillWrappingKeySchema.parse(await json(pinnedKeyFile));
  if (Date.parse(binding.expiresAt) <= Date.now()) throw new Error('GRANT_EXPIRED');
  const ciphertextBase64 = await sealDrillGrant(await readCustomerIdentity(identityFile), binding, key);
  await writeFile(
    output,
    JSON.stringify(
      { ciphertextBase64, confirmation: 'AUTHORIZE_DISTINCT_DRILL_KEY_NOT_CUSTOMER_RECOVERY_KEY' },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  process.stdout.write(
    'Created the encrypted approval payload. Submit only after separately verifying the full wrapping-key ARN/SPKI pin and exact grant binding.\n',
  );
} else
  throw new Error(
    'Usage: drill-grant-cli generate DISTINCT_IDENTITY_FILE PUBLIC_RECIPIENT_FILE | seal DISTINCT_IDENTITY_FILE GRANT_BINDING_JSON PINNED_PUBLIC_KEY_JSON APPROVAL_JSON',
  );
