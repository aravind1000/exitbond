import { z } from 'zod';

const uuid = z.uuid(),
  units = z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
const objectId = z.string().min(1).max(100);
export const MigrationCreateSchema = z.strictObject({
  claimId: uuid,
  allowedObjectIds: z.array(objectId).min(1).max(10000),
  budgetUnits: units,
});
export const MigrationCommandSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  command: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('NOMINATE'), providerId: uuid }),
    z.strictObject({
      type: z.literal('GRANT'),
      objectIds: z.array(objectId).min(1).max(10000),
      expiresAt: z.iso.datetime(),
    }),
    z.strictObject({ type: z.literal('PROPOSE'), scopeDigest: digest, amountUnits: units }),
    z.strictObject({ type: z.literal('ACCEPT') }),
    z.strictObject({ type: z.literal('DELIVER'), deliveryDigest: digest }),
    z.strictObject({ type: z.literal('DISPUTE'), reasonDigest: digest }),
    z.strictObject({ type: z.literal('REVIEW'), amountUnits: units }),
    z.strictObject({ type: z.literal('RESOLVE_DISPUTE'), reasonDigest: digest, amountUnits: units }),
    z.strictObject({ type: z.literal('AUTHORIZE_PAYMENT') }),
    z.strictObject({ type: z.literal('REVOKE_ACCESS') }),
    z.strictObject({ type: z.literal('CANCEL') }),
  ]),
});
export const MigrationViewSchema = z.looseObject({
  id: uuid,
  claimId: uuid,
  customerId: uuid,
  providerId: uuid.optional(),
  state: z.enum([
    'REQUESTED',
    'NOMINATED',
    'ACCESS_GRANTED',
    'PROPOSED',
    'ACCEPTED',
    'DELIVERED',
    'DISPUTED',
    'REVIEWED',
    'PAYMENT_AUTHORIZED',
    'PAID',
    'CANCELLED',
  ]),
  revision: z.number().int().positive(),
  allowedObjectIds: z.array(objectId),
  approvedBudgetUnits: units,
  spentUnits: units,
  grant: z
    .looseObject({
      objectIds: z.array(objectId),
      expiresAt: z.number().int().nonnegative(),
      revokedAt: z.number().int().nonnegative().optional(),
    })
    .optional(),
  proposal: z.looseObject({ scopeDigest: digest, amountUnits: units, submittedBy: uuid }).optional(),
  deliveryDigest: digest.optional(),
  disputeDigest: digest.optional(),
  customerReviewedBy: uuid.optional(),
  reviewedAmountUnits: units.optional(),
  paymentApprovedBy: uuid.optional(),
  paymentTransaction: z
    .string()
    .regex(/^0x[a-fA-F0-9]{64}$/)
    .optional(),
  capabilities: z
    .strictObject({ manage: z.boolean(), deliver: z.boolean(), review: z.boolean(), pay: z.boolean() })
    .optional(),
});
export const MigrationPageSchema = z.looseObject({
  items: z.array(MigrationViewSchema).max(100),
  nextCursor: uuid.nullable(),
});
export const MigrationProviderPageSchema = z.looseObject({
  items: z.array(z.looseObject({ id: uuid, name: z.string() })).max(100),
  nextCursor: uuid.nullable(),
});
export const MigrationAccessSchema = z.looseObject({
  objectId,
  authorized: z.literal(true),
  expiresAt: z.iso.datetime(),
  artifactAccess: z.literal('CUSTOMER_SCOPED_PACKAGE_REQUIRED'),
  limitation: z.string(),
});
export const MigrationPageQuerySchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: uuid.optional(),
});
export type MigrationCreateInput = z.infer<typeof MigrationCreateSchema>;
export type MigrationCommandInput = z.infer<typeof MigrationCommandSchema>;
export type MigrationView = z.infer<typeof MigrationViewSchema>;
export type MigrationPageQuery = z.infer<typeof MigrationPageQuerySchema>;
