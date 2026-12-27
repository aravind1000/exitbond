import {
  type AuditExportInput,
  type AuditExportPage,
  getAuditExportDownload,
  getAuditExportPage,
} from './audit.ts';
import { GeneralNotificationOperations } from './general-notifications.ts';
import { MigrationOperations } from './migrations.ts';
import {
  type AccountExportSection,
  getAccountDataExportPage,
  listPrivacyRequests,
  PrivacyReviewOperations,
} from './privacy.ts';

export type {
  GeneralNotificationPage,
  GeneralNotificationPreferences,
  GeneralNotificationQuery,
} from './general-notifications.ts';
export type {
  MigrationCommandInput,
  MigrationCreateInput,
  MigrationDeliveryGrant,
  MigrationPageQuery,
  MigrationSourceCommitment,
  MigrationSourceInput,
  MigrationView,
} from './migrations.ts';
export type { AccountDataExportPage, AccountExportSection, PrivacyRequestPage } from './privacy.ts';

import {
  type BillingApprovalInput,
  type BillingCommandInput,
  type BillingInvoiceQuery,
  BillingOperations,
  type BillingRefundInput,
  type BillingReviewQuery,
  type BillingSnapshot,
} from './billing.ts';

export type { AuditExportEvent, AuditExportInput, AuditExportPage } from './audit.ts';

import type { NotificationDeliveryPage, NotificationDeliveryQuery } from './notifications.ts';
import { listNotificationDeliveries as fetchNotificationDeliveries } from './notifications.ts';
import type { PublicProtectionProof } from './public-proof.ts';

export type {
  NotificationDelivery,
  NotificationDeliveryPage,
  NotificationDeliveryQuery,
} from './notifications.ts';

import type { NotificationFeedbackPage, NotificationFeedbackQuery } from './notification-feedback.ts';
import { listNotificationProviderFeedback as fetchNotificationProviderFeedback } from './notification-feedback.ts';

export type {
  BillingApprovalInput,
  BillingCatalog,
  BillingCommandInput,
  BillingInvoiceQuery,
  BillingInvoices,
  BillingQueuedCommand,
  BillingRefundApproval,
  BillingRefundInput,
  BillingRefundReview,
  BillingRequestedRefund,
  BillingReviewQuery,
  BillingSnapshot,
} from './billing.ts';
export type {
  NotificationFeedbackItem,
  NotificationFeedbackPage,
  NotificationFeedbackQuery,
} from './notification-feedback.ts';

import type {
  StandingAuthority,
  StandingAutomationKey,
  StandingConfiguration,
  StandingConsent,
  StandingPreviewInput,
  StandingRequest,
} from './standing-drill.ts';

export type { PublicProtectionProof, PublicReserveEvidence } from './public-proof.ts';
export type {
  StandingAuthority,
  StandingAutomationKey,
  StandingConfiguration,
  StandingConsent,
  StandingPreviewInput,
  StandingRequest,
} from './standing-drill.ts';
export interface Organization {
  id: string;
  name: string;
  kind: 'VENDOR' | 'CUSTOMER';
  role: string;
}
export interface Agreement {
  id: string;
  vendorOrgId: string;
  customerOrgId: string;
  service: string;
  protectedAccount: string;
  terms: Record<string, unknown>;
  termsDigest: string;
  version: number;
  acceptance: 'DRAFT' | 'ACCEPTED';
  financialStatus: 'UNFUNDED' | 'PENDING' | 'FINALIZED' | 'LOCAL_FINALIZED';
  currentFundingStatus: 'UNFUNDED' | 'PENDING' | 'FINALIZED' | 'LOCAL_FINALIZED' | 'STALE';
  fundingEvidence: {
    health: { state: string };
    observedAt: string | null;
    fresh: boolean;
    storedAmountsAreLastKnown: true;
  };
  chainId: number | null;
  asset: string;
  financialEnvironment: 'LOCAL_SIMULATION' | 'BASE_SEPOLIA_EXTERNAL' | 'BASE_MAINNET' | 'UNBOUND';
  reserveCap: string;
  finalizedAllocation: string;
  recoveryStatus: string;
  coverageStart: string;
  coverageEnd: string;
  noticeDeadline: string;
  createdAt: string;
  revision: number;
  protectionState: string;
  acceptances: Array<{ organizationId: string; userId: string; acceptedAt: string; termsDigest: string }>;
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export interface ClaimRecord {
  id: string;
  agreementId: string;
  state: string;
  settlement: string;
  paidUnits: string;
  revision: number;
  settlementProjection?: {
    source: string;
    observedAt: string | null;
    fresh: boolean;
    historicalSettlement: string;
    historicalPaidUnits: string;
    historicalPayoutTransaction: string | null;
    automaticRebroadcast: false;
    indexerHealth: {
      state: 'UNKNOWN' | 'VERIFYING' | 'UNHEALTHY' | 'HEALTHY';
      lastSuccessAt: string | null;
      lastFailureAt: string | null;
      errorCode: string | null;
    };
    paidUnitsMeaning: 'CURRENT_VERIFIABLE_INDEXED_UNITS_NOT_PROOF_OF_NONPAYMENT';
  };
}
export type FinancialSeat = 'VENDOR' | 'CUSTOMER' | 'REVIEWER' | 'BACKUP' | 'APPROVER';
export interface FinancialTransactionPreview {
  id: string;
  chainId: 31337 | 84532 | 8453;
  environment: string;
  from: string;
  to: string;
  data: string;
  value: string;
  gasUnits: string;
  estimatedTotalFeeWei: string;
  asset: 'TESTUSDC' | 'USDC';
  amountUnits: string;
  beneficiary: string;
  tokenAddress: string;
  escrow: string;
  action: string;
  termsDigest: string;
}
export type WebhookEvent =
  | 'agreement.drafted.v1'
  | 'agreement.accepted.v1'
  | 'recovery.requested.v1'
  | 'claim.transitioned.v1'
  | 'migration.transitioned.v1';
export interface WebhookEndpoint {
  id: string;
  organizationId: string;
  url: string;
  events: WebhookEvent[];
  state: 'ACTIVE' | 'REVOKED';
  keyVersion: number;
  revision: number;
  createdAt: string;
  revokedAt: string | null;
}
export interface WebhookDelivery {
  id: string;
  eventId: string;
  state: 'PENDING' | 'LEASED' | 'SUCCEEDED' | 'DEAD';
  attempts: number;
  replays: number;
  availableAt: string;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}
export interface RecoveryJob {
  id: string;
  agreementId: string;
  state: 'QUEUED' | 'RUNNING' | 'WAITING_DEPENDENCY' | 'SUCCEEDED' | 'FAILED' | 'BLOCKED' | 'CANCELLED';
  createdAt: string;
  errorCode?: string | null;
  attempts?: number;
  executionFailures?: number;
  dependencyRounds?: number;
}
export interface RecoveryWork {
  id: string;
  kind: 'EXPORT' | 'DRILL';
  state: RecoveryJob['state'];
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  executionFailures: number | null;
  dependencyRounds: number;
}
export class ExitBondError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string,
  ) {
    super(message);
  }
}
export interface ClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}
export class ExitBondClient {
  readonly notifications = new GeneralNotificationOperations((path, init) => this.request(path, init));
  readonly migrations = new MigrationOperations((path, init) => this.request(path, init));
  readonly privacyReview = new PrivacyReviewOperations((path, init) => this.request(path, init));
  private readonly billing = new BillingOperations((path, init) => this.request(path, init));
  private readonly fetcher: typeof fetch;
  private readonly base: string;
  constructor(private readonly options: ClientOptions) {
    this.base = options.baseUrl.replace(/\/$/, '');
    this.fetcher = options.fetch ?? fetch;
  }
  accountDataExport(input: { section: AccountExportSection; cursor?: string; limit?: number }) {
    return getAccountDataExportPage((path) => this.request(path), input);
  }
  privacyRequests(organizationId: string, query: { cursor?: string; limit?: number } = {}) {
    return listPrivacyRequests((path) => this.request(path), organizationId, query);
  }
  async request<T>(
    path: string,
    init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const response = await this.fetcher(this.base + '/api/v1' + path, {
      method: init.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(this.options.apiKey ? { authorization: 'Bearer ' + this.options.apiKey } : {}),
        ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
        ...this.options.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (!response.ok) {
      const body = (await response.json()) as {
        error?: { code?: string; message?: string; requestId?: string };
      };
      throw new ExitBondError(
        response.status,
        body.error?.code ?? 'HTTP_ERROR',
        body.error?.message ?? 'Request failed',
        body.error?.requestId,
      );
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }
  listAgreements(cursor?: string): Promise<Page<Agreement>> {
    return this.request('/agreements' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  }
  getBilling(organizationId: string): Promise<BillingSnapshot> {
    return this.billing.snapshot(organizationId);
  }
  listBillingPlans(organizationId: string) {
    return this.billing.plans(organizationId);
  }
  createBillingCommand(organizationId: string, body: BillingCommandInput, idempotencyKey: string) {
    return this.billing.command(organizationId, body, idempotencyKey);
  }
  createBillingCheckout(organizationId: string, planId: string, idempotencyKey: string) {
    return this.createBillingCommand(organizationId, { kind: 'CHECKOUT', planId }, idempotencyKey);
  }
  createBillingPortal(organizationId: string, idempotencyKey: string) {
    return this.createBillingCommand(organizationId, { kind: 'PORTAL' }, idempotencyKey);
  }
  changeBillingPlan(organizationId: string, planId: string, idempotencyKey: string) {
    return this.createBillingCommand(organizationId, { kind: 'CHANGE_PLAN', planId }, idempotencyKey);
  }
  cancelBillingSubscription(organizationId: string, idempotencyKey: string) {
    return this.createBillingCommand(organizationId, { kind: 'CANCEL' }, idempotencyKey);
  }
  listBillingInvoices(organizationId: string, query: BillingInvoiceQuery = {}) {
    return this.billing.invoices(organizationId, query);
  }
  requestBillingRefund(organizationId: string, body: BillingRefundInput, idempotencyKey: string) {
    return this.billing.refund(organizationId, body, idempotencyKey);
  }
  listBillingRefundReview(query: BillingReviewQuery = {}) {
    return this.billing.review(query);
  }
  approveBillingRefund(id: string, body: BillingApprovalInput) {
    return this.billing.approve(id, body);
  }
  listNotificationDeliveries(
    query: Partial<NotificationDeliveryQuery> = {},
  ): Promise<NotificationDeliveryPage> {
    return fetchNotificationDeliveries((path) => this.request(path), query);
  }
  listNotificationProviderFeedback(
    query: Partial<NotificationFeedbackQuery> = {},
  ): Promise<NotificationFeedbackPage> {
    return fetchNotificationProviderFeedback((path) => this.request(path), query);
  }
  getAuditExportPage(input: AuditExportInput): Promise<AuditExportPage> {
    return getAuditExportPage(<T>(path: string) => this.request<T>(path), input);
  }
  downloadAuditExportPage(input: AuditExportInput, format: 'json' | 'csv') {
    return getAuditExportDownload(<T>(path: string) => this.request<T>(path), input, format);
  }
  getAgreement(id: string): Promise<Agreement> {
    return this.request('/agreements/' + encodeURIComponent(id));
  }
  listClaims(cursor?: string): Promise<Page<ClaimRecord>> {
    return this.request('/claims' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  }
  getClaim(id: string): Promise<ClaimRecord> {
    return this.request('/claims/' + encodeURIComponent(id));
  }
  draftClaim(agreementId: string, incidentAt: string, idempotencyKey: string): Promise<ClaimRecord> {
    return this.request('/claims', { method: 'POST', body: { agreementId, incidentAt }, idempotencyKey });
  }
  synchronizeClaim(id: string): Promise<ClaimRecord> {
    return this.request('/claims/' + encodeURIComponent(id) + '/sync', { method: 'POST', body: {} });
  }
  listFinancialAssignments(
    cursor?: string,
  ): Promise<Page<{ agreementId: string; termsVersion: number; seats: FinancialSeat[] }>> {
    return this.request('/financial-assignments' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
  }
  getFinancialBinding(id: string): Promise<Record<string, unknown>> {
    return this.request('/agreements/' + encodeURIComponent(id) + '/financial-binding');
  }
  prepareFinancialTransaction(
    id: string,
    input: { seat: FinancialSeat; action: string; claimId?: string },
    idempotencyKey: string,
  ): Promise<FinancialTransactionPreview> {
    return this.request('/agreements/' + encodeURIComponent(id) + '/financial-transactions', {
      method: 'POST',
      body: input,
      idempotencyKey,
    });
  }
  recordFinancialBroadcast(
    id: string,
    input: {
      status: 'REJECTED' | 'SUBMITTED' | 'BROADCAST_UNKNOWN' | 'REPLACED' | 'CANCELLED';
      hash?: string;
    },
    idempotencyKey: string,
  ): Promise<{ id: string; submission: string; authoritative: false }> {
    return this.request('/financial-transactions/' + encodeURIComponent(id) + '/broadcast', {
      method: 'POST',
      body: input,
      idempotencyKey,
    });
  }
  reconcileFinancialTransaction(
    id: string,
  ): Promise<{ state: string; displayState: string; environment: string }> {
    return this.request('/financial-transactions/' + encodeURIComponent(id) + '/reconcile', {
      method: 'POST',
      body: {},
    });
  }
  createAgreement(body: Record<string, unknown>, idempotencyKey: string): Promise<Agreement> {
    return this.request('/agreements', { method: 'POST', body, idempotencyKey });
  }
  requestRecovery(id: string, idempotencyKey: string): Promise<RecoveryJob> {
    return this.request('/agreements/' + encodeURIComponent(id) + '/recovery-jobs', {
      method: 'POST',
      body: {},
      idempotencyKey,
    });
  }
  listWebhooks(organizationId: string, cursor?: string): Promise<Page<WebhookEndpoint>> {
    return this.request(
      '/webhooks?organizationId=' +
        encodeURIComponent(organizationId) +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    );
  }
  createWebhook(
    body: { organizationId: string; url: string; events: WebhookEvent[]; secret: string },
    idempotencyKey: string,
  ): Promise<WebhookEndpoint> {
    return this.request('/webhooks', { method: 'POST', body, idempotencyKey });
  }
  rotateWebhook(
    id: string,
    body: { expectedRevision: number; secret: string; overlapSeconds: number },
    idempotencyKey: string,
  ): Promise<WebhookEndpoint> {
    return this.request('/webhooks/' + encodeURIComponent(id) + '/rotate', {
      method: 'POST',
      body,
      idempotencyKey,
    });
  }
  revokeWebhook(id: string): Promise<void> {
    return this.request('/webhooks/' + encodeURIComponent(id), { method: 'DELETE' });
  }
  listWebhookDeliveries(id: string, cursor?: string): Promise<Page<WebhookDelivery>> {
    return this.request(
      '/webhooks/' +
        encodeURIComponent(id) +
        '/deliveries' +
        (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
    );
  }
  replayWebhookDelivery(
    id: string,
    deliveryId: string,
    idempotencyKey: string,
  ): Promise<{ id: string; state: 'PENDING' }> {
    return this.request(
      '/webhooks/' + encodeURIComponent(id) + '/deliveries/' + encodeURIComponent(deliveryId) + '/replay',
      { method: 'POST', body: {}, idempotencyKey },
    );
  }
  getPublicProof<T = PublicProtectionProof>(slug: string): Promise<T> {
    return this.request('/public-proofs/' + encodeURIComponent(slug));
  }
  getPublicProofConsent(agreementId: string): Promise<{ publication: Record<string, unknown> | null }> {
    return this.request('/agreements/' + encodeURIComponent(agreementId) + '/public-proof');
  }
  getJob(id: string): Promise<RecoveryJob> {
    return this.request('/jobs/' + encodeURIComponent(id));
  }
  listRecoveryWork(
    agreementId: string,
    after?: string,
  ): Promise<{ items: RecoveryWork[]; nextCursor: string | null }> {
    return this.request(
      `/agreements/${encodeURIComponent(agreementId)}/recovery-work${after ? `?after=${encodeURIComponent(after)}` : ''}`,
    );
  }
  cancelRecoveryWork(
    id: string,
    kind: RecoveryWork['kind'],
    idempotencyKey: string,
  ): Promise<{ id: string; state: 'CANCELLED' }> {
    return this.request(`/recovery-work/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: { kind },
      idempotencyKey,
    });
  }
  previewStandingDrill(
    agreementId: string,
    body: StandingPreviewInput,
  ): Promise<StandingConfiguration & { warning: string }> {
    return this.request(`/agreements/${encodeURIComponent(agreementId)}/standing-drills/preview`, {
      method: 'POST',
      body,
    });
  }
  createStandingDrill(
    agreementId: string,
    body: {
      consent: StandingConsent;
      consentDigest: string;
      confirmation: 'AUTHORIZE_FINITE_DISTINCT_DRILL_KEY_SCHEDULE';
    },
    idempotencyKey: string,
  ): Promise<
    Pick<StandingAuthority, 'id' | 'state' | 'revision' | 'consent' | 'consentDigest'> & {
      financialObligationsUnchanged: true;
    }
  > {
    return this.request(`/agreements/${encodeURIComponent(agreementId)}/standing-drills`, {
      method: 'POST',
      body,
      idempotencyKey,
    });
  }
  listStandingDrills(agreementId: string, after?: string): Promise<Page<StandingAuthority>> {
    return this.request(
      `/agreements/${encodeURIComponent(agreementId)}/standing-drills${after ? `?after=${encodeURIComponent(after)}` : ''}`,
    );
  }
  getStandingDrill(authorityId: string): Promise<StandingAuthority> {
    return this.request(`/standing-drills/${encodeURIComponent(authorityId)}`);
  }
  listStandingRequests(authorityId: string, after?: string): Promise<Page<StandingRequest>> {
    return this.request(
      `/standing-drills/${encodeURIComponent(authorityId)}/requests${after ? `?after=${encodeURIComponent(after)}` : ''}`,
    );
  }
  getStandingAutomationConfiguration(authorityId: string): Promise<StandingConfiguration> {
    return this.request(`/standing-drills/${encodeURIComponent(authorityId)}/automation-configuration`);
  }
  changeStandingDrill(
    authorityId: string,
    body: { state: StandingAuthority['state']; revision: number },
    idempotencyKey: string,
  ): Promise<
    Pick<StandingAuthority, 'id' | 'state' | 'revision'> & {
      financialObligationsUnchanged: true;
      alreadyProcessedPlaintextCannotBeRecalled: true;
    }
  > {
    return this.request(`/standing-drills/${encodeURIComponent(authorityId)}/state`, {
      method: 'POST',
      body,
      idempotencyKey,
    });
  }
  createStandingAutomationKey(
    authorityId: string,
    body: { tokenHash: string; prefix: string },
    idempotencyKey: string,
  ): Promise<{ id: string; authorityId: string; previousKeysRevoked: true; tokenStoredByPlatform: false }> {
    return this.request(`/standing-drills/${encodeURIComponent(authorityId)}/automation-keys`, {
      method: 'POST',
      body,
      idempotencyKey,
    });
  }
  listStandingAutomationKeys(authorityId: string): Promise<{ items: StandingAutomationKey[] }> {
    return this.request(`/standing-drills/${encodeURIComponent(authorityId)}/automation-keys`);
  }
  revokeStandingAutomationKey(keyId: string): Promise<void> {
    return this.request(`/standing-drill-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
  }
}
