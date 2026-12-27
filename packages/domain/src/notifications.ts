/** Pure notification policy. Callers must resolve authorization and delivery state server-side. */
export const notificationRules = {
  'security.session_revoked': { category: 'security', required: true },
  'security.credentials_changed': { category: 'security', required: true },
  'security.membership_changed': { category: 'security', required: true },
  'recovery.export_failed': { category: 'recovery', required: true },
  'recovery.verification_failed': { category: 'recovery', required: true },
  'recovery.report_available': { category: 'recovery', required: false },
  'claim.deadline_approaching': { category: 'claims', required: true },
  'claim.decision_recorded': { category: 'claims', required: true },
  'agreement.expiring': { category: 'agreements', required: true },
  'billing.payment_failed': { category: 'billing', required: true },
  'billing.receipt_available': { category: 'billing', required: false },
  'support.reply_available': { category: 'support', required: false },
  'activity.digest': { category: 'digest', required: false },
} as const;

export type NotificationEvent = keyof typeof notificationRules;
export type NotificationCategory = (typeof notificationRules)[NotificationEvent]['category'];
export type NotificationChannel = 'IN_APP' | 'EMAIL';
export type NotificationPreferences = Readonly<{
  version: 1;
  categories: Partial<Record<NotificationCategory, Readonly<{ email?: boolean; inApp?: boolean }>>>;
}>;
export type NotificationRecipient = Readonly<{
  authorization: 'AUTHORIZED' | 'REVOKED' | 'UNRESOLVED';
  emailVerified: boolean;
  emailDelivery: 'AVAILABLE' | 'HARD_BOUNCED' | 'COMPLAINT_BLOCKED' | 'TEMPORARILY_UNAVAILABLE';
}>;
export type NotificationChannelPlan = Readonly<{
  channel: NotificationChannel;
  outcome: 'QUEUE' | 'SUPPRESS' | 'BLOCK';
  reason:
    | 'REQUIRED_NOTICE'
    | 'PREFERENCE_ENABLED'
    | 'PREFERENCE_DISABLED'
    | 'AUTHORIZATION_REVOKED'
    | 'AUTHORIZATION_UNRESOLVED'
    | 'EMAIL_UNVERIFIED'
    | 'EMAIL_HARD_BOUNCED'
    | 'EMAIL_COMPLAINT_BLOCKED'
    | 'EMAIL_TEMPORARILY_UNAVAILABLE';
}>;

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Fail closed on malformed stored preferences; never coerce strings into booleans. */
export function parseNotificationPreferences(value: unknown): NotificationPreferences {
  if (
    !plainRecord(value) ||
    !Object.hasOwn(value, 'version') ||
    !Object.hasOwn(value, 'categories') ||
    value.version !== 1 ||
    !plainRecord(value.categories) ||
    Object.keys(value).some((key) => key !== 'version' && key !== 'categories')
  ) {
    throw new Error('INVALID_NOTIFICATION_PREFERENCES');
  }
  const allowed = new Set<string>(Object.values(notificationRules).map((rule) => rule.category));
  const categories: Partial<Record<NotificationCategory, Readonly<{ email?: boolean; inApp?: boolean }>>> =
    {};
  for (const [category, settings] of Object.entries(value.categories)) {
    if (
      !allowed.has(category) ||
      !plainRecord(settings) ||
      Object.entries(settings).some(
        ([key, setting]) => !['email', 'inApp'].includes(key) || typeof setting !== 'boolean',
      )
    ) {
      throw new Error('INVALID_NOTIFICATION_PREFERENCES');
    }
    const clean: { email?: boolean; inApp?: boolean } = {};
    if (Object.hasOwn(settings, 'email')) clean.email = settings.email as boolean;
    if (Object.hasOwn(settings, 'inApp')) clean.inApp = settings.inApp as boolean;
    categories[category as NotificationCategory] = Object.freeze(clean);
  }
  return Object.freeze({ version: 1 as const, categories: Object.freeze(categories) });
}

export function planNotification(
  input: Readonly<{
    event: NotificationEvent;
    preferences: NotificationPreferences;
    recipient: NotificationRecipient;
  }>,
): Readonly<{
  version: 1;
  event: NotificationEvent;
  requiresEscalation: boolean;
  channels: readonly NotificationChannelPlan[];
}> {
  if (!Object.hasOwn(notificationRules, input.event)) throw new Error('UNSUPPORTED_NOTIFICATION_EVENT');
  const rule = notificationRules[input.event];
  const preferences = parseNotificationPreferences(input.preferences);
  const recipient = input.recipient;
  if (
    !['AUTHORIZED', 'REVOKED', 'UNRESOLVED'].includes(recipient.authorization) ||
    typeof recipient.emailVerified !== 'boolean' ||
    !['AVAILABLE', 'HARD_BOUNCED', 'COMPLAINT_BLOCKED', 'TEMPORARILY_UNAVAILABLE'].includes(
      recipient.emailDelivery,
    )
  ) {
    throw new Error('INVALID_NOTIFICATION_RECIPIENT');
  }
  const channels: NotificationChannelPlan[] = (['IN_APP', 'EMAIL'] as const).map((channel) => {
    if (recipient.authorization !== 'AUTHORIZED') {
      return {
        channel,
        outcome: 'BLOCK',
        reason: recipient.authorization === 'REVOKED' ? 'AUTHORIZATION_REVOKED' : 'AUTHORIZATION_UNRESOLVED',
      };
    }
    const category = preferences.categories[rule.category];
    const defaultEnabled = rule.category !== 'digest';
    const preference = (channel === 'EMAIL' ? category?.email : category?.inApp) ?? defaultEnabled;
    if (!rule.required && !preference) return { channel, outcome: 'SUPPRESS', reason: 'PREFERENCE_DISABLED' };
    if (channel === 'EMAIL') {
      if (!recipient.emailVerified) return { channel, outcome: 'BLOCK', reason: 'EMAIL_UNVERIFIED' };
      if (recipient.emailDelivery !== 'AVAILABLE') {
        return { channel, outcome: 'BLOCK', reason: `EMAIL_${recipient.emailDelivery}` };
      }
    }
    return { channel, outcome: 'QUEUE', reason: rule.required ? 'REQUIRED_NOTICE' : 'PREFERENCE_ENABLED' };
  });
  return Object.freeze({
    version: 1 as const,
    event: input.event,
    requiresEscalation: rule.required && channels.some((channel) => channel.outcome === 'BLOCK'),
    channels: Object.freeze(channels.map((channel) => Object.freeze(channel))),
  });
}

/** Database/business deduplication key, not a secret or an authorization token. */
export function notificationBusinessKey(
  input: Readonly<{
    organizationId: string;
    eventId: string;
    recipientUserId: string;
    channel: NotificationChannel;
  }>,
): string {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    ![input.organizationId, input.eventId, input.recipientUserId].every(
      (id) => typeof id === 'string' && id.length === 36 && uuid.test(id),
    ) ||
    !['IN_APP', 'EMAIL'].includes(input.channel)
  )
    throw new Error('INVALID_NOTIFICATION_IDENTITY');
  return [
    'notice-v1',
    input.organizationId.toLowerCase(),
    input.eventId.toLowerCase(),
    input.recipientUserId.toLowerCase(),
    input.channel,
  ].join(':');
}

export type NotificationFailure = 'TRANSIENT' | 'RATE_LIMITED' | 'PERMANENT' | 'UNKNOWN_ACCEPTANCE';
export type NotificationRetry = Readonly<{
  state: 'RETRY_WAIT' | 'DEAD_LETTER' | 'OUTCOME_UNKNOWN';
  delayMs: number | null;
  reason: 'BOUNDED_RETRY' | 'ATTEMPTS_EXHAUSTED' | 'PERMANENT_FAILURE' | 'PROVIDER_RECONCILIATION_REQUIRED';
}>;

/** Timing uses integer milliseconds, not monetary units. Attempt count includes this failure. */
export function notificationRetry(
  input: Readonly<{
    failure: NotificationFailure;
    attempts: number;
    maxAttempts: number;
    random: number;
    retryAfterMs?: number;
  }>,
): NotificationRetry {
  if (
    !Number.isSafeInteger(input.attempts) ||
    input.attempts < 1 ||
    !Number.isSafeInteger(input.maxAttempts) ||
    input.maxAttempts < 1 ||
    input.maxAttempts > 50 ||
    !Number.isFinite(input.random) ||
    input.random < 0 ||
    input.random > 1 ||
    !['TRANSIENT', 'RATE_LIMITED', 'PERMANENT', 'UNKNOWN_ACCEPTANCE'].includes(input.failure) ||
    (input.retryAfterMs !== undefined &&
      (!Number.isSafeInteger(input.retryAfterMs) ||
        input.retryAfterMs < 0 ||
        input.retryAfterMs > 86_400_000))
  ) {
    throw new Error('INVALID_NOTIFICATION_RETRY');
  }
  if (input.failure === 'UNKNOWN_ACCEPTANCE')
    return { state: 'OUTCOME_UNKNOWN', delayMs: null, reason: 'PROVIDER_RECONCILIATION_REQUIRED' };
  if (input.failure === 'PERMANENT')
    return { state: 'DEAD_LETTER', delayMs: null, reason: 'PERMANENT_FAILURE' };
  if (input.attempts >= input.maxAttempts)
    return { state: 'DEAD_LETTER', delayMs: null, reason: 'ATTEMPTS_EXHAUSTED' };
  const ceiling = Math.min(3_600_000, 1_000 * 2 ** Math.min(input.attempts - 1, 22));
  const jittered = Math.floor(ceiling / 2 + input.random * (ceiling / 2));
  return {
    state: 'RETRY_WAIT',
    delayMs: Math.max(jittered, input.retryAfterMs ?? 0),
    reason: 'BOUNDED_RETRY',
  };
}

/** Unknown acceptance must be reconciled, never blindly retried or called delivered. */
export function reconcileNotificationAcceptance(
  outcome: 'ACCEPTED' | 'NOT_ACCEPTED' | 'UNKNOWN',
): 'ACCEPTED' | 'RETRY_WAIT' | 'OUTCOME_UNKNOWN' {
  if (outcome === 'ACCEPTED') return 'ACCEPTED';
  if (outcome === 'NOT_ACCEPTED') return 'RETRY_WAIT';
  if (outcome === 'UNKNOWN') return 'OUTCOME_UNKNOWN';
  throw new Error('INVALID_NOTIFICATION_RECONCILIATION');
}
