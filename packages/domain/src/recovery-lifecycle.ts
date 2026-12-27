export type SnapshotRetentionState = {
  state: 'INCOMPLETE' | 'EXPORTED' | 'VERIFIED' | 'FAILED' | 'STALE' | 'DELETED';
  retainUntil: string;
  legalHold: boolean;
  latestVerified: boolean;
  hasActiveClaim: boolean;
  hasFinancialObligation: boolean;
  claimTailEnd: string;
  references: number;
  immutableUntil: string | null;
  customerApprovedDeletion: boolean;
};

/** Logical tombstones never erase the manifest digest, audit trail, or customer-owned objects. */
export function snapshotDeletionDecision(
  snapshot: SnapshotRetentionState,
  now: Date,
): { allowed: true } | { allowed: false; reason: string } {
  if (snapshot.state === 'DELETED') return { allowed: false, reason: 'ALREADY_TOMBSTONED' };
  if (!snapshot.customerApprovedDeletion) return { allowed: false, reason: 'CUSTOMER_APPROVAL_REQUIRED' };
  if (snapshot.legalHold) return { allowed: false, reason: 'LEGAL_HOLD' };
  if (snapshot.latestVerified) return { allowed: false, reason: 'LAST_VERIFIED_SNAPSHOT' };
  if (snapshot.hasActiveClaim || snapshot.hasFinancialObligation)
    return { allowed: false, reason: 'ACTIVE_OBLIGATION' };
  if (snapshot.references !== 0) return { allowed: false, reason: 'REFERENCED_SNAPSHOT' };
  const times = [
    snapshot.retainUntil,
    snapshot.claimTailEnd,
    ...(snapshot.immutableUntil ? [snapshot.immutableUntil] : []),
  ].map(Date.parse);
  if (times.some((value) => !Number.isFinite(value)) || !Number.isFinite(now.getTime()))
    return { allowed: false, reason: 'INVALID_RETENTION_TIME' };
  if (times.some((value) => now.getTime() <= value))
    return { allowed: false, reason: 'RETENTION_NOT_ELAPSED' };
  return { allowed: true };
}

export function nextScheduleInstant(
  due: Date,
  intervalHours: number,
  now: Date,
): { next: Date; missed: number } {
  if (
    !Number.isInteger(intervalHours) ||
    intervalHours < 1 ||
    intervalHours > 2160 ||
    !Number.isFinite(due.getTime()) ||
    !Number.isFinite(now.getTime())
  )
    throw new Error('INVALID_SCHEDULE');
  const interval = intervalHours * 3600000;
  if (due > now) return { next: due, missed: 0 };
  const intervals = Math.floor((now.getTime() - due.getTime()) / interval) + 1;
  return { next: new Date(due.getTime() + intervals * interval), missed: Math.max(0, intervals - 1) };
}
