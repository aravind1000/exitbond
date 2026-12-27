import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { kmsCredentialVault, projectLocalCredentialVault } from './credential-vault.ts';
import { assertStorageNetworkPolicy, storageNetworkPolicy } from './storage-network-policy.ts';

const schema = z
  .object({
    privateNetworks: z
      .record(
        z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        z.object({ exactOrigin: z.url(), addresses: z.array(z.ipv4().or(z.ipv6())).min(1).max(8) }).strict(),
      )
      .default({}),
    localArtifactRoots: z
      .record(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), z.string().min(1).max(2048))
      .default({}),
    aws: z
      .object({
        platformPrincipals: z
          .strictObject({
            export: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/),
            restore: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/),
            maintenance: z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/),
          })
          .refine((value) => new Set(Object.values(value)).size === 3, 'Purpose identities must be distinct'),
        allowedRegions: z.array(z.string()).min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export async function runtimeConnections() {
  const environment = process.env.APP_ENV;
  if (!['development', 'staging', 'production'].includes(environment ?? ''))
    throw new Error('Explicit environment required');
  if (process.env.CONNECTION_PROFILES_FILE && process.env.CONNECTION_PROFILES_JSON)
    throw new Error('Select exactly one connection-profile input');
  const profile = process.env.CONNECTION_PROFILES_JSON
    ? schema.parse(JSON.parse(process.env.CONNECTION_PROFILES_JSON))
    : process.env.CONNECTION_PROFILES_FILE
      ? schema.parse(JSON.parse(await readFile(process.env.CONNECTION_PROFILES_FILE, 'utf8')))
      : schema.parse({});
  if (profile.aws) assertStorageNetworkPolicy(profile.aws, storageNetworkPolicy());
  if (environment !== 'development' && Object.keys(profile.localArtifactRoots).length)
    throw new Error('Local artifact roots prohibited outside development');
  if (process.env.LOCAL_CREDENTIAL_VAULT && environment !== 'development')
    throw new Error('Local credential vault prohibited outside development');
  const vault =
    process.env.CREDENTIAL_KMS_KEY_ARN && process.env.AWS_REGION
      ? kmsCredentialVault(process.env.CREDENTIAL_KMS_KEY_ARN, process.env.AWS_REGION)
      : process.env.LOCAL_CREDENTIAL_VAULT === 'true'
        ? await projectLocalCredentialVault('development')
        : undefined;
  return { ...profile, vault };
}
