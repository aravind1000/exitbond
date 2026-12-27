/** Deployment reachability constraint, not AWS ownership/IAM verification or customer CLI policy. */
export type StorageNetworkPolicy = { profile: 'same-region-gateway-v1'; region: string };
type Environment = Readonly<Record<string, string | undefined>>;
export class StorageNetworkPolicyError extends Error {
  constructor(readonly code: 'STORAGE_NETWORK_POLICY_REQUIRED' | 'STORAGE_REGION_NETWORK_UNSUPPORTED') {
    super(code);
    this.name = 'StorageNetworkPolicyError';
  }
}
export function storageNetworkPolicy(
  environment: Environment = process.env,
): StorageNetworkPolicy | undefined {
  const profile = environment.CUSTOMER_STORAGE_NETWORK_PROFILE;
  if (!profile && ['development', 'test'].includes(environment.APP_ENV ?? '')) return undefined;
  if (
    profile !== 'same-region-gateway-v1' ||
    !/^[a-z]{2}-[a-z]+(?:-[a-z]+)?-\d$/.test(environment.AWS_REGION ?? '')
  )
    throw new StorageNetworkPolicyError('STORAGE_NETWORK_POLICY_REQUIRED');
  return { profile, region: environment.AWS_REGION as string };
}
export function assertStorageNetworkPolicy(
  configuration: { region?: string; allowedRegions: readonly string[] },
  policy: StorageNetworkPolicy | undefined,
): void {
  if (!policy) return;
  if (
    configuration.allowedRegions.length !== 1 ||
    configuration.allowedRegions[0] !== policy.region ||
    (configuration.region !== undefined && configuration.region !== policy.region)
  )
    throw new StorageNetworkPolicyError('STORAGE_REGION_NETWORK_UNSUPPORTED');
}
