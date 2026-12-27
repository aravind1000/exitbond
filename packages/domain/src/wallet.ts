export type WalletAction = 'APPROVE_EXACT' | 'FUND' | 'CREDIT_REFUND' | 'WITHDRAW_REFUND' | 'WITHDRAW_PAYOUT';
type WalletHex = `0x${string}`;
export type WalletPreview = Readonly<{
  chainId: 84532;
  network: 'Base Sepolia';
  token: WalletHex;
  escrow: WalletHex;
  from: WalletHex;
  to: WalletHex;
  data: WalletHex;
  value: '0';
  amountUnits: string;
  recipient: WalletHex;
  action: WalletAction;
  gasUnits: string;
  estimatedFeeWei: string;
  nativeBalanceWei: string;
  tokenBalanceUnits: string;
  allowanceUnits: string;
  observedAt: string;
  expiresAt: string;
  consequence: string;
  termsDigest: string;
}>;
export type WalletSubmission =
  | 'PREPARED'
  | 'AWAITING_SIGNATURE'
  | 'REJECTED'
  | 'SUBMITTED'
  | 'BROADCAST_UNKNOWN'
  | 'REPLACED'
  | 'CANCELLED';
export type WalletChainState = 'NOT_OBSERVED' | 'INCLUDED' | 'FINALIZED' | 'REVERTED' | 'ORPHANED';
export type WalletProgress = Readonly<{
  submission: WalletSubmission;
  chain: WalletChainState;
  hash?: string;
  replacementHash?: string;
}>;
export type WalletProgressEvent =
  | { type: 'SIGN' }
  | { type: 'REJECT' }
  | { type: 'UNKNOWN' }
  | { type: 'BROADCAST'; hash: string }
  | { type: 'REPLACE'; hash: string; cancelled: boolean }
  | { type: 'OBSERVE'; hash: string; state: Exclude<WalletChainState, 'NOT_OBSERVED'> };
export function walletProgress(current: WalletProgress, event: WalletProgressEvent): WalletProgress {
  const hash = (value: string) => {
    if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error('INVALID_TRANSACTION_HASH');
  };
  switch (event.type) {
    case 'SIGN':
      if (!['PREPARED', 'REJECTED'].includes(current.submission) || current.chain !== 'NOT_OBSERVED')
        throw new Error('RECONCILE_BEFORE_RETRY');
      return { ...current, submission: 'AWAITING_SIGNATURE' };
    case 'REJECT':
      if (current.submission !== 'AWAITING_SIGNATURE') throw new Error('INVALID_WALLET_STATE');
      return { ...current, submission: 'REJECTED' };
    case 'UNKNOWN':
      if (current.submission !== 'AWAITING_SIGNATURE') throw new Error('INVALID_WALLET_STATE');
      return { ...current, submission: 'BROADCAST_UNKNOWN' };
    case 'BROADCAST':
      hash(event.hash);
      if (!['AWAITING_SIGNATURE', 'BROADCAST_UNKNOWN'].includes(current.submission))
        throw new Error('INVALID_WALLET_STATE');
      return { ...current, submission: 'SUBMITTED', hash: event.hash };
    case 'REPLACE':
      hash(event.hash);
      if (!current.hash) throw new Error('ORIGINAL_TRANSACTION_REQUIRED');
      return {
        ...current,
        submission: event.cancelled ? 'CANCELLED' : 'REPLACED',
        replacementHash: event.hash,
        chain: 'NOT_OBSERVED',
      };
    case 'OBSERVE':
      hash(event.hash);
      if (event.hash !== (current.replacementHash ?? current.hash))
        throw new Error('TRANSACTION_OBSERVATION_MISMATCH');
      return { ...current, chain: event.state };
  }
}
/** Wallet inclusion is not financial finality. No unknown/replaced/cancelled outcome is silently resubmitted. */
export function mayRequestSignature(progress: WalletProgress) {
  return ['PREPARED', 'REJECTED'].includes(progress.submission) && progress.chain === 'NOT_OBSERVED';
}
export function walletFailure(error: unknown): { code: string; message: string; rejected: boolean } {
  let cursor: unknown = error;
  for (let depth = 0; depth < 8 && cursor && typeof cursor === 'object'; depth++) {
    const item = cursor as { code?: number | string; name?: string; cause?: unknown };
    if (item.code === 4001 || item.name === 'UserRejectedRequestError')
      return {
        code: 'WALLET_REJECTED',
        message: 'You declined the wallet request. No successful transaction has been reported.',
        rejected: true,
      };
    if (item.code === 4902 || item.name === 'ChainMismatchError')
      return {
        code: 'WRONG_NETWORK',
        message: 'Switch the wallet to Base Sepolia before signing.',
        rejected: false,
      };
    if (item.name === 'InsufficientFundsError')
      return {
        code: 'INSUFFICIENT_GAS',
        message: 'The wallet does not have enough native ETH for the estimated transaction fees.',
        rejected: false,
      };
    cursor = item.cause;
  }
  return {
    code: 'BROADCAST_OUTCOME_UNKNOWN',
    message:
      'The wallet request failed or timed out. Its broadcast outcome is unknown; inspect wallet history before attempting another transaction.',
    rejected: false,
  };
}
