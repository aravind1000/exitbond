import type { DrillWrappingKey } from '../../crypto/src/drill-grant.ts';
import type { StandingConsent } from '../../domain/src/standing-drill.ts';

export type { StandingConsent } from '../../domain/src/standing-drill.ts';
export type StandingPreviewInput = Pick<
  StandingConsent,
  | 'startsAt'
  | 'expiresAt'
  | 'maxRuns'
  | 'recipientFingerprint'
  | 'customerRecipientFingerprint'
  | 'perRunTransportBudget'
  | 'totalTransportBudget'
>;
export type StandingConfiguration = {
  consent: StandingConsent;
  consentDigest: string;
  wrappingKey: DrillWrappingKey;
};
export type StandingAuthority = {
  id: string;
  state: 'ACTIVE' | 'PAUSED' | 'REVOKED';
  revision: number;
  consent: StandingConsent;
  consentDigest: string;
  approvedBy: string;
  createdAt: string;
  expiresAt: string;
  consumedRuns: number;
  slotCount: number;
  reservedTransportBytes: string;
  accountedTransportBytes: string;
};
export type StandingRequest = {
  id: string;
  slot: number;
  state:
    | 'PENDING'
    | 'WAITING_SNAPSHOT'
    | 'WAITING_ENVELOPE'
    | 'QUEUED'
    | 'RUNNING'
    | 'SUCCEEDED'
    | 'FAILED'
    | 'MISSED'
    | 'CANCEL_REQUESTED'
    | 'CANCELLED';
  dueAt: string;
  executionNotAfter: string;
  snapshotId: string | null;
  jobId: string | null;
  grantId: string | null;
  leaseAttempt: number;
  errorCode: string | null;
  reservedTransportBytes: string;
  accountedTransportBytes: string;
};
export type StandingAutomationKey = {
  id: string;
  prefix: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
};
