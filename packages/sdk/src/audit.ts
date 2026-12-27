import { type AuditExportPage, auditPageCsv, parseAuditExportPage } from '../../domain/src/audit-export.ts';

export type { AuditExportEvent, AuditExportPage } from '../../domain/src/audit-export.ts';

export interface AuditExportInput {
  organizationId: string;
  cursor?: string;
  limit?: number;
}
export type AuditRequest = <T>(path: string) => Promise<T>;

/** Exactly one authenticated request. Callers choose whether to fetch a subsequent page. */
export async function getAuditExportPage(
  request: AuditRequest,
  input: AuditExportInput,
): Promise<AuditExportPage> {
  const query = new URLSearchParams({ organizationId: input.organizationId });
  if (input.cursor !== undefined) query.set('cursor', input.cursor);
  if (input.limit !== undefined) query.set('limit', String(input.limit));
  return parseAuditExportPage(
    await request<unknown>('/audit/export?' + query.toString()),
    input.organizationId,
    input.cursor,
    input.limit ?? 25,
  );
}

/** Re-fetches under current authority, never turns cached private data into an implicitly authorized export. */
export async function getAuditExportDownload(
  request: AuditRequest,
  input: AuditExportInput,
  format: 'json' | 'csv',
): Promise<{ page: AuditExportPage; content: string; mediaType: string }> {
  if (format !== 'json' && format !== 'csv') throw new Error('UNSUPPORTED_AUDIT_EXPORT_FORMAT');
  const page = await getAuditExportPage(request, input);
  return {
    page,
    content: format === 'csv' ? auditPageCsv(page) : JSON.stringify(page),
    mediaType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
  };
}
