/** Transport-independent audit download contract. A page is not a complete audit or integrity proof. */
export interface AuditExportEvent {
  sequence: string;
  actorId: string | null;
  action: string;
  targetId: string;
  details: unknown;
  occurredAt: string;
  previousDigest: string;
  digest: string;
}
export interface AuditExportPage {
  format: 'exitbond-audit-page-v1';
  organizationId: string;
  generatedAt: string;
  timezone: 'UTC';
  ordering: 'SEQUENCE_ASC';
  afterSequence: string;
  throughSequence: string;
  requestedLimit: number;
  pageCursor: string;
  items: AuditExportEvent[];
  nextCursor: string | null;
  completeness: 'PAGE_ONLY_NOT_AN_INDEPENDENT_AUDIT_PROOF';
}

export const AUDIT_EXPORT_MAX_ROWS = 100;
export const AUDIT_EXPORT_ROW_BYTES = 65536;
export const AUDIT_EXPORT_PAGE_DATA_BYTES = 196608;
export const AUDIT_EXPORT_RESPONSE_BYTES = 524288;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
function invalid(): never {
  throw new Error('INVALID_AUDIT_EXPORT_RESPONSE');
}
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const found = Object.keys(value);
  if (found.length !== keys.length || found.some((key) => !keys.includes(key))) return invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    return invalid();
  return value;
}
function instant(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return invalid();
  if (new Date(value).toISOString() !== value.slice(0, 23) + 'Z') return invalid();
  return value;
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : invalid();
}
function jsonBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return invalid();
  return new TextEncoder().encode(serialized).byteLength;
}
function isJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  if (!value || typeof value !== 'object' || Object.getOwnPropertySymbols(value).length) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.values(value).every((item) => isJson(item, depth + 1))
  );
}

/** A cursor is untrusted continuation data, never authority. All encoded fields are ASCII. */
export function readAuditCursor(
  value: unknown,
  organizationId: string,
): { version: 1; organizationId: string; after: string; through: string } {
  if (typeof value !== 'string' || value.length > 320 || !/^[A-Za-z0-9_-]+$/.test(value)) return invalid();
  const decoded = atob(
    value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4),
  );
  if (btoa(decoded).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== value) return invalid();
  const cursor = record(JSON.parse(decoded), ['version', 'organizationId', 'after', 'through']);
  if (cursor.version !== 1 || cursor.organizationId !== organizationId || !uuidPattern.test(organizationId))
    return invalid();
  const after = integer(cursor.after),
    through = integer(cursor.through);
  if (BigInt(after) > BigInt(through)) return invalid();
  return { version: 1, organizationId, after, through };
}

/** Shared API/SDK/UI validation: fails closed before displaying or downloading wrong-scope/malformed data. */
export function parseAuditExportPage(
  value: unknown,
  organizationId: string,
  expectedCursor?: string,
  expectedLimit = 25,
): AuditExportPage {
  const raw = record(value, [
    'format',
    'organizationId',
    'generatedAt',
    'timezone',
    'ordering',
    'afterSequence',
    'throughSequence',
    'requestedLimit',
    'pageCursor',
    'items',
    'nextCursor',
    'completeness',
  ]);
  if (
    jsonBytes(raw) > AUDIT_EXPORT_RESPONSE_BYTES ||
    raw.format !== 'exitbond-audit-page-v1' ||
    raw.organizationId !== organizationId ||
    !uuidPattern.test(organizationId) ||
    raw.timezone !== 'UTC' ||
    raw.ordering !== 'SEQUENCE_ASC' ||
    raw.completeness !== 'PAGE_ONLY_NOT_AN_INDEPENDENT_AUDIT_PROOF' ||
    typeof raw.requestedLimit !== 'number' ||
    !Number.isInteger(raw.requestedLimit) ||
    raw.requestedLimit < 1 ||
    raw.requestedLimit > AUDIT_EXPORT_MAX_ROWS ||
    raw.requestedLimit !== expectedLimit ||
    !Array.isArray(raw.items) ||
    raw.items.length > raw.requestedLimit
  )
    return invalid();
  const after = integer(raw.afterSequence),
    through = integer(raw.throughSequence);
  const current = readAuditCursor(raw.pageCursor, organizationId);
  if (current.after !== after || current.through !== through) return invalid();
  if (expectedCursor !== undefined) {
    const expected = readAuditCursor(expectedCursor, organizationId);
    if (expected.after !== after || expected.through !== through) return invalid();
  } else if (after !== '0') return invalid();
  let previous = BigInt(after),
    bytes = 0;
  const items = raw.items.map((value): AuditExportEvent => {
    const item = record(value, [
      'sequence',
      'actorId',
      'action',
      'targetId',
      'details',
      'occurredAt',
      'previousDigest',
      'digest',
    ]);
    if (!isJson(item.details)) return invalid();
    const sequence = integer(item.sequence);
    if (
      BigInt(sequence) <= previous ||
      BigInt(sequence) > BigInt(through) ||
      (item.actorId !== null && (typeof item.actorId !== 'string' || !uuidPattern.test(item.actorId))) ||
      typeof item.digest !== 'string' ||
      !digestPattern.test(item.digest) ||
      typeof item.previousDigest !== 'string' ||
      !digestPattern.test(item.previousDigest)
    )
      return invalid();
    const size = jsonBytes(item);
    if (size > AUDIT_EXPORT_ROW_BYTES || bytes + size > AUDIT_EXPORT_PAGE_DATA_BYTES) return invalid();
    bytes += size;
    previous = BigInt(sequence);
    return {
      sequence,
      actorId: item.actorId,
      action: string(item.action),
      targetId: string(item.targetId),
      details: item.details,
      occurredAt: instant(item.occurredAt),
      previousDigest: item.previousDigest,
      digest: item.digest,
    };
  });
  if (raw.nextCursor !== null) {
    const next = readAuditCursor(raw.nextCursor, organizationId);
    if (
      !items.length ||
      next.after !== items.at(-1)?.sequence ||
      next.through !== through ||
      BigInt(next.after) >= BigInt(through)
    )
      return invalid();
  }
  return {
    format: 'exitbond-audit-page-v1',
    organizationId,
    generatedAt: instant(raw.generatedAt),
    timezone: 'UTC',
    ordering: 'SEQUENCE_ASC',
    afterSequence: after,
    throughSequence: through,
    requestedLimit: raw.requestedLimit,
    pageCursor: string(raw.pageCursor),
    items,
    nextCursor: raw.nextCursor === null ? null : string(raw.nextCursor),
    completeness: 'PAGE_ONLY_NOT_AN_INDEPENDENT_AUDIT_PROOF',
  };
}

/** Quotes alone do not prevent spreadsheet formula evaluation, including whitespace-prefixed formulas. */
export function auditCsvCell(value: string): string {
  const guarded =
    /^[\p{White_Space}\p{Cc}\p{Cf}]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(value) ||
    /^[\p{Cc}\p{Cf}]/u.test(value) ||
    /^[0-9]{16,}$/u.test(value)
      ? "'" + value
      : value;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

/** One header, one metadata record, then event records; metadata survives empty pages. */
export function auditPageCsv(page: AuditExportPage): string {
  const columns = [
    'recordType',
    'format',
    'organizationId',
    'generatedAtUtc',
    'afterSequence',
    'throughSequence',
    'pageCursor',
    'nextCursor',
    'returnedCount',
    'requestedLimit',
    'completeness',
    'sequence',
    'occurredAtUtc',
    'actorId',
    'action',
    'targetId',
    'detailsJson',
    'previousDigest',
    'digest',
  ];
  const rows: string[][] = [
    columns,
    [
      'metadata',
      page.format,
      page.organizationId,
      page.generatedAt,
      page.afterSequence,
      page.throughSequence,
      page.pageCursor,
      page.nextCursor ?? '',
      String(page.items.length),
      String(page.requestedLimit),
      page.completeness,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ],
  ];
  for (const event of page.items) {
    const details = JSON.stringify(event.details);
    if (details === undefined) throw new Error('AUDIT_DETAILS_MUST_BE_JSON');
    rows.push([
      'event',
      page.format,
      page.organizationId,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      event.sequence,
      event.occurredAt,
      event.actorId ?? '',
      event.action,
      event.targetId,
      details,
      event.previousDigest,
      event.digest,
    ]);
  }
  return rows.map((row) => row.map(auditCsvCell).join(',')).join('\r\n') + '\r\n';
}
