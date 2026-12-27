import { z } from 'zod';
import { generalNotificationPreferencesSchema } from './general-notifications.ts';

export const accountExportSections = [
  'profile',
  'memberships',
  'apiKeys',
  'sessions',
  'preferences',
  'privacyRequests',
  'notifications',
  'deletionRequests',
] as const;
export type AccountExportSection = (typeof accountExportSections)[number];
const uuid = z.uuid();
const instant = z.iso.datetime({ offset: true });
const nullableInstant = instant.nullable();
export const accountExportQuery = z.strictObject({
  section: z.enum(accountExportSections).default('profile'),
  cursor: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const privacyRecord = z.strictObject({
  id: uuid,
  organizationId: uuid,
  kind: z.enum(['DATA_EXPORT', 'DELETION_REVIEW', 'OFFBOARDING']),
  state: z.enum(['REQUESTED', 'UNDER_REVIEW', 'HELD', 'FULFILLED', 'WITHDRAWN']),
  reason: z.string().max(1000),
  createdAt: instant,
});
const rowSchemas = {
  profile: z.strictObject({
    id: uuid,
    email: z.string().max(320),
    disabled: z.boolean(),
    createdAt: instant,
  }),
  memberships: z.strictObject({
    id: uuid,
    role: z.enum(['vendor_owner', 'vendor_admin', 'vendor_operator', 'customer_owner', 'customer_member']),
    revokedAt: nullableInstant,
  }),
  apiKeys: z.strictObject({
    id: uuid,
    organizationId: uuid,
    name: z.string().max(200),
    scopes: z.array(z.string().max(100)).max(100),
    createdAt: instant,
    expiresAt: instant,
    revokedAt: nullableInstant,
    lastUsedAt: nullableInstant,
  }),
  sessions: z.strictObject({
    id: uuid,
    userAgent: z.string().max(300),
    createdAt: instant,
    expiresAt: instant,
    revokedAt: nullableInstant,
  }),
  preferences: z.strictObject({
    id: uuid,
    optionalEmail: z.boolean(),
    recoveryReminders: z.boolean(),
    updatedAt: instant,
    categoryPreferences: generalNotificationPreferencesSchema.shape.categories.optional(),
  }),
  privacyRequests: privacyRecord,
  notifications: z.strictObject({
    id: uuid,
    category: z.enum([
      'SECURITY',
      'LEGAL',
      'SUPPORT',
      'RECOVERY',
      'CLAIM',
      'AGREEMENT',
      'BILLING',
      'ACTIVITY',
    ]),
    resourceType: z.enum(['CASE', 'AGREEMENT', 'ACCOUNT', 'CLAIM', 'ORGANIZATION']),
    resourceId: uuid,
    messageKey: z.string().max(500),
    createdAt: instant,
    readAt: nullableInstant,
  }),
  deletionRequests: z.strictObject({
    id: uuid,
    state: z.enum(['ACCESS_REVOKED_PENDING_RETENTION_REVIEW', 'RETENTION_HOLD', 'COMPLETED']),
    requestedAt: instant,
    completedAt: nullableInstant,
  }),
} as const;
export type AccountExportItem = z.infer<(typeof rowSchemas)[AccountExportSection]>;
export interface AccountDataExportPage {
  format: 'exitbond-account-page-v1';
  userId: string;
  section: AccountExportSection;
  generatedAt: string;
  requestedLimit: number;
  afterId: string | null;
  items: AccountExportItem[];
  nextCursor: string | null;
  completeness: 'AUTHORIZED_PAGE_NOT_FULL_PRIVACY_FULFILLMENT';
  limitations: readonly string[];
}
export const accountExportLimitations = [
  'CURRENT_AUTHORIZED_RECORDS_ONLY;_REAUTHORIZE_EACH_PAGE',
  'LIVE_VIEW_NOT_A_POINT_IN_TIME_SNAPSHOT',
  'SESSIONS_SOURCE_LIMITED_TO_LATEST_100',
  'DEPARTED_ORGANIZATION_RECORDS_MAY_REQUIRE_REVIEW',
  'CREDENTIALS_RECOVERY_CONTENT_AND_OTHER_PEOPLES_RECORDS_EXCLUDED',
  'DOWNLOADING_DOES_NOT_FULFILL_A_PRIVACY_REQUEST',
] as const;
const cursorSchema = z.strictObject({
  version: z.literal(1),
  userId: uuid,
  section: z.enum(accountExportSections),
  after: uuid,
});
export function accountExportCursor(userId: string, section: AccountExportSection, after: string): string {
  const value = cursorSchema.parse({ version: 1, userId, section, after });
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function readAccountExportCursor(
  cursor: string,
  userId: string,
  section: AccountExportSection,
): string {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw Error('INVALID_ACCOUNT_EXPORT_CURSOR');
  try {
    const value = cursorSchema.parse(JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))));
    if (
      value.userId !== userId ||
      value.section !== section ||
      accountExportCursor(userId, section, value.after) !== cursor
    )
      throw Error();
    return value.after;
  } catch {
    throw Error('INVALID_ACCOUNT_EXPORT_CURSOR');
  }
}
export const ACCOUNT_EXPORT_ROW_BYTES = 16384;
export const ACCOUNT_EXPORT_RESPONSE_BYTES = 262144;
export function parseAccountDataExportPage(
  value: unknown,
  section: AccountExportSection,
  cursor?: string,
  limit = 25,
): AccountDataExportPage {
  const page = z
    .strictObject({
      format: z.literal('exitbond-account-page-v1'),
      userId: uuid,
      section: z.literal(section),
      generatedAt: instant,
      requestedLimit: z.literal(limit),
      afterId: uuid.nullable(),
      items: z.array(rowSchemas[section]).max(limit),
      nextCursor: z.string().nullable(),
      completeness: z.literal('AUTHORIZED_PAGE_NOT_FULL_PRIVACY_FULFILLMENT'),
      limitations: z
        .array(z.string())
        .min(accountExportLimitations.length)
        .max(accountExportLimitations.length + 1),
    })
    .parse(value);
  if (
    JSON.stringify(page.limitations.slice(0, accountExportLimitations.length)) !==
      JSON.stringify(accountExportLimitations) ||
    (page.limitations.length > accountExportLimitations.length &&
      page.limitations.at(-1) !== 'DURABLE_ACCOUNT_EXPORT_AUDIT_UNAVAILABLE')
  )
    throw Error('INVALID_ACCOUNT_EXPORT_RESPONSE');
  if (page.afterId !== (cursor ? readAccountExportCursor(cursor, page.userId, section) : null))
    throw Error('INVALID_ACCOUNT_EXPORT_RESPONSE');
  let previous = page.afterId ?? '';
  for (const item of page.items) {
    if (
      item.id <= previous ||
      new TextEncoder().encode(JSON.stringify(item)).byteLength > ACCOUNT_EXPORT_ROW_BYTES
    )
      throw Error('INVALID_ACCOUNT_EXPORT_RESPONSE');
    previous = item.id;
  }
  if (
    page.nextCursor !== null &&
    (!page.items.length || readAccountExportCursor(page.nextCursor, page.userId, section) !== previous)
  )
    throw Error('INVALID_ACCOUNT_EXPORT_RESPONSE');
  if (new TextEncoder().encode(JSON.stringify(page)).byteLength > ACCOUNT_EXPORT_RESPONSE_BYTES)
    throw Error('INVALID_ACCOUNT_EXPORT_RESPONSE');
  return page;
}
export const privacyRequestPage = z.strictObject({
  items: z.array(privacyRecord).max(100),
  nextCursor: uuid.nullable(),
  visibility: z.literal('CURRENT_REQUESTER_ONLY'),
  fulfillment: z.literal('READING_OR_DOWNLOADING_DOES_NOT_FULFILL_REQUESTS'),
});
export type PrivacyRequestPage = z.infer<typeof privacyRequestPage>;

export const legalHoldInput = z.strictObject({
  reference: z.string().trim().min(10).max(300),
  reason: z.string().trim().min(20).max(1000),
  confirmation: z.literal('PLACE_REFERENCED_LEGAL_HOLD'),
});
export const legalHoldReleaseInput = z.strictObject({
  expectedRevision: z.number().int().positive(),
  reference: z.string().trim().min(10).max(300),
  confirmation: z.literal('RELEASE_REFERENCED_LEGAL_HOLD'),
});
export const privacyReviewInput = z.strictObject({
  expectedRevision: z.number().int().positive(),
  state: z.enum(['UNDER_REVIEW', 'HELD', 'WITHDRAWN']),
  reference: z.string().trim().min(10).max(300),
});
export const legalHoldPage = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: uuid,
        reference: z.string(),
        reason: z.string(),
        revision: z.number().int().positive(),
        placedAt: instant,
        releasedAt: nullableInstant,
        releaseReference: z.string().nullable(),
      }),
    )
    .max(100),
  nextCursor: uuid.nullable(),
});
const reviewRequest = privacyRecord.extend({
  revision: z.number().int().positive(),
  reviewedAt: nullableInstant,
});
export const privacyReviewDetail = z.strictObject({
  request: reviewRequest,
  history: z
    .array(
      z.strictObject({
        id: uuid,
        actorId: uuid,
        priorRevision: z.number().int().positive(),
        revision: z.number().int().positive(),
        state: z.enum(['UNDER_REVIEW', 'HELD', 'WITHDRAWN']),
        reviewReference: z.string(),
        blockers: z.array(z.string()),
        createdAt: instant,
      }),
    )
    .max(100),
  historyLimit: z.literal(100),
  blockers: z.array(z.string()).nullable(),
  fulfillmentAvailable: z.literal(false),
  customerArtifactsUnchanged: z.literal(true),
  financialObligationsUnchanged: z.literal(true),
});
export const privacyReviewQueue = z.strictObject({
  items: z.array(reviewRequest.omit({ reason: true })).max(100),
  nextCursor: uuid.nullable(),
});
export type PrivacyReviewDetail = z.infer<typeof privacyReviewDetail>;
export type LegalHoldPage = z.infer<typeof legalHoldPage>;
