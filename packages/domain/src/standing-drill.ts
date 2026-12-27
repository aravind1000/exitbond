import { z } from 'zod';
import {
  assertDrillAdmission,
  DRILL_TRANSPORT_MEASURE,
  type DrillResourceAssessment,
  DrillResourceAssessmentSchema,
  ISOLATED_DRILL_PROFILE,
} from './drill-resource-profile.ts';
import { canonicalJson } from './recovery.ts';

const digest = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]{64}$/);
const amount = z
  .string()
  .max(20)
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => value.trim() === value);
export const StandingPreviewInputSchema = z.strictObject({
  startsAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  maxRuns: z.number().int().min(1).max(100),
  recipientFingerprint: digest,
  customerRecipientFingerprint: digest,
  perRunTransportBudget: amount,
  totalTransportBudget: amount,
});
export const StandingConsentSchema = z.strictObject({
  format: z.literal('exitbond-standing-drill-consent-v1'),
  agreementId: z.uuid(),
  customerOrganizationId: z.uuid(),
  termsVersion: z.number().int().positive(),
  termsDigest: digest,
  scopeDigest: digest,
  recipientFingerprint: digest,
  customerRecipientFingerprint: digest,
  acceptedRecipientFingerprints: z.array(digest).min(2).max(10),
  wrappingKeyArn: z
    .string()
    .max(256)
    .regex(/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-f0-9-]{36}$/),
  wrappingKeyFingerprint: digest,
  profileId: z.literal(ISOLATED_DRILL_PROFILE.id),
  baselineSnapshotId: z.uuid(),
  baselineManifestDigest: digest,
  baselineAssessment: DrillResourceAssessmentSchema,
  maximumEncryptedArtifactBytes: z.literal(ISOLATED_DRILL_PROFILE.encryptedBytes),
  maximumLogicalBytes: z.literal(ISOLATED_DRILL_PROFILE.logicalBytes),
  maximumReportBytes: z.literal(ISOLATED_DRILL_PROFILE.reportBytes),
  maximumReportTests: z.literal(ISOLATED_DRILL_PROFILE.reportTests),
  transportMeasure: z.literal(DRILL_TRANSPORT_MEASURE),
  maximumAuthorizationChecks: z.literal(ISOLATED_DRILL_PROFILE.transportRequests),
  perRunTransportBudget: amount,
  totalTransportBudget: amount,
  startsAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  dueAnchor: z.iso.datetime(),
  cadenceHours: z.number().int().min(1).max(2160),
  maxRuns: z.number().int().min(1).max(100),
  slots: z
    .array(
      z.strictObject({
        index: z.number().int().min(0).max(99),
        dueAt: z.iso.datetime(),
        executionNotAfter: z.iso.datetime(),
      }),
    )
    .min(1)
    .max(100),
  operationalDeadlinePolicy: z.literal('NEXT_DUE_OR_AUTHORITY_EXPIRY_NOT_LEGAL_OR_REPORT_EXPIRY'),
  missedSlotsConsumeRuns: z.literal(true),
  unknownLaunchRetainsTransportReservation: z.literal(true),
  noPlaintextRecall: z.literal(true),
  noAutomaticRenewal: z.literal(true),
});
export type StandingConsent = z.infer<typeof StandingConsentSchema>;
export type StandingContext = {
  agreementId: string;
  customerOrganizationId: string;
  termsVersion: number;
  termsDigest: string;
  scopeDigest: string;
  acceptedRecipientFingerprints: string[];
  cadenceHours: number;
  nextDueAnchor: string;
  coverageStart: string;
  coverageEnd: string;
  wrappingKeyArn: string;
  wrappingKeyFingerprint: string;
  baselineSnapshotId: string;
  baselineManifestDigest: string;
  baselineAssessment: DrillResourceAssessment;
};
export function standingSlots(startsAt: string, expiresAt: string, anchor: string, cadenceHours: number) {
  const starts = Date.parse(z.iso.datetime().parse(startsAt)),
    ends = Date.parse(z.iso.datetime().parse(expiresAt));
  const origin = Date.parse(z.iso.datetime().parse(anchor));
  const period = z.number().int().min(1).max(2160).parse(cadenceHours) * 3600000;
  if (starts >= ends) throw new Error('INVALID_AUTHORITY_WINDOW');
  const first = origin + Math.max(0, Math.ceil((starts - origin) / period)) * period;
  const count = first >= ends ? 0 : Math.ceil((ends - first) / period);
  if (count < 1 || count > 100) throw new Error('INFEASIBLE_STANDING_CADENCE');
  return Array.from({ length: count }, (_, index) => ({
    index,
    dueAt: new Date(first + index * period).toISOString(),
    executionNotAfter: new Date(Math.min(first + (index + 1) * period, ends)).toISOString(),
  }));
}
/** The supplied context comes from the exact accepted agreement and its locked durable schedule. */
export function previewStandingConsent(
  input: unknown,
  context: StandingContext,
  now = new Date(),
): StandingConsent {
  const value = StandingPreviewInputSchema.parse(input),
    starts = Date.parse(value.startsAt),
    ends = Date.parse(value.expiresAt);
  const baseline = assertDrillAdmission(context.baselineAssessment);
  if (
    Date.parse(baseline.snapshotExpiresAt) <= now.getTime() ||
    Date.parse(baseline.snapshotObservedEnd) > now.getTime()
  )
    throw new Error('CURRENT_RESOURCE_BASELINE_REQUIRED');
  if (
    !Number.isFinite(now.getTime()) ||
    starts < now.getTime() ||
    starts < Date.parse(context.coverageStart) ||
    ends > Date.parse(context.coverageEnd) ||
    ends > now.getTime() + 30 * 86400000
  )
    throw new Error('FINITE_FUTURE_CONSENT_WINDOW_REQUIRED');
  const recipients = [...context.acceptedRecipientFingerprints].sort();
  if (
    new Set(recipients).size !== recipients.length ||
    value.recipientFingerprint === value.customerRecipientFingerprint ||
    !recipients.includes(value.recipientFingerprint) ||
    !recipients.includes(value.customerRecipientFingerprint)
  )
    throw new Error('DISTINCT_PREVIOUSLY_ACCEPTED_RECIPIENTS_REQUIRED');
  const slots = standingSlots(value.startsAt, value.expiresAt, context.nextDueAnchor, context.cadenceHours);
  const perRun = BigInt(value.perRunTransportBudget),
    total = BigInt(value.totalTransportBudget);
  // Reservation is response transport including retries/base64/protocol JSON, NOT immutable artifact bytes.
  if (
    perRun < BigInt(ISOLATED_DRILL_PROFILE.encryptedBytes * 2) ||
    perRun > BigInt(ISOLATED_DRILL_PROFILE.transportBytes) ||
    slots.length > value.maxRuns ||
    total < perRun * BigInt(slots.length) ||
    total > perRun * BigInt(value.maxRuns)
  )
    throw new Error('CONSENT_BUDGET_CANNOT_MEET_ALL_DUE_SLOTS');
  return StandingConsentSchema.parse({
    format: 'exitbond-standing-drill-consent-v1',
    agreementId: context.agreementId,
    customerOrganizationId: context.customerOrganizationId,
    termsVersion: context.termsVersion,
    termsDigest: context.termsDigest,
    scopeDigest: context.scopeDigest,
    recipientFingerprint: value.recipientFingerprint,
    customerRecipientFingerprint: value.customerRecipientFingerprint,
    acceptedRecipientFingerprints: recipients,
    wrappingKeyArn: context.wrappingKeyArn,
    wrappingKeyFingerprint: context.wrappingKeyFingerprint,
    profileId: ISOLATED_DRILL_PROFILE.id,
    baselineSnapshotId: context.baselineSnapshotId,
    baselineManifestDigest: context.baselineManifestDigest,
    baselineAssessment: baseline,
    maximumEncryptedArtifactBytes: ISOLATED_DRILL_PROFILE.encryptedBytes,
    maximumLogicalBytes: ISOLATED_DRILL_PROFILE.logicalBytes,
    maximumReportBytes: ISOLATED_DRILL_PROFILE.reportBytes,
    maximumReportTests: ISOLATED_DRILL_PROFILE.reportTests,
    transportMeasure: DRILL_TRANSPORT_MEASURE,
    maximumAuthorizationChecks: ISOLATED_DRILL_PROFILE.transportRequests,
    perRunTransportBudget: value.perRunTransportBudget,
    totalTransportBudget: value.totalTransportBudget,
    startsAt: value.startsAt,
    expiresAt: value.expiresAt,
    dueAnchor: context.nextDueAnchor,
    cadenceHours: context.cadenceHours,
    maxRuns: value.maxRuns,
    slots,
    operationalDeadlinePolicy: 'NEXT_DUE_OR_AUTHORITY_EXPIRY_NOT_LEGAL_OR_REPORT_EXPIRY',
    missedSlotsConsumeRuns: true,
    unknownLaunchRetainsTransportReservation: true,
    noPlaintextRecall: true,
    noAutomaticRenewal: true,
  });
}
/** Confirmation must reproduce the preview exactly; a changed schedule/key/terms forces a new preview. */
export function validateStandingConfirmation(
  consent: unknown,
  context: StandingContext,
  now = new Date(),
): StandingConsent {
  const parsed = StandingConsentSchema.parse(consent);
  const recomputed = previewStandingConsent(
    {
      startsAt: parsed.startsAt,
      expiresAt: parsed.expiresAt,
      maxRuns: parsed.maxRuns,
      recipientFingerprint: parsed.recipientFingerprint,
      customerRecipientFingerprint: parsed.customerRecipientFingerprint,
      perRunTransportBudget: parsed.perRunTransportBudget,
      totalTransportBudget: parsed.totalTransportBudget,
    },
    context,
    now,
  );
  if (canonicalJson(parsed) !== canonicalJson(recomputed))
    throw new Error('STANDING_CONSENT_BINDING_CHANGED');
  return parsed;
}
export function standingAuthorityState(
  row: { state: 'ACTIVE' | 'PAUSED' | 'REVOKED'; expiresAt: string; consumedRuns: number; slotCount: number },
  now = new Date(),
) {
  if (row.state === 'REVOKED') return 'REVOKED';
  if (now.getTime() >= Date.parse(row.expiresAt)) return 'EXPIRED';
  if (row.state === 'PAUSED') return 'PAUSED';
  return row.consumedRuns >= row.slotCount ? 'EXHAUSTED' : 'ACTIVE';
}
