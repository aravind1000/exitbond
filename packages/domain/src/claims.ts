import { unsignedUnits } from './finance.ts';

export type ClaimState =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'CURE'
  | 'REVIEW'
  | 'PROPOSED'
  | 'DECIDED'
  | 'APPEALED'
  | 'FINAL'
  | 'WITHDRAWN';
export type ClaimSettlement =
  | 'NONE'
  | 'NOTICE_PENDING'
  | 'ENCUMBERED'
  | 'CREDIT_PENDING'
  | 'CREDIT_FINALIZED'
  | 'WITHDRAWAL_PENDING'
  | 'PAID'
  | 'REVERTED';
export type ClaimActor = Readonly<{
  subject: string;
  organizationId: string | null;
  permissions: readonly string[];
}>;
export type ClaimPolicy = Readonly<{
  vendorId: string;
  customerId: string;
  coverageStartsAt: number;
  coverageEndsAt: number;
  noticeDeadline: number;
  cureMilliseconds: number;
  challengeMilliseconds: number;
  appealMilliseconds: number;
  reviewerTimeoutMilliseconds: number;
  reviewer: string;
  backupReviewer: string;
  decisionApprover: string;
  conflictedPrincipals: readonly string[];
  capUnits: string;
  termsDigest: string;
}>;
export type ClaimDecision = Readonly<{
  amountUnits: string;
  reasonDigest: string;
  reviewer: string;
  approvedBy?: string;
  appealDeadline?: number;
}>;
export type ClaimCase = Readonly<{
  id: string;
  agreementId: string;
  state: ClaimState;
  settlement: ClaimSettlement;
  revision: number;
  incidentAt: number;
  evidenceDigests: readonly string[];
  noticeAt?: number;
  noticeTransaction?: string;
  encumberedUnits?: string;
  challengeDigest?: string;
  decision?: ClaimDecision;
  appealDigest?: string;
  appealUsed: boolean;
  appealReviewer?: string;
  payoutTransaction?: string;
  paidUnits: string;
}>;
export type ClaimCommand =
  | { type: 'SUBMIT' }
  | { type: 'NOTICE_INCLUDED'; noticeAt: number; transactionHash: string; encumberedUnits: string }
  | { type: 'CHALLENGE'; reasonDigest: string }
  | { type: 'START_REVIEW' }
  | { type: 'PROPOSE'; amountUnits: string; reasonDigest: string }
  | { type: 'APPROVE'; reasonDigest: string }
  | { type: 'APPEAL'; reasonDigest: string }
  | { type: 'FINALIZE' }
  | { type: 'CREDIT_FINALIZED'; transactionHash: string; amountUnits: string }
  | { type: 'WITHDRAWAL_PENDING'; transactionHash: string }
  | { type: 'PAYOUT_FINALIZED'; transactionHash: string; amountUnits: string }
  | { type: 'SETTLEMENT_REORG'; reasonDigest: string }
  | { type: 'WITHDRAW_DRAFT' };
export type ClaimTransition = Readonly<{
  claim: ClaimCase;
  audit: {
    action: string;
    actor: string;
    claimId: string;
    at: number;
    priorRevision: number;
    termsDigest: string;
  };
}>;
const digest = (value: string) => {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('INVALID_PRIVATE_COMMITMENT');
};
const txHash = (value: string) => {
  if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error('INVALID_TRANSACTION_HASH');
};
function policyValid(p: ClaimPolicy) {
  for (const value of [
    p.coverageStartsAt,
    p.coverageEndsAt,
    p.noticeDeadline,
    p.cureMilliseconds,
    p.challengeMilliseconds,
    p.appealMilliseconds,
    p.reviewerTimeoutMilliseconds,
  ])
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_CLAIM_POLICY');
  if (
    p.coverageStartsAt >= p.coverageEndsAt ||
    p.noticeDeadline < p.coverageEndsAt ||
    p.cureMilliseconds === 0 ||
    p.challengeMilliseconds === 0 ||
    p.appealMilliseconds === 0 ||
    p.reviewerTimeoutMilliseconds <= p.cureMilliseconds + p.challengeMilliseconds
  )
    throw new Error('INVALID_CLAIM_POLICY');
  if (
    new Set([p.reviewer, p.backupReviewer, p.decisionApprover]).size !== 3 ||
    [p.reviewer, p.backupReviewer, p.decisionApprover].some(
      (id) => !id || p.conflictedPrincipals.includes(id),
    )
  )
    throw new Error('REVIEWER_CONFLICT');
  if (unsignedUnits(p.capUnits) === 0n) throw new Error('INVALID_CLAIM_CAP');
  digest(p.termsDigest);
}
/** Pure transition rules. Authorization context must be built from current server membership and assignment records. */
export function transitionClaim(
  current: ClaimCase,
  command: ClaimCommand,
  actor: ClaimActor,
  policy: ClaimPolicy,
  now: number,
  expectedRevision: number,
): ClaimTransition {
  policyValid(policy);
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_TIME');
  if (current.revision !== expectedRevision) throw new Error('REVISION_CONFLICT');
  const permission = (name: string) => {
    if (!actor.permissions.includes(name)) throw new Error('FORBIDDEN');
  };
  const customer = () => {
    permission('claim:submit');
    if (actor.organizationId !== policy.customerId) throw new Error('FORBIDDEN');
  };
  const party = () => {
    permission('claim:participate');
    if (actor.organizationId !== policy.customerId && actor.organizationId !== policy.vendorId)
      throw new Error('FORBIDDEN');
  };
  const state = (...allowed: ClaimState[]) => {
    if (!allowed.includes(current.state)) throw new Error('INVALID_CLAIM_TRANSITION');
  };
  let next: ClaimCase = { ...current, revision: current.revision + 1 };
  switch (command.type) {
    case 'SUBMIT': {
      customer();
      state('DRAFT');
      if (
        current.incidentAt < policy.coverageStartsAt ||
        current.incidentAt >= policy.coverageEndsAt ||
        current.incidentAt > now ||
        now > policy.noticeDeadline
      )
        throw new Error('CLAIM_DEADLINE');
      if (current.evidenceDigests.length === 0) throw new Error('EVIDENCE_REQUIRED');
      for (const d of current.evidenceDigests) digest(d);
      next = { ...next, state: 'SUBMITTED', settlement: 'NOTICE_PENDING' };
      break;
    }
    case 'NOTICE_INCLUDED': {
      permission('chain:project');
      state('DRAFT', 'SUBMITTED');
      txHash(command.transactionHash);
      if (
        current.incidentAt < policy.coverageStartsAt ||
        current.incidentAt >= policy.coverageEndsAt ||
        command.noticeAt > policy.noticeDeadline ||
        command.noticeAt < current.incidentAt ||
        command.noticeAt > now
      )
        throw new Error('CLAIM_DEADLINE');
      if (
        unsignedUnits(command.encumberedUnits) === 0n ||
        unsignedUnits(command.encumberedUnits) > unsignedUnits(policy.capUnits)
      )
        throw new Error('INVALID_ENCUMBRANCE');
      next = {
        ...next,
        state: 'CURE',
        settlement: 'ENCUMBERED',
        noticeAt: command.noticeAt,
        noticeTransaction: command.transactionHash,
        encumberedUnits: command.encumberedUnits,
      };
      break;
    }
    case 'CHALLENGE': {
      party();
      state('CURE');
      digest(command.reasonDigest);
      if (
        current.noticeAt === undefined ||
        now > current.noticeAt + policy.cureMilliseconds + policy.challengeMilliseconds ||
        current.challengeDigest
      )
        throw new Error('CHALLENGE_DEADLINE');
      next = { ...next, challengeDigest: command.reasonDigest };
      break;
    }
    case 'START_REVIEW': {
      permission('claim:review');
      state('CURE');
      if (
        current.noticeAt === undefined ||
        now <= current.noticeAt + policy.cureMilliseconds + policy.challengeMilliseconds
      )
        throw new Error('CURE_CHALLENGE_OPEN');
      if (
        actor.subject !== policy.reviewer &&
        !(
          actor.subject === policy.backupReviewer &&
          now > current.noticeAt + policy.reviewerTimeoutMilliseconds
        )
      )
        throw new Error('REVIEWER_NOT_ASSIGNED');
      next = { ...next, state: 'REVIEW' };
      break;
    }
    case 'PROPOSE': {
      permission('claim:review');
      state('REVIEW', 'APPEALED');
      digest(command.reasonDigest);
      const allowed = current.appealUsed
        ? actor.subject === current.appealReviewer
        : actor.subject === policy.reviewer ||
          (actor.subject === policy.backupReviewer &&
            current.noticeAt !== undefined &&
            now > current.noticeAt + policy.reviewerTimeoutMilliseconds);
      if (!allowed || policy.conflictedPrincipals.includes(actor.subject))
        throw new Error('REVIEWER_NOT_ASSIGNED');
      if (unsignedUnits(command.amountUnits) > unsignedUnits(current.encumberedUnits ?? '0'))
        throw new Error('DECISION_EXCEEDS_RESERVE');
      next = {
        ...next,
        state: 'PROPOSED',
        decision: {
          amountUnits: command.amountUnits,
          reasonDigest: command.reasonDigest,
          reviewer: actor.subject,
        },
      };
      break;
    }
    case 'APPROVE': {
      permission('claim:approve');
      state('PROPOSED');
      if (
        actor.subject !== policy.decisionApprover ||
        actor.subject === current.decision?.reviewer ||
        !current.decision ||
        command.reasonDigest !== current.decision.reasonDigest
      )
        throw new Error('DUAL_CONTROL_REQUIRED');
      next = {
        ...next,
        state: 'DECIDED',
        decision: {
          ...current.decision,
          approvedBy: actor.subject,
          appealDeadline: now + policy.appealMilliseconds,
        },
      };
      break;
    }
    case 'APPEAL': {
      party();
      state('DECIDED');
      digest(command.reasonDigest);
      if (
        current.appealUsed ||
        current.decision?.appealDeadline === undefined ||
        now > current.decision.appealDeadline
      )
        throw new Error('APPEAL_DEADLINE');
      next = {
        ...next,
        state: 'APPEALED',
        appealUsed: true,
        appealDigest: command.reasonDigest,
        appealReviewer:
          current.decision.reviewer === policy.backupReviewer ? policy.reviewer : policy.backupReviewer,
        decision: undefined,
      };
      break;
    }
    case 'FINALIZE': {
      permission('claim:execute');
      state('DECIDED');
      if (
        current.decision?.appealDeadline === undefined ||
        now <= current.decision.appealDeadline ||
        !current.decision.approvedBy
      )
        throw new Error('APPEAL_WINDOW_OPEN');
      next = { ...next, state: 'FINAL', settlement: 'CREDIT_PENDING' };
      break;
    }
    case 'CREDIT_FINALIZED': {
      permission('chain:project');
      state('FINAL');
      txHash(command.transactionHash);
      if (
        !['CREDIT_PENDING', 'REVERTED'].includes(current.settlement) ||
        command.amountUnits !== current.decision?.amountUnits
      )
        throw new Error('CHAIN_DECISION_MISMATCH');
      next = { ...next, settlement: 'CREDIT_FINALIZED' };
      break;
    }
    case 'WITHDRAWAL_PENDING': {
      customer();
      state('FINAL');
      txHash(command.transactionHash);
      if (current.settlement !== 'CREDIT_FINALIZED') throw new Error('CREDIT_NOT_FINALIZED');
      next = { ...next, settlement: 'WITHDRAWAL_PENDING', payoutTransaction: command.transactionHash };
      break;
    }
    case 'PAYOUT_FINALIZED': {
      permission('chain:project');
      state('FINAL');
      txHash(command.transactionHash);
      if (
        !['CREDIT_FINALIZED', 'WITHDRAWAL_PENDING'].includes(current.settlement) ||
        command.amountUnits !== current.decision?.amountUnits ||
        unsignedUnits(command.amountUnits) === 0n
      )
        throw new Error('INVALID_FINALIZED_PAYOUT');
      next = {
        ...next,
        settlement: 'PAID',
        paidUnits: command.amountUnits,
        payoutTransaction: command.transactionHash,
      };
      break;
    }
    case 'SETTLEMENT_REORG':
      permission('chain:project');
      digest(command.reasonDigest);
      next = { ...next, settlement: 'REVERTED', paidUnits: '0' };
      break;
    case 'WITHDRAW_DRAFT':
      customer();
      state('DRAFT');
      next = { ...next, state: 'WITHDRAWN' };
      break;
  }
  return {
    claim: next,
    audit: {
      action: command.type,
      actor: actor.subject,
      claimId: current.id,
      at: now,
      priorRevision: current.revision,
      termsDigest: policy.termsDigest,
    },
  };
}
