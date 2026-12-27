import { z } from 'zod';
import { RECOVERY_LIMITS, RecoveryObjectSchema } from './recovery.ts';

export const migrationDigest = z.string().regex(/^[a-f0-9]{64}$/);
const objectId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/);
const instant = z.iso.datetime();
export const MigrationDeliveryGrantSchema = z
  .strictObject({
    format: z.literal('exitbond-migration-delivery-grant-v1'),
    migrationId: z.uuid(),
    claimId: z.uuid(),
    customerId: z.uuid(),
    providerId: z.uuid(),
    agreementId: z.uuid(),
    termsDigest: migrationDigest,
    snapshotRecordId: z.uuid(),
    snapshotId: z.uuid(),
    sourceManifestDigest: migrationDigest,
    migrationRevision: z.number().int().positive(),
    objectIds: z.array(objectId).min(1).max(RECOVERY_LIMITS.objects),
    providerRecipient: z.string().regex(/^age1[0-9a-z]{58}$/),
    providerRecipientFingerprint: migrationDigest,
    issuedAt: instant,
    expiresAt: instant,
  })
  .superRefine((value, context) => {
    if (new Set(value.objectIds).size !== value.objectIds.length)
      context.addIssue({ code: 'custom', message: 'Duplicate object' });
    if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt))
      context.addIssue({ code: 'custom', message: 'Invalid grant interval' });
  });
export type MigrationDeliveryGrant = z.infer<typeof MigrationDeliveryGrantSchema>;
export const MigrationSourceInputSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  snapshotId: z.uuid(),
  providerRecipient: z.string().regex(/^age1[0-9a-z]{58}$/),
});
export type MigrationSourceInput = z.infer<typeof MigrationSourceInputSchema>;
export const MigrationSourceCommitmentSchema = z.strictObject({
  grantDigest: migrationDigest,
  packageDigest: migrationDigest,
});
export type MigrationSourceCommitment = z.infer<typeof MigrationSourceCommitmentSchema>;
export const MigrationSourceDescriptorSchema = z.strictObject({
  grant: MigrationDeliveryGrantSchema,
  grantDigest: migrationDigest,
  persistence: z.literal('NOT_RECORDED'),
  artifactAccess: z.literal('CUSTOMER_MANAGED_FILE_HANDOFF'),
  migrationWorkCompleted: z.literal(false),
  paymentExecuted: z.literal(false),
});
export const MigrationDeliveryBindingSchema = z.strictObject({
  id: z.uuid(),
  grant: MigrationDeliveryGrantSchema,
  grantDigest: migrationDigest,
  packageDigest: migrationDigest.nullable(),
  sourceReceived: z.boolean(),
  artifactAccess: z.literal('CUSTOMER_MANAGED_FILE_HANDOFF'),
  migrationWorkCompleted: z.literal(false),
  paymentExecuted: z.literal(false),
});
export const MigrationPackageObjectSchema = RecoveryObjectSchema.pick({
  id: true,
  type: true,
  title: true,
  sha256: true,
  bytes: true,
  contentType: true,
})
  .extend({
    parentId: objectId.nullable(),
    relationship: z.enum(['PRESERVED', 'PARENT_NOT_GRANTED']),
    sourceObjectDigest: migrationDigest,
  })
  .strict();
export const MigrationPackageManifestSchema = z.strictObject({
  format: z.literal('exitbond-migration-package-v1'),
  grant: MigrationDeliveryGrantSchema,
  grantDigest: migrationDigest,
  sourceManifestDigest: migrationDigest,
  sourceScopeDigest: migrationDigest,
  sourceObservedStart: instant,
  sourceObservedEnd: instant,
  createdAt: instant,
  accessBasis: z.literal('CUSTOMER_MIGRATION_GRANT_NOT_SOURCE_ACL'),
  objects: z.array(MigrationPackageObjectSchema).min(1).max(RECOVERY_LIMITS.objects),
});
export type MigrationPackageManifest = z.infer<typeof MigrationPackageManifestSchema>;

export function parseMigrationGrant(value: unknown, now: number): MigrationDeliveryGrant {
  const parsed = MigrationDeliveryGrantSchema.safeParse(value);
  if (!parsed.success) throw new Error('INVALID_MIGRATION_GRANT');
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now < Date.parse(parsed.data.issuedAt) ||
    now >= Date.parse(parsed.data.expiresAt)
  ) {
    throw new Error('MIGRATION_GRANT_EXPIRED_OR_NOT_YET_VALID');
  }
  return parsed.data;
}
