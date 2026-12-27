/** All billing writers retain their row lock before this gate; admission takes only this gate + MVCC reads. */
export function billingAccountLockKey(organizationId: string): string {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(organizationId))
    throw new Error('INVALID_BILLING_ORGANIZATION');
  return `billing-account:${organizationId.toLowerCase()}`;
}
