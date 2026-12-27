'use client';
import { useState } from 'react';
export type Membership = { organizationId: string; name: string; kind: 'VENDOR' | 'CUSTOMER'; role: string };
function Field({
  name,
  label,
  type = 'text',
  required = true,
  hint,
  defaultValue,
}: {
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  hint?: string;
  defaultValue?: string;
}) {
  return (
    <label className="field">
      {label}
      <input name={name} type={type} required={required} defaultValue={defaultValue} />
      {hint && <small>{hint}</small>}
    </label>
  );
}
function Text({ name, label, hint }: { name: string; label: string; hint?: string }) {
  return (
    <label className="field">
      {label}
      <textarea name={name} required minLength={20} maxLength={5000} />
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function AgreementForm({
  memberships,
  onSave,
  onCancel,
  busy,
}: {
  memberships: Membership[];
  onSave: (body: {
    vendorOrgId: string;
    customerOrgId: string;
    service: string;
    protectedAccount: string;
    terms: Record<string, unknown>;
  }) => Promise<void>;
  onCancel: () => void;
  busy: boolean;
}) {
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) || '').trim();
    const list = (name: string) =>
      text(name)
        .split(/\r?\n|,/)
        .map((v) => v.trim())
        .filter(Boolean);
    try {
      const mappings = JSON.parse(text('mappings'));
      await onSave({
        vendorOrgId: text('vendorOrgId'),
        customerOrgId: text('customerOrgId'),
        service: text('service'),
        protectedAccount: text('protectedAccount'),
        terms: {
          scope: {
            bookIds: list('bookIds').map(Number),
            pageIds: list('pageIds').map(Number),
            requiredObjectIds: list('requiredObjectIds'),
            mappings,
            recipientFingerprints: list('recipients'),
            profile: 'explicit-principal-probes-v1',
            exclusions: list('exclusions'),
            sourceVersion: text('sourceVersion'),
            capabilityAcknowledgement: text('capabilityAcknowledgement'),
          },
          exportScheduleHours: Number(text('exportScheduleHours')),
          testScheduleHours: Number(text('testScheduleHours')),
          coverageStart: new Date(text('coverageStart')).toISOString(),
          coverageEnd: new Date(text('coverageEnd')).toISOString(),
          noticeDeadline: new Date(text('noticeDeadline')).toISOString(),
          cureHours: Number(text('cureHours')),
          challengeHours: Number(text('challengeHours')),
          appealHours: Number(text('appealHours')),
          reserveCap: text('reserveCap'),
          asset: 'USDC',
          chainId: 84532,
          beneficiary: text('beneficiary'),
          payoutRules: text('payoutRules'),
          migrationScope: text('migrationScope'),
          terminationConditions: text('terminationConditions'),
          reviewerArrangement: {
            primary: text('primary'),
            backup: text('backup'),
            escalation: text('escalation'),
            execution: {
              primaryUserId: text('primaryUserId'),
              backupUserId: text('backupUserId'),
              approverUserId: text('approverUserId'),
              reviewerTimeoutHours: Number(text('reviewerTimeoutHours')),
            },
          },
          termsVersion: text('termsVersion'),
          legalStatus: 'DRAFT_NOT_APPROVED',
        },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Check the agreement fields.');
    }
  }
  const vendors = memberships.filter(
    (m) => m.kind === 'VENDOR' && ['vendor_owner', 'vendor_admin'].includes(m.role),
  );
  return (
    <form onSubmit={submit}>
      <div className="notice">
        Development agreement · Base Sepolia only. This draft cannot create live protection. Both parties must
        accept the same version, and financial protection requires a separately finalized reserve.
      </div>
      <fieldset className="form-section fields">
        <legend>Parties and protected service</legend>
        <label className="field">
          Vendor organization
          <select name="vendorOrgId" required>
            <option value="">Select your vendor organization</option>
            {vendors.map((m) => (
              <option key={m.organizationId} value={m.organizationId}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <Field
          name="customerOrgId"
          label="Customer organization ID"
          hint="The customer keeps its own organization and permissions."
        />
        <div className="field-row">
          <Field name="service" label="Service name" />
          <Field name="protectedAccount" label="Protected account reference" />
        </div>
      </fieldset>
      <fieldset className="form-section fields">
        <legend>Approved recovery scope</legend>
        <div className="field-row">
          <Field name="sourceVersion" label="Discovered BookStack version" />
          <Field name="termsVersion" label="Terms version" />
        </div>
        <div className="field-row">
          <Field
            name="bookIds"
            label="Approved book IDs"
            hint="Comma-separated IDs from authorized discovery."
          />
          <Field name="pageIds" label="Approved page IDs" hint="Only these pages may enter the artifact." />
        </div>
        <Field
          name="requiredObjectIds"
          label="Mandatory object IDs"
          hint="Comma-separated manifest identifiers, such as page:42."
        />
        <Text
          name="mappings"
          label="Reviewed principal mapping (JSON)"
          hint="Exact object ID to allowed customer principals, supplied by permission discovery. No wildcards."
        />
        <Field
          name="recipients"
          label="Customer age recipient fingerprints"
          hint="Customer-confirmed public key fingerprints, never private identities."
        />
        <Text
          name="exclusions"
          label="Explicit exclusions"
          hint="One exclusion per line. Include unsupported source capabilities."
        />
        <Text name="capabilityAcknowledgement" label="Source visibility and permission limitations" />
      </fieldset>
      <fieldset className="form-section fields">
        <legend>Schedules and claim boundaries</legend>
        <div className="field-row">
          <Field name="exportScheduleHours" label="Export every (hours)" type="number" />
          <Field name="testScheduleHours" label="Recovery test every (hours)" type="number" />
        </div>
        <Field name="coverageStart" label="Coverage starts (your local timezone)" type="datetime-local" />
        <Field name="coverageEnd" label="Coverage ends (exclusive, local timezone)" type="datetime-local" />
        <Field
          name="noticeDeadline"
          label="Last claim notice (inclusive, local timezone)"
          type="datetime-local"
        />
        <div className="field-row">
          <Field name="cureHours" label="Cure period (hours)" type="number" />
          <Field name="challengeHours" label="Challenge period (hours)" type="number" />
          <Field name="appealHours" label="Appeal period (hours)" type="number" />
        </div>
      </fieldset>
      <fieldset className="form-section fields">
        <legend>Reserve and decision rules</legend>
        <Field
          name="reserveCap"
          label="Reserve cap (USDC integer base units)"
          hint="USDC has 6 decimals. 1000000 base units = 1 USDC. Do not enter a decimal point."
        />
        <Field
          name="beneficiary"
          label="Wallet-bound beneficiary address"
          hint="Accepted financial consent must bind this address; account recovery cannot replace it."
        />
        <Text name="payoutRules" label="Payout rules" />
        <div className="field-row">
          <Field name="primary" label="Assigned primary reviewer" />
          <Field name="backup" label="Agreed backup reviewer" />
        </div>
        <Text name="escalation" label="Reviewer unavailability and escalation policy" />
        <div className="field-row">
          <Field
            name="primaryUserId"
            label="Primary reviewer user ID"
            hint="Controlled onboarding and conflict checks are required; this field does not grant a role."
          />
          <Field name="backupUserId" label="Backup reviewer user ID" />
        </div>
        <Field name="approverUserId" label="Independent financial approver user ID" />
        <Field name="reviewerTimeoutHours" label="Reviewer escalation timeout (hours)" type="number" />
        <Text name="migrationScope" label="Permitted migration work" />
        <Text name="terminationConditions" label="Termination, renewal and claim-tail conditions" />
      </fieldset>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="button-row">
        <button className="button" disabled={busy} type="submit">
          {busy ? 'Saving draft…' : 'Create agreement draft'}
        </button>
        <button className="button button-secondary" disabled={busy} type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
