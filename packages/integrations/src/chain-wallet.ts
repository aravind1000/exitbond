import { type Address, encodeFunctionData, getAddress, type Hex, parseAbi } from 'viem';
import { estimateTotalFee } from 'viem/op-stack';
import type { WalletAction, WalletPreview } from '../../domain/src/wallet.ts';
import {
  erc20Abi,
  escrowAbi,
  exactApprovalRequest,
  finalizedReceipt,
  inspectSettlement,
  NETWORKS,
  type SettlementConfiguration,
  settlementClient,
} from './chain.ts';

export type { WalletPreview } from '../../domain/src/wallet.ts';

const termsAbi = parseAbi([
  'function terms(bytes32 id) view returns ((bytes32 agreementId,bytes32 termsDigest,uint32 version,address vendor,address customer,address beneficiary,address reviewer,address backupReviewer,address decisionApprover,uint256 cap,uint64 startsAt,uint64 endsAt,uint64 noticeDeadline,uint64 curePeriod,uint64 challengePeriod,uint64 appealPeriod,uint64 reviewerTimeout,uint256 nonce,uint64 consentExpiry))',
]);
export type WalletPreparation = Readonly<{
  chainId: 84532;
  escrow: Address;
  escrowCodeHash: Hex;
  onchainAgreement: Hex;
  termsDigest: string;
  version: number;
  capUnits: string;
  beneficiary: Address;
  organizationRole: 'VENDOR' | 'CUSTOMER';
  wallet: Address;
  action: WalletAction;
  coverageStart: number;
  coverageEnd: number;
  noticeDeadline: number;
  cureHours: number;
  challengeHours: number;
  appealHours: number;
  reviewerTimeoutHours: number;
}>;
export type WalletObservation = Readonly<{
  state: 'NOT_OBSERVED' | 'INCLUDED' | 'FINALIZED' | 'REVERTED' | 'ORPHANED' | 'MISMATCH';
  hash: Hex;
  blockNumber?: string;
  blockHash?: Hex;
}>;
export interface WalletGateway {
  verifyOwnership(address: Address, message: string, signature: Hex): Promise<boolean>;
  prepare(input: WalletPreparation): Promise<WalletPreview>;
  observe(preview: WalletPreview, hash: Hex, originalHash?: Hex): Promise<WalletObservation>;
}
export class ViemWalletGateway implements WalletGateway {
  constructor(
    private readonly primaryRpcUrl: string,
    private readonly secondaryRpcUrl: string,
  ) {
    if (primaryRpcUrl === secondaryRpcUrl) throw new Error('INDEPENDENT_RPC_REQUIRED');
  }
  private config(escrow: Address, codeHash?: Hex): SettlementConfiguration {
    return {
      chainId: 84532,
      rpcUrl: this.primaryRpcUrl,
      escrow,
      ...(codeHash ? { expectedEscrowCodeHash: codeHash } : {}),
    };
  }
  async verifyOwnership(address: Address, message: string, signature: Hex) {
    const client = settlementClient(this.config(address)),
      secondary = settlementClient({ ...this.config(address), rpcUrl: this.secondaryRpcUrl });
    const networks = await Promise.all([client.getChainId(), secondary.getChainId()]);
    if (networks.some((id) => id !== 84532)) throw new Error('RPC_WRONG_NETWORK');
    // viem's public action supports deployed ERC-1271 wallets as well as EOAs; not a custom signature algorithm.
    const valid = await Promise.all([
      client.verifyMessage({ address, message, signature }),
      secondary.verifyMessage({ address, message, signature }),
    ]);
    return valid.every(Boolean);
  }
  async prepare(input: WalletPreparation): Promise<WalletPreview> {
    if (input.chainId !== 84532) throw new Error('MAINNET_DISABLED');
    const config = this.config(input.escrow, input.escrowCodeHash),
      client = settlementClient(config),
      secondary = settlementClient({ ...config, rpcUrl: this.secondaryRpcUrl });
    await Promise.all([
      inspectSettlement(config),
      inspectSettlement({ ...config, rpcUrl: this.secondaryRpcUrl }),
    ]);
    const [a, b] = await Promise.all([
      client.getBlock({ blockTag: 'finalized' }),
      secondary.getBlock({ blockTag: 'finalized' }),
    ]);
    const number = a.number < b.number ? a.number : b.number;
    const [blockA, blockB] = await Promise.all([
      client.getBlock({ blockNumber: number }),
      secondary.getBlock({ blockNumber: number }),
    ]);
    if (blockA.hash !== blockB.hash) throw new Error('RPC_FINALITY_DISAGREEMENT');
    const terms = await client.readContract({
      address: input.escrow,
      abi: termsAbi,
      functionName: 'terms',
      args: [input.onchainAgreement],
      blockNumber: number,
    });
    const sameTerms = await secondary.readContract({
      address: input.escrow,
      abi: termsAbi,
      functionName: 'terms',
      args: [input.onchainAgreement],
      blockNumber: number,
    });
    const serialize = (value: unknown) =>
      JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));
    if (serialize(terms) !== serialize(sameTerms)) throw new Error('RPC_STATE_DISAGREEMENT');
    if (
      terms.termsDigest.toLowerCase() !== `0x${input.termsDigest}` ||
      terms.agreementId.toLowerCase() !== input.onchainAgreement.toLowerCase() ||
      terms.version !== input.version ||
      terms.cap !== BigInt(input.capUnits) ||
      getAddress(terms.beneficiary) !== getAddress(input.beneficiary) ||
      terms.startsAt * 1000n !== BigInt(input.coverageStart) ||
      terms.endsAt * 1000n !== BigInt(input.coverageEnd) ||
      terms.noticeDeadline * 1000n !== BigInt(input.noticeDeadline) ||
      terms.curePeriod !== BigInt(input.cureHours * 3600) ||
      terms.challengePeriod !== BigInt(input.challengeHours * 3600) ||
      terms.appealPeriod !== BigInt(input.appealHours * 3600) ||
      terms.reviewerTimeout !== BigInt(input.reviewerTimeoutHours * 3600)
    )
      throw new Error('ONCHAIN_TERMS_MISMATCH');
    const wallet = getAddress(input.wallet),
      token = getAddress(NETWORKS[84532].usdc),
      escrow = getAddress(input.escrow);
    if (
      ['APPROVE_EXACT', 'FUND'].includes(input.action) &&
      (input.organizationRole !== 'VENDOR' || wallet !== getAddress(terms.vendor))
    )
      throw new Error('ACCEPTED_VENDOR_WALLET_REQUIRED');
    if (['CREDIT_REFUND', 'WITHDRAW_REFUND'].includes(input.action) && input.organizationRole !== 'VENDOR')
      throw new Error('VENDOR_AUTHORITY_REQUIRED');
    if (input.action === 'WITHDRAW_PAYOUT' && input.organizationRole !== 'CUSTOMER')
      throw new Error('CUSTOMER_AUTHORITY_REQUIRED');
    const [nativeBalance, tokenBalance, allowance, reserve] = await Promise.all([
      client.getBalance({ address: wallet }),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] }),
      client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [wallet, escrow],
      }),
      client.readContract({
        address: escrow,
        abi: escrowAbi,
        functionName: 'reserve',
        args: [input.onchainAgreement],
      }),
    ]);
    let amount = terms.cap,
      recipient = escrow,
      to = escrow,
      data: Hex,
      consequence: string;
    switch (input.action) {
      case 'APPROVE_EXACT': {
        const request = exactApprovalRequest(84532, escrow, terms.cap);
        to = request.to;
        data = request.data;
        consequence =
          'Set the USDC spending allowance to exactly this agreement cap. This does not fund or activate protection.';
        break;
      }
      case 'FUND':
        if (tokenBalance < terms.cap) throw new Error('INSUFFICIENT_USDC');
        if (allowance < terms.cap) throw new Error('EXACT_APPROVAL_REQUIRED');
        if (reserve.funded > 0n) throw new Error('ALREADY_FUNDED');
        data = encodeFunctionData({ abi: escrowAbi, functionName: 'fund', args: [input.onchainAgreement] });
        consequence =
          'Transfer the exact cap to immutable escrow. Funding is not finalized until independent finality checks complete.';
        break;
      case 'CREDIT_REFUND':
        amount = reserve.availableLocked;
        recipient = getAddress(terms.vendor);
        data = encodeFunctionData({
          abi: escrowAbi,
          functionName: 'creditRefund',
          args: [input.onchainAgreement],
        });
        consequence =
          'Request a refund credit only after the agreed notice tail and with no encumbered claim. The contract enforces these conditions.';
        break;
      case 'WITHDRAW_REFUND':
        amount = reserve.refundCredits;
        recipient = getAddress(terms.vendor);
        data = encodeFunctionData({
          abi: escrowAbi,
          functionName: 'withdrawRefund',
          args: [input.onchainAgreement],
        });
        consequence =
          'Withdraw an existing refund credit only to the immutable vendor wallet. Connecting another wallet does not redirect funds.';
        break;
      case 'WITHDRAW_PAYOUT':
        amount = reserve.payoutCredits;
        recipient = getAddress(terms.beneficiary);
        data = encodeFunctionData({
          abi: escrowAbi,
          functionName: 'withdrawPayout',
          args: [input.onchainAgreement],
        });
        consequence =
          'Withdraw an existing payout credit only to the immutable beneficiary. A failed transfer preserves its entitlement.';
        break;
    }
    if (amount <= 0n) throw new Error('NO_TRANSFERABLE_CREDIT');
    const transaction = { account: wallet, to, data, value: 0n };
    const [gas, totalFee] = await Promise.all([
      client.estimateGas(transaction),
      estimateTotalFee(client, transaction),
    ]);
    if (nativeBalance < totalFee) throw new Error('INSUFFICIENT_GAS');
    return {
      chainId: 84532,
      network: 'Base Sepolia',
      token,
      escrow,
      from: wallet,
      to,
      data,
      value: '0',
      amountUnits: amount.toString(),
      recipient,
      action: input.action,
      gasUnits: gas.toString(),
      estimatedFeeWei: totalFee.toString(),
      nativeBalanceWei: nativeBalance.toString(),
      tokenBalanceUnits: tokenBalance.toString(),
      allowanceUnits: allowance.toString(),
      observedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 120000).toISOString(),
      consequence,
      termsDigest: input.termsDigest,
    };
  }
  async observe(preview: WalletPreview, hash: Hex, originalHash?: Hex): Promise<WalletObservation> {
    const config = this.config(preview.escrow),
      client = settlementClient(config),
      other = settlementClient({ ...config, rpcUrl: this.secondaryRpcUrl });
    if ((await client.getChainId()) !== 84532 || (await other.getChainId()) !== 84532)
      throw new Error('RPC_WRONG_NETWORK');
    try {
      const tx = await client.getTransaction({ hash });
      if (
        getAddress(tx.from) !== getAddress(preview.from) ||
        tx.to?.toLowerCase() !== preview.to.toLowerCase() ||
        tx.input !== preview.data ||
        tx.value !== 0n
      )
        return { state: 'MISMATCH', hash };
      if (originalHash && originalHash !== hash) {
        const original = await client.getTransaction({ hash: originalHash });
        if (original.nonce !== tx.nonce || original.from.toLowerCase() !== tx.from.toLowerCase())
          return { state: 'MISMATCH', hash };
      }
      const [receipt, secondReceipt] = await Promise.all([
        client.getTransactionReceipt({ hash }),
        other.getTransactionReceipt({ hash }),
      ]);
      if (receipt.blockHash !== secondReceipt.blockHash || receipt.status !== secondReceipt.status)
        throw new Error('RPC_RECEIPT_DISAGREEMENT');
      if (receipt.status === 'reverted')
        return {
          state: 'REVERTED',
          hash,
          blockNumber: receipt.blockNumber.toString(),
          blockHash: receipt.blockHash,
        };
      const result = await finalizedReceipt(config, this.secondaryRpcUrl, hash);
      return {
        state: result.state === 'FINALIZED' ? 'FINALIZED' : 'INCLUDED',
        hash,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
      };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TransactionNotFoundError' || name === 'TransactionReceiptNotFoundError')
        return { state: 'NOT_OBSERVED', hash };
      if (error instanceof Error && error.message === 'RPC_CANONICAL_DISAGREEMENT')
        return { state: 'ORPHANED', hash };
      throw error;
    }
  }
}
