/** Fixed English catalog for persisted in-app keys. Unknown stored text is never reflected. */
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const supportReply = new RegExp(`^support\\.reply:${uuid}$`, 'i');
const recoveryFailure = new RegExp(`^recovery\\.(export_failed|verification_failed):${uuid}:([0-2])$`, 'i');
const providerFeedback = new RegExp(
  `^recovery\\.email_feedback:${uuid}:(HARD_BOUNCE|TRANSIENT_BOUNCE|UNDETERMINED_BOUNCE|COMPLAINT)$`,
);
const generalKey = new RegExp(`^general:([a-z_]+\\.[a-z_]+):${uuid}:([0-2])$`, 'i');
const generalFeedback = new RegExp(
  `^general:email_feedback:${uuid}:(HARD_BOUNCE|TRANSIENT_BOUNCE|UNDETERMINED_BOUNCE|COMPLAINT)$`,
);
const generalMessages: Record<string, { category: string; text: string }> = {
  'security.session_revoked': {
    category: 'SECURITY',
    text: 'An account session was revoked. Review your account sessions.',
  },
  'security.credentials_changed': {
    category: 'SECURITY',
    text: 'An ExitBond API access credential changed. Review your account access.',
  },
  'security.membership_changed': {
    category: 'SECURITY',
    text: 'Your organization membership changed. Review your account access.',
  },
  'recovery.export_failed': {
    category: 'RECOVERY',
    text: 'A recovery export failed. Review recovery health and the latest available snapshot.',
  },
  'recovery.verification_failed': {
    category: 'RECOVERY',
    text: 'A recovery verification failed. Review the report and required checks.',
  },
  'recovery.report_available': {
    category: 'RECOVERY',
    text: 'A recovery report is available. Review its results, freshness and limitations.',
  },
  'claim.deadline_approaching': {
    category: 'CLAIM',
    text: 'A recorded claim deadline is approaching. Review the exact current deadline.',
  },
  'claim.decision_recorded': {
    category: 'CLAIM',
    text: 'A claim decision was recorded. Review any appeal window; a decision is not proof of payment.',
  },
  'agreement.expiring': {
    category: 'AGREEMENT',
    text: 'Agreement coverage is approaching its end. Review the separate claim-notice deadline.',
  },
  'billing.payment_failed': {
    category: 'BILLING',
    text: 'Platform billing needs attention. Existing reserve obligations and claim rights are preserved.',
  },
  'billing.receipt_available': {
    category: 'BILLING',
    text: 'A platform-fee receipt is available in billing.',
  },
  'support.reply_available': { category: 'SUPPORT', text: 'A private support case has a reply.' },
  'activity.digest': {
    category: 'ACTIVITY',
    text: 'Recent organization activity is available in your authorized audit history.',
  },
};
const feedbackMessages = {
  HARD_BOUNCE:
    'The email provider reported a permanent bounce. Review notification delivery status; do not resend automatically.',
  TRANSIENT_BOUNCE:
    'The email provider reported a temporary delivery failure. This does not authorize an automatic resend.',
  UNDETERMINED_BOUNCE:
    'The email provider reported a delivery failure without a confirmed classification. Review notification delivery status.',
  COMPLAINT:
    'The email provider reported a complaint for this notice. Review notification delivery status; do not resend automatically.',
} as const;

/** Message keys are routing identifiers, not arbitrary notification content or authorization. */
export function notificationMessage(category: string, key: string): string {
  if (typeof key !== 'string' || key.length > 160) return 'A private account notification is available.';
  const general = generalKey.exec(key),
    entry = general ? generalMessages[general[1]!.toLowerCase()] : undefined;
  if (entry?.category === category) return (general?.[2] === '0' ? '' : 'Reminder: ') + entry.text;
  const generalFailure = generalFeedback.exec(key)?.[1] as keyof typeof feedbackMessages | undefined;
  if (
    generalFailure &&
    ['SECURITY', 'RECOVERY', 'CLAIM', 'AGREEMENT', 'BILLING', 'SUPPORT', 'ACTIVITY'].includes(category)
  )
    return feedbackMessages[generalFailure];
  if (category === 'SUPPORT' && supportReply.test(key)) return 'A private support case has a reply.';
  if (category === 'RECOVERY') {
    const failure = recoveryFailure.exec(key);
    if (failure) {
      const reminder = failure[2] === '0' ? '' : 'Reminder: ';
      return (
        reminder +
        (failure[1]?.toLowerCase() === 'export_failed'
          ? 'A recovery export failed. Review recovery health and the latest available snapshot.'
          : 'A recovery verification failed. Review the report and required recovery checks.')
      );
    }
    const feedback = providerFeedback.exec(key)?.[1] as keyof typeof feedbackMessages | undefined;
    if (feedback) return feedbackMessages[feedback];
  }
  return 'A private account notification is available.';
}
