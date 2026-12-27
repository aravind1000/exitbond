export function buildRecoveryTool(
  outdir?: string,
): Promise<{ executable: string; migrationExecutable: string; includedPackages: number }>;
