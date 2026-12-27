/** Exact operational units; accounting classification is subject to the approved commercial model. */
export type LedgerDomain = 'CUSTOMER_RESERVE' | 'PLATFORM_REVENUE';
export type Asset = Readonly<{ symbol: string; decimals: number; chainId?: number; tokenAddress?: string }>;
export type Posting = Readonly<{ account: string; units: string }>;
export type JournalEntry = Readonly<{
  id: string;
  sourceKey: string;
  organizationId: string;
  domain: LedgerDomain;
  asset: Asset;
  postings: readonly Posting[];
  recordedAt: string;
  reverses?: string;
  reason: string;
}>;
const MAX_UINT256 = (1n << 256n) - 1n;
export function unsignedUnits(value: string): bigint {
  if (value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('INVALID_INTEGER_UNITS');
  const units = BigInt(value);
  if (units > MAX_UINT256) throw new Error('AMOUNT_OVERFLOW');
  return units;
}
export function parseTokenAmount(value: string, decimals = 6): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('INVALID_PRECISION');
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!match || value.length > 120 || (match[2]?.length ?? 0) > decimals) throw new Error('INVALID_AMOUNT');
  return unsignedUnits(BigInt((match[1] ?? '0') + (match[2] ?? '').padEnd(decimals, '0')).toString());
}
function signedUnits(value: string): bigint {
  if (!/^-?[1-9][0-9]*$/.test(value)) throw new Error('INVALID_POSTING_UNITS');
  const amount = BigInt(value);
  if (amount > MAX_UINT256 || amount < -MAX_UINT256) throw new Error('AMOUNT_OVERFLOW');
  return amount;
}
export function assetKey(asset: Asset): string {
  return `${asset.symbol}:${asset.decimals}:${asset.chainId ?? 'fiat'}:${asset.tokenAddress?.toLowerCase() ?? ''}`;
}
export function validateJournal(entry: JournalEntry): JournalEntry {
  if (
    !entry.id ||
    !entry.sourceKey ||
    !entry.organizationId ||
    !entry.reason ||
    !Number.isFinite(Date.parse(entry.recordedAt))
  )
    throw new Error('INVALID_JOURNAL_METADATA');
  if (
    !['CUSTOMER_RESERVE', 'PLATFORM_REVENUE'].includes(entry.domain) ||
    !/^[A-Z0-9]{2,12}$/.test(entry.asset.symbol) ||
    !Number.isInteger(entry.asset.decimals) ||
    entry.asset.decimals < 0 ||
    entry.asset.decimals > 36
  )
    throw new Error('INVALID_ASSET');
  if (
    entry.domain === 'CUSTOMER_RESERVE' &&
    (!entry.asset.chainId || !/^0x[0-9a-fA-F]{40}$/.test(entry.asset.tokenAddress ?? ''))
  )
    throw new Error('MISSING_NETWORK_ASSET');
  if (entry.postings.length < 2 || entry.postings.length > 100) throw new Error('INVALID_POSTING_COUNT');
  let balance = 0n;
  for (const posting of entry.postings) {
    if (!/^[a-z][a-z0-9_:-]{1,127}$/.test(posting.account)) throw new Error('INVALID_ACCOUNT');
    if (entry.domain === 'CUSTOMER_RESERVE' && !posting.account.startsWith('reserve:'))
      throw new Error('LEDGER_DOMAIN_MIX');
    if (entry.domain === 'PLATFORM_REVENUE' && !posting.account.startsWith('platform:'))
      throw new Error('LEDGER_DOMAIN_MIX');
    balance += signedUnits(posting.units);
  }
  if (balance !== 0n) throw new Error('UNBALANCED_JOURNAL');
  return entry;
}
export function compensateJournal(
  entry: JournalEntry,
  reversalId: string,
  recordedAt: string,
  reason: string,
): JournalEntry {
  validateJournal(entry);
  return validateJournal({
    ...entry,
    id: reversalId,
    sourceKey: reversalId,
    recordedAt,
    reason,
    reverses: entry.id,
    postings: entry.postings.map((p) => ({ account: p.account, units: (-BigInt(p.units)).toString() })),
  });
}
export type ReserveBuckets = Readonly<{
  funded: bigint;
  availableLocked: bigint;
  claimEncumbered: bigint;
  payoutCredits: bigint;
  refundCredits: bigint;
  paid: bigint;
  refunded: bigint;
}>;
export function assertReserve(reserve: ReserveBuckets): void {
  for (const value of Object.values(reserve)) if (value < 0n) throw new Error('NEGATIVE_RESERVE');
  if (
    reserve.funded !==
    reserve.availableLocked +
      reserve.claimEncumbered +
      reserve.payoutCredits +
      reserve.refundCredits +
      reserve.paid +
      reserve.refunded
  )
    throw new Error('RESERVE_CONSERVATION');
}
export type SubscriptionMetric = Readonly<{
  currency: string;
  netRecurringMinorUnits: string;
  interval: 'month' | 'year';
  intervalCount: number;
  active: boolean;
}>;
/** Rational MRR retains fractional minor units; never silently round annual subscriptions. */
export function recurringRevenue(
  subscriptions: readonly SubscriptionMetric[],
): Record<
  string,
  { mrrNumerator: string; mrrDenominator: string; arrNumerator: string; arrDenominator: string }
> {
  const totals = new Map<string, { n: bigint; d: bigint }>();
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  for (const s of subscriptions) {
    if (
      !/^[A-Z]{3}$/.test(s.currency) ||
      !Number.isSafeInteger(s.intervalCount) ||
      s.intervalCount < 1 ||
      s.intervalCount > 36
    )
      throw new Error('INVALID_SUBSCRIPTION_METRIC');
    if (!s.active) continue;
    const n = unsignedUnits(s.netRecurringMinorUnits),
      d = BigInt(s.intervalCount) * (s.interval === 'year' ? 12n : 1n);
    const old = totals.get(s.currency) ?? { n: 0n, d: 1n };
    const next = { n: old.n * d + n * old.d, d: old.d * d };
    const divisor = gcd(next.n, next.d);
    totals.set(s.currency, { n: next.n / divisor, d: next.d / divisor });
  }
  return Object.fromEntries(
    [...totals].map(([currency, { n, d }]) => [
      currency,
      {
        mrrNumerator: n.toString(),
        mrrDenominator: d.toString(),
        arrNumerator: (n * 12n).toString(),
        arrDenominator: d.toString(),
      },
    ]),
  );
}
