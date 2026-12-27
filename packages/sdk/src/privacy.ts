import { z } from 'zod';
import {
  type AccountDataExportPage,
  type AccountExportSection,
  accountExportQuery,
  legalHoldInput,
  legalHoldPage,
  legalHoldReleaseInput,
  parseAccountDataExportPage,
  privacyRequestPage,
  privacyReviewDetail,
  privacyReviewInput,
  privacyReviewQueue,
} from '../../domain/src/privacy.ts';

export type {
  AccountDataExportPage,
  AccountExportSection,
  PrivacyRequestPage,
} from '../../domain/src/privacy.ts';
export type PrivacyRequest = <T>(path: string) => Promise<T>;
export async function getAccountDataExportPage(
  request: PrivacyRequest,
  input: { section: AccountExportSection; cursor?: string; limit?: number },
): Promise<AccountDataExportPage> {
  const query = accountExportQuery.parse(input);
  const params = new URLSearchParams({ section: query.section, limit: String(query.limit) });
  if (query.cursor) params.set('cursor', query.cursor);
  return parseAccountDataExportPage(
    await request<unknown>('/account/data-export?' + params),
    query.section,
    query.cursor,
    query.limit,
  );
}
export async function listPrivacyRequests(
  request: PrivacyRequest,
  organizationId: string,
  query: { cursor?: string; limit?: number } = {},
) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId))
    throw Error('INVALID_ORGANIZATION_ID');
  const params = new URLSearchParams();
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const page = privacyRequestPage.parse(
    await request<unknown>(`/organizations/${organizationId}/privacy-requests?${params}`),
  );
  if (
    page.items.some((item) => item.organizationId !== organizationId) ||
    page.items.length > (query.limit ?? 25) ||
    (page.nextCursor && page.nextCursor !== page.items.at(-1)?.id)
  )
    throw Error('INVALID_PRIVACY_RESPONSE_SCOPE');
  return page;
}

type MutationRequest = <T>(
  path: string,
  init?: { method?: string; body?: unknown; idempotencyKey?: string },
) => Promise<T>;
/** Human session + CSRF headers are supplied by the caller. API keys never acquire review authority. */
export class PrivacyReviewOperations {
  constructor(private readonly request: MutationRequest) {}
  async queue(query: { organizationId?: string; cursor?: string; limit?: number } = {}) {
    const input = z
      .strictObject({
        organizationId: z.uuid().optional(),
        cursor: z.uuid().optional(),
        limit: z.number().int().min(1).max(100).default(25),
      })
      .parse(query);
    const params = new URLSearchParams({ limit: String(input.limit) });
    if (input.organizationId) params.set('organizationId', input.organizationId);
    if (input.cursor) params.set('cursor', input.cursor);
    const page = privacyReviewQueue.parse(await this.request('/privacy-reviews?' + params));
    if (
      page.items.length > input.limit ||
      (input.organizationId && page.items.some((item) => item.organizationId !== input.organizationId)) ||
      (page.nextCursor && page.nextCursor !== page.items.at(-1)?.id)
    )
      throw Error('INVALID_PRIVACY_RESPONSE_SCOPE');
    return page;
  }
  async detail(requestId: string) {
    const result = privacyReviewDetail.parse(
      await this.request(`/privacy-requests/${z.uuid().parse(requestId)}/review`),
    );
    if (result.request.id !== requestId) throw Error('INVALID_PRIVACY_RESPONSE_SCOPE');
    return result;
  }
  async holds(organizationId: string, cursor?: string) {
    return legalHoldPage.parse(
      await this.request(
        `/organizations/${z.uuid().parse(organizationId)}/legal-holds${cursor ? '?cursor=' + z.uuid().parse(cursor) : ''}`,
      ),
    );
  }
  async placeHold(organizationId: string, body: z.input<typeof legalHoldInput>, idempotencyKey: string) {
    return z
      .strictObject({
        id: z.uuid(),
        organizationId: z.literal(z.uuid().parse(organizationId)),
        revision: z.literal(1),
        releasedAt: z.null(),
      })
      .parse(
        await this.mutate(
          `/organizations/${organizationId}/legal-holds`,
          legalHoldInput.parse(body),
          idempotencyKey,
        ),
      );
  }
  async releaseHold(holdId: string, body: z.input<typeof legalHoldReleaseInput>, idempotencyKey: string) {
    const input = legalHoldReleaseInput.parse(body);
    return z
      .strictObject({
        id: z.literal(z.uuid().parse(holdId)),
        revision: z.literal(input.expectedRevision + 1),
        released: z.literal(true),
      })
      .parse(await this.mutate(`/legal-holds/${holdId}/release`, input, idempotencyKey));
  }
  async review(requestId: string, body: z.input<typeof privacyReviewInput>, idempotencyKey: string) {
    const input = privacyReviewInput.parse(body);
    return z
      .strictObject({
        id: z.literal(z.uuid().parse(requestId)),
        state: z.literal(input.state),
        revision: z.literal(input.expectedRevision + 1),
        fulfillmentAvailable: z.literal(false),
      })
      .parse(await this.mutate(`/privacy-requests/${requestId}/review`, input, idempotencyKey));
  }
  private mutate(path: string, body: unknown, key: string) {
    const idempotencyKey = z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{8,100}$/)
      .parse(key);
    return this.request(path, { method: 'POST', body, idempotencyKey });
  }
}
