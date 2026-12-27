import { unsignedUnits } from './finance.ts';
export type MigrationState =
  | 'REQUESTED'
  | 'NOMINATED'
  | 'ACCESS_GRANTED'
  | 'PROPOSED'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'DISPUTED'
  | 'REVIEWED'
  | 'PAYMENT_AUTHORIZED'
  | 'PAID'
  | 'CANCELLED';
export type MigrationActor = Readonly<{
  subject: string;
  organizationId: string | null;
  permissions: readonly string[];
}>;
export type MigrationGrant = Readonly<{
  objectIds: readonly string[];
  expiresAt: number;
  revokedAt?: number;
}>;
export type MigrationRequest = Readonly<{
  id: string;
  claimId: string;
  customerId: string;
  providerId?: string;
  state: MigrationState;
  revision: number;
  allowedObjectIds: readonly string[];
  approvedBudgetUnits: string;
  spentUnits: string;
  grant?: MigrationGrant;
  proposal?: { scopeDigest: string; amountUnits: string; submittedBy: string };
  deliveryDigest?: string;
  disputeDigest?: string;
  customerReviewedBy?: string;
  reviewedAmountUnits?: string;
  paymentApprovedBy?: string;
  paymentTransaction?: string;
}>;
export type MigrationCommand =
  | { type: 'NOMINATE'; providerId: string; providerApprovedForControlledOnboarding: boolean }
  | { type: 'GRANT'; objectIds: readonly string[]; expiresAt: number }
  | { type: 'PROPOSE'; scopeDigest: string; amountUnits: string }
  | { type: 'ACCEPT' }
  | { type: 'DELIVER'; deliveryDigest: string }
  | { type: 'DISPUTE'; reasonDigest: string }
  | { type: 'REVIEW'; amountUnits: string }
  | { type: 'RESOLVE_DISPUTE'; amountUnits: string; reasonDigest: string }
  | { type: 'AUTHORIZE_PAYMENT' }
  | { type: 'PAYMENT_FINALIZED'; amountUnits: string; transactionHash: string }
  | { type: 'REVOKE_ACCESS' }
  | { type: 'CANCEL' };
export function migrationCanRead(
  request: MigrationRequest,
  providerId: string,
  objectId: string,
  now: number,
): boolean {
  return (
    request.providerId === providerId &&
    request.grant !== undefined &&
    request.grant.revokedAt === undefined &&
    now < request.grant.expiresAt &&
    request.grant.objectIds.includes(objectId) &&
    !['PAID', 'CANCELLED'].includes(request.state)
  );
}
/** Commands only create authorized instructions. Customer wallet signatures and finalized transfers remain separate. */
export function transitionMigration(
  current: MigrationRequest,
  command: MigrationCommand,
  actor: MigrationActor,
  now: number,
  expectedRevision: number,
  assignedDisputeReviewer: string,
  assignedFinancialApprover: string,
): MigrationRequest {
  if (!Number.isSafeInteger(now) || now < 0 || current.revision !== expectedRevision)
    throw new Error('MIGRATION_REVISION_OR_TIME');
  const permission = (name: string) => {
    if (!actor.permissions.includes(name)) throw new Error('FORBIDDEN');
  };
  const customer = () => {
    permission('migration:manage');
    if (actor.organizationId !== current.customerId) throw new Error('FORBIDDEN');
  };
  const provider = () => {
    permission('migration:deliver');
    if (!current.providerId || actor.organizationId !== current.providerId) throw new Error('FORBIDDEN');
  };
  const state = (...allowed: MigrationState[]) => {
    if (!allowed.includes(current.state)) throw new Error('INVALID_MIGRATION_TRANSITION');
  };
  const commitment = (value: string) => {
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('INVALID_COMMITMENT');
  };
  const withinBudget = (value: string) => {
    if (unsignedUnits(value) + unsignedUnits(current.spentUnits) > unsignedUnits(current.approvedBudgetUnits))
      throw new Error('MIGRATION_BUDGET_EXCEEDED');
  };
  let next: MigrationRequest = { ...current, revision: current.revision + 1 };
  switch (command.type) {
    case 'NOMINATE':
      customer();
      state('REQUESTED');
      if (
        !command.providerId ||
        command.providerId === current.customerId ||
        !command.providerApprovedForControlledOnboarding
      )
        throw new Error('PROVIDER_NOT_APPROVED');
      next = { ...next, state: 'NOMINATED', providerId: command.providerId };
      break;
    case 'GRANT':
      customer();
      state('NOMINATED');
      if (
        !Number.isSafeInteger(command.expiresAt) ||
        command.expiresAt <= now ||
        command.objectIds.length === 0 ||
        new Set(command.objectIds).size !== command.objectIds.length ||
        command.objectIds.some((id) => !current.allowedObjectIds.includes(id))
      )
        throw new Error('INVALID_MIGRATION_GRANT');
      next = {
        ...next,
        state: 'ACCESS_GRANTED',
        grant: { objectIds: [...command.objectIds], expiresAt: command.expiresAt },
      };
      break;
    case 'PROPOSE':
      provider();
      state('ACCESS_GRANTED');
      commitment(command.scopeDigest);
      withinBudget(command.amountUnits);
      next = {
        ...next,
        state: 'PROPOSED',
        proposal: {
          scopeDigest: command.scopeDigest,
          amountUnits: command.amountUnits,
          submittedBy: actor.subject,
        },
      };
      break;
    case 'ACCEPT':
      customer();
      state('PROPOSED');
      next = { ...next, state: 'ACCEPTED' };
      break;
    case 'DELIVER':
      provider();
      state('ACCEPTED');
      commitment(command.deliveryDigest);
      next = { ...next, state: 'DELIVERED', deliveryDigest: command.deliveryDigest };
      break;
    case 'DISPUTE':
      customer();
      state('DELIVERED', 'REVIEWED');
      commitment(command.reasonDigest);
      next = {
        ...next,
        state: 'DISPUTED',
        disputeDigest: command.reasonDigest,
        reviewedAmountUnits: undefined,
        customerReviewedBy: undefined,
      };
      break;
    case 'REVIEW':
      customer();
      state('DELIVERED');
      withinBudget(command.amountUnits);
      if (unsignedUnits(command.amountUnits) > unsignedUnits(current.proposal?.amountUnits ?? '0'))
        throw new Error('INVOICE_EXCEEDS_PROPOSAL');
      next = {
        ...next,
        state: 'REVIEWED',
        reviewedAmountUnits: command.amountUnits,
        customerReviewedBy: actor.subject,
      };
      break;
    case 'RESOLVE_DISPUTE':
      permission('migration:review');
      state('DISPUTED');
      if (
        actor.subject !== assignedDisputeReviewer ||
        actor.organizationId === current.providerId ||
        actor.organizationId === current.customerId
      )
        throw new Error('REVIEWER_CONFLICT');
      commitment(command.reasonDigest);
      withinBudget(command.amountUnits);
      if (unsignedUnits(command.amountUnits) > unsignedUnits(current.proposal?.amountUnits ?? '0'))
        throw new Error('INVOICE_EXCEEDS_PROPOSAL');
      next = {
        ...next,
        state: 'REVIEWED',
        reviewedAmountUnits: command.amountUnits,
        customerReviewedBy: actor.subject,
      };
      break;
    case 'AUTHORIZE_PAYMENT':
      permission('migration:pay');
      state('REVIEWED');
      if (
        actor.subject !== assignedFinancialApprover ||
        actor.subject === current.customerReviewedBy ||
        actor.subject === current.proposal?.submittedBy ||
        actor.organizationId === current.providerId ||
        current.reviewedAmountUnits === undefined
      )
        throw new Error('MIGRATION_DUAL_CONTROL');
      withinBudget(current.reviewedAmountUnits);
      next = { ...next, state: 'PAYMENT_AUTHORIZED', paymentApprovedBy: actor.subject };
      break;
    case 'PAYMENT_FINALIZED':
      permission('chain:project');
      state('PAYMENT_AUTHORIZED');
      if (
        !/^0x[0-9a-fA-F]{64}$/.test(command.transactionHash) ||
        command.amountUnits !== current.reviewedAmountUnits
      )
        throw new Error('PAYMENT_MISMATCH');
      withinBudget(command.amountUnits);
      next = {
        ...next,
        state: 'PAID',
        spentUnits: (unsignedUnits(current.spentUnits) + unsignedUnits(command.amountUnits)).toString(),
        paymentTransaction: command.transactionHash,
        grant: current.grant ? { ...current.grant, revokedAt: now } : undefined,
      };
      break;
    case 'REVOKE_ACCESS':
      customer();
      if (!current.grant) throw new Error('NO_MIGRATION_GRANT');
      next = { ...next, grant: { ...current.grant, revokedAt: current.grant.revokedAt ?? now } };
      break;
    case 'CANCEL':
      customer();
      state('REQUESTED', 'NOMINATED', 'ACCESS_GRANTED', 'PROPOSED');
      next = {
        ...next,
        state: 'CANCELLED',
        grant: current.grant ? { ...current.grant, revokedAt: current.grant.revokedAt ?? now } : undefined,
      };
      break;
  }
  return next;
}
