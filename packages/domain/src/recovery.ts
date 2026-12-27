import { z } from 'zod';

export const RECOVERY_LIMITS = Object.freeze({
  objects: 2000,
  objectBytes: 16 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
  manifestBytes: 4 * 1024 * 1024,
});
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime({ offset: false });
export const RecoveryObjectSchema = z.strictObject({
  id: identifier,
  sourceId: z.number().int().positive(),
  type: z.enum(['book', 'chapter', 'page', 'attachment', 'image']),
  title: z.string().min(1).max(255),
  parentId: identifier.nullable(),
  sourceUpdatedAt: z.string().max(64),
  sha256: digest,
  bytes: z.number().int().nonnegative().max(RECOVERY_LIMITS.objectBytes),
  contentType: z.enum([
    'application/json',
    'text/html',
    'application/octet-stream',
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    'text/plain',
  ]),
  allowedPrincipals: z.array(identifier).min(1).max(100),
  permissionEvidence: z
    .array(z.strictObject({ principal: identifier, granted: z.boolean(), observedAt: instant }))
    .min(2)
    .max(200),
  sourcePermissionOverrides: z
    .strictObject({
      ownerId: z.number().int().positive().nullable(),
      roles: z
        .array(
          z.strictObject({
            roleId: z.number().int().positive(),
            view: z.boolean(),
            create: z.boolean(),
            update: z.boolean(),
            delete: z.boolean(),
          }),
        )
        .max(1000),
      fallback: z.strictObject({
        inheriting: z.boolean(),
        view: z.boolean().nullable(),
        create: z.boolean().nullable(),
        update: z.boolean().nullable(),
        delete: z.boolean().nullable(),
      }),
    })
    .optional(),
});
export const RecoveryManifestSchema = z.strictObject({
  format: z.literal('exitbond-recovery-v1'),
  snapshotId: z.uuid(),
  agreementId: identifier,
  customerOrganizationId: identifier,
  source: z.strictObject({
    provider: z.literal('bookstack'),
    instanceId: z.string().min(1).max(128),
    version: z.literal('v26.05.5'),
    visibility: z.literal('approved-scope-visible-to-probed-source-users'),
  }),
  scope: z.strictObject({
    version: z.number().int().positive(),
    bookIds: z.array(z.number().int().positive()).min(1).max(100),
    profile: z.literal('explicit-principal-probes-v1'),
    requiredObjectIds: z.array(identifier).min(1).max(RECOVERY_LIMITS.objects),
  }),
  observedStart: instant,
  observedEnd: instant,
  expiresAt: instant,
  consistency: z.literal('two-observations-no-change-detected-not-point-in-time'),
  encryption: z.strictObject({
    format: z.literal('age-v1'),
    recipientFingerprints: z.array(digest).min(1).max(10),
  }),
  objects: z.array(RecoveryObjectSchema).max(RECOVERY_LIMITS.objects),
  inventoryTotals: z.strictObject({
    book: z.number().int().nonnegative(),
    chapter: z.number().int().nonnegative(),
    page: z.number().int().nonnegative(),
    attachment: z.number().int().nonnegative(),
    image: z.number().int().nonnegative(),
  }),
  exclusions: z.array(z.string().max(500)).max(100),
  errors: z
    .array(
      z.strictObject({
        objectId: identifier,
        code: z.enum(['UNMAPPABLE_PERMISSION', 'MISSING', 'UNSUPPORTED', 'DRIFT']),
        mandatory: z.boolean(),
      }),
    )
    .max(RECOVERY_LIMITS.objects),
});
export type RecoveryManifest = z.infer<typeof RecoveryManifestSchema>;
export type RecoveryObject = z.infer<typeof RecoveryObjectSchema>;

/** JSON-only deterministic serialization. Inputs with non-JSON values fail closed. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  throw new Error('NON_JSON_VALUE');
}

export function canRead(object: RecoveryObject, principal: string): boolean {
  return object.allowedPrincipals.includes(principal);
}

export function assertManifestStructure(input: unknown): RecoveryManifest {
  const manifest = RecoveryManifestSchema.parse(input);
  if (
    Date.parse(manifest.observedStart) > Date.parse(manifest.observedEnd) ||
    Date.parse(manifest.observedEnd) >= Date.parse(manifest.expiresAt)
  )
    throw new Error('INVALID_OBSERVATION_WINDOW');
  const ids = new Map(manifest.objects.map((object) => [object.id, object]));
  if (ids.size !== manifest.objects.length) throw new Error('DUPLICATE_OBJECT');
  if (new Set(manifest.scope.requiredObjectIds).size !== manifest.scope.requiredObjectIds.length)
    throw new Error('DUPLICATE_REQUIRED_OBJECT');
  if (manifest.objects.reduce((sum, object) => sum + object.bytes, 0) > RECOVERY_LIMITS.totalBytes)
    throw new Error('PACKAGE_TOO_LARGE');
  for (const id of manifest.scope.requiredObjectIds)
    if (!ids.has(id)) throw new Error('MISSING_REQUIRED_OBJECT');
  if (manifest.errors.some((error) => error.mandatory)) throw new Error('MANDATORY_OBJECT_FAILED');
  for (const type of ['book', 'chapter', 'page', 'attachment', 'image'] as const) {
    if (manifest.inventoryTotals[type] !== manifest.objects.filter((object) => object.type === type).length)
      throw new Error('INVENTORY_MISMATCH');
  }
  for (const object of manifest.objects) {
    if (object.id !== `${object.type}:${object.sourceId}`) throw new Error('SOURCE_ID_MISMATCH');
    if (new Set(object.allowedPrincipals).size !== object.allowedPrincipals.length)
      throw new Error('DUPLICATE_PRINCIPAL');
    const evidence = new Map(object.permissionEvidence.map((probe) => [probe.principal, probe]));
    if (evidence.size !== object.permissionEvidence.length) throw new Error('DUPLICATE_PERMISSION_PROBE');
    if (!object.permissionEvidence.some((probe) => !probe.granted)) throw new Error('MISSING_DENIAL_PROBE');
    for (const principal of object.allowedPrincipals)
      if (evidence.get(principal)?.granted !== true) throw new Error('UNPROVEN_GRANT');
    for (const probe of object.permissionEvidence) {
      if (probe.granted !== object.allowedPrincipals.includes(probe.principal))
        throw new Error('PERMISSION_MAPPING_MISMATCH');
      if (
        Date.parse(probe.observedAt) < Date.parse(manifest.observedStart) ||
        Date.parse(probe.observedAt) > Date.parse(manifest.observedEnd)
      )
        throw new Error('PROBE_OUTSIDE_OBSERVATION');
    }
    if (object.type === 'book') {
      if (object.parentId !== null || !manifest.scope.bookIds.includes(object.sourceId))
        throw new Error('OUT_OF_SCOPE_BOOK');
      continue;
    }
    const parent = object.parentId === null ? undefined : ids.get(object.parentId);
    if (
      !parent ||
      !(
        { chapter: ['book'], page: ['book', 'chapter'], attachment: ['page'], image: ['page'] }[
          object.type
        ] as string[]
      ).includes(parent.type)
    )
      throw new Error('INVALID_RELATIONSHIP');
    // This restrictive profile refuses a child that would reveal an inaccessible parent.
    if (object.allowedPrincipals.some((principal) => !parent.allowedPrincipals.includes(principal)))
      throw new Error('PARENT_PERMISSION_MISMATCH');
  }
  return manifest;
}

export const recoveryManifestJsonSchema = z.toJSONSchema(RecoveryManifestSchema);
