/** Admission only: never use this policy to revoke established agreements or recovery/claim rights. */
export const ENROLLMENT_POLICY = 'exitbond-new-enrollment-v1';
export const ENROLLMENT_OBSERVATION = 'exitbond-enrollment-observation-v1';
export type EnrollmentFacts = Readonly<{
  format: typeof ENROLLMENT_OBSERVATION;
  provider: 'STRIPE';
  domain: 'PLATFORM_FEES';
  mode: 'TEST' | 'LIVE';
  itemsComplete: boolean;
}>;
type Denial =
  | 'PROVIDER_UNAVAILABLE'
  | 'ACCOUNT_UNAVAILABLE'
  | 'PROJECTION_INVALID'
  | 'BINDING_MISMATCH'
  | 'MODE_MISMATCH'
  | 'ITEMS_INCOMPLETE'
  | 'STALE_OBSERVATION'
  | 'FUTURE_OBSERVATION'
  | 'INELIGIBLE';
export type EnrollmentAdmission =
  | Readonly<{ allowed: true; policy: typeof ENROLLMENT_POLICY; observedAt: string }>
  | Readonly<{ allowed: false; policy: typeof ENROLLMENT_POLICY; reason: Denial }>;
const denied = (reason: Denial): EnrollmentAdmission => ({
  allowed: false,
  policy: ENROLLMENT_POLICY,
  reason,
});
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function instant(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : null;
}
function uuid(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(value)
    ? value.toLowerCase()
    : null;
}
function identifier(value: unknown, prefix: string): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    value.startsWith(prefix) &&
    /^[A-Za-z\d_]+$/u.test(value) &&
    value.length > prefix.length
  );
}

/** Input is a persisted, server-selected billing account, never request-supplied entitlement flags. */
export function assessNewEnrollment(
  account: unknown,
  context: Readonly<{
    vendorOrganizationId: string;
    providerMode: 'test' | 'live' | null;
    asOf: string;
    maxAgeMs: number;
  }>,
): EnrollmentAdmission {
  if (context.providerMode !== 'test' && context.providerMode !== 'live')
    return denied('PROVIDER_UNAVAILABLE');
  const asOf = instant(context.asOf),
    organization = uuid(context.vendorOrganizationId);
  if (
    asOf === null ||
    organization === null ||
    !Number.isSafeInteger(context.maxAgeMs) ||
    context.maxAgeMs <= 0 ||
    context.maxAgeMs > 86400000
  )
    return denied('PROJECTION_INVALID');
  if (!record(account)) return denied('ACCOUNT_UNAVAILABLE');
  if (
    uuid(account.organizationId) !== organization ||
    !identifier(account.customerId, 'cus_') ||
    !identifier(account.subscriptionId, 'sub_')
  )
    return denied('BINDING_MISMATCH');
  const projection = account.projection;
  if (!record(projection) || !record(projection.enrollmentFacts)) return denied('PROJECTION_INVALID');
  const facts = projection.enrollmentFacts;
  if (
    facts.format !== ENROLLMENT_OBSERVATION ||
    facts.provider !== 'STRIPE' ||
    facts.domain !== 'PLATFORM_FEES'
  )
    return denied('PROJECTION_INVALID');
  if (facts.mode !== (context.providerMode === 'live' ? 'LIVE' : 'TEST')) return denied('MODE_MISMATCH');
  if (
    uuid(projection.organizationId) !== organization ||
    projection.customerId !== account.customerId ||
    projection.subscriptionId !== account.subscriptionId
  )
    return denied('BINDING_MISMATCH');
  if (facts.itemsComplete !== true) return denied('ITEMS_INCOMPLETE');
  if (
    !Array.isArray(projection.priceIds) ||
    projection.priceIds.length === 0 ||
    projection.priceIds.length > 100 ||
    !projection.priceIds.every((id) => identifier(id, 'price_')) ||
    typeof projection.sourceEventId !== 'string' ||
    projection.sourceEventId.length === 0 ||
    projection.sourceEventId.length > 256
  )
    return denied('PROJECTION_INVALID');
  const observed = instant(projection.observedAt),
    persisted = instant(account.updatedAt);
  if (observed === null || persisted === null) return denied('PROJECTION_INVALID');
  if (observed > asOf || persisted > asOf) return denied('FUTURE_OBSERVATION');
  // Freshness is half-open. A no-subscription poll updating the row cannot freshen old provider facts.
  if (asOf - observed >= context.maxAgeMs || asOf - persisted >= context.maxAgeMs)
    return denied('STALE_OBSERVATION');
  // Preserve the existing provider eligibility definition; revenue calculation is deliberately irrelevant.
  if (
    projection.mayPurchaseNewCoverage !== true ||
    (projection.status !== 'active' && projection.status !== 'trialing')
  )
    return denied('INELIGIBLE');
  return { allowed: true, policy: ENROLLMENT_POLICY, observedAt: new Date(observed).toISOString() };
}
