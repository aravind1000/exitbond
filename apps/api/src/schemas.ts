import { z } from 'zod';
export const uuid = z.string().uuid();
export const organizationInput = z
  .object({ name: z.string().trim().min(2).max(160), kind: z.enum(['VENDOR', 'CUSTOMER']) })
  .strict();
export const relationshipInput = z.object({ vendorOrgId: uuid, customerOrgId: uuid }).strict();
export const termsSchema = z
  .object({
    scope: z
      .object({
        bookIds: z.array(z.number().int().positive()).min(1).max(100),
        pageIds: z.array(z.number().int().positive()).min(1).max(10000),
        requiredObjectIds: z.array(z.string().min(1).max(100)).min(1).max(10000),
        mappings: z.record(z.string().max(100), z.array(z.string().min(1).max(200)).min(1).max(100)),
        recipientFingerprints: z.array(z.string().min(16).max(128)).min(1).max(10),
        profile: z.literal('explicit-principal-probes-v1'),
        exclusions: z.array(z.string().min(1).max(1000)).min(1).max(50),
        sourceVersion: z.string().min(1).max(100),
        capabilityAcknowledgement: z.string().min(20).max(5000),
      })
      .strict(),
    exportScheduleHours: z.number().int().min(1).max(720),
    testScheduleHours: z.number().int().min(1).max(2160),
    coverageStart: z.iso.datetime(),
    coverageEnd: z.iso.datetime(),
    noticeDeadline: z.iso.datetime(),
    cureHours: z.number().int().min(1).max(8760),
    challengeHours: z.number().int().min(1).max(8760),
    appealHours: z.number().int().min(1).max(8760),
    reserveCap: z.string().regex(/^[1-9][0-9]{0,77}$/),
    asset: z.enum(['USDC', 'TESTUSDC']),
    chainId: z.union([z.literal(8453), z.literal(84532), z.literal(31337)]),
    commitment: z
      .object({ format: z.literal('exitbond-private-terms-v1'), nonce: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .optional(),
    beneficiary: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
    payoutRules: z.string().min(20).max(5000),
    migrationScope: z.string().min(10).max(5000),
    terminationConditions: z.string().min(20).max(5000),
    reviewerArrangement: z
      .object({
        primary: z.string().min(3).max(300),
        backup: z.string().min(3).max(300),
        escalation: z.string().min(20).max(3000),
        execution: z
          .object({
            primaryUserId: uuid,
            backupUserId: uuid,
            approverUserId: uuid,
            reviewerTimeoutHours: z.number().int().min(1).max(26280),
          })
          .strict()
          .optional(),
      })
      .strict(),
    termsVersion: z.string().min(1).max(80),
    legalStatus: z.literal('DRAFT_NOT_APPROVED'),
  })
  .strict()
  .superRefine((t, ctx) => {
    if ((t.chainId === 31337) !== (t.asset === 'TESTUSDC'))
      ctx.addIssue({
        code: 'custom',
        path: ['asset'],
        message: 'Local simulation must use TESTUSDC; external Base networks must use native USDC',
      });
    if (new Date(t.coverageStart) >= new Date(t.coverageEnd))
      ctx.addIssue({ code: 'custom', path: ['coverageEnd'], message: 'Coverage end must follow start' });
    if (new Date(t.noticeDeadline) < new Date(t.coverageEnd))
      ctx.addIssue({
        code: 'custom',
        path: ['noticeDeadline'],
        message: 'Notice deadline must include claim tail after coverage',
      });
    if (new Set(t.scope.bookIds).size !== t.scope.bookIds.length)
      ctx.addIssue({
        code: 'custom',
        path: ['scope', 'bookIds'],
        message: 'Duplicate source IDs are not allowed',
      });
    const execution = t.reviewerArrangement.execution;
    if (
      execution &&
      (new Set([execution.primaryUserId, execution.backupUserId, execution.approverUserId]).size !== 3 ||
        execution.reviewerTimeoutHours <= t.cureHours + t.challengeHours)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['reviewerArrangement', 'execution'],
        message: 'Independent reviewer identities and timeout after cure/challenge are required',
      });
  });
export const agreementInput = z
  .object({
    vendorOrgId: uuid,
    customerOrgId: uuid,
    service: z.string().min(2).max(160),
    protectedAccount: z.string().min(2).max(300),
    terms: termsSchema,
  })
  .strict();
export const acceptanceInput = z
  .object({ organizationId: uuid, termsDigest: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export const apiKeyInput = z
  .object({
    organizationId: uuid,
    name: z.string().min(2).max(100),
    scopes: z
      .array(
        z.enum([
          'agreements:read',
          'agreements:write',
          'recovery:read',
          'recovery:write',
          'audit:read',
          'claims:read',
          'claims:write',
          'migrations:read',
          'migrations:write',
          'webhooks:read',
          'webhooks:write',
        ]),
      )
      .min(1)
      .max(11),
    expiresAt: z.iso.datetime(),
  })
  .strict();
export const contactInput = z
  .object({
    email: z.email().max(250),
    subject: z.string().min(3).max(160),
    message: z.string().min(20).max(5000),
  })
  .strict();
export const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: uuid.optional(),
});
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const result = z.toJSONSchema(schema, { target: 'draft-7', unrepresentable: 'any' });
  delete result.$schema;
  return result;
}
export type AgreementInput = z.infer<typeof agreementInput>;
