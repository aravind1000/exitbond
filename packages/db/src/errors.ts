/** Prisma's PostgreSQL adapter nests SQLSTATE under driverAdapterError in v7. */
export function sqlState(error: unknown): string | undefined {
  const value = error as {
    code?: string;
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; code?: string } } };
  };
  return (
    value.meta?.code ??
    value.meta?.driverAdapterError?.cause?.originalCode ??
    value.meta?.driverAdapterError?.cause?.code ??
    (/^[0-9A-Z]{5}$/.test(value.code ?? '') ? value.code : undefined)
  );
}
