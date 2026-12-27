import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  parseAbi,
  parseAbiParameters,
} from 'viem';
import { estimateTotalFee } from 'viem/op-stack';
import {
  escrowAbi,
  finalizedReceipt,
  inspectSettlement,
  type SettlementConfiguration,
  settlementClient,
} from './chain.ts';
import {
  matchesEnvelopePreview,
  readVerifiedEnvelope,
  sameEnvelope,
  type VerifiedTransactionEnvelope,
} from './chain-envelope.ts';

export const termsParameter = parseAbiParameters(
  '(bytes32 agreementId,bytes32 termsDigest,uint32 version,address vendor,address customer,address beneficiary,address reviewer,address backupReviewer,address decisionApprover,uint256 cap,uint64 startsAt,uint64 endsAt,uint64 noticeDeadline,uint64 curePeriod,uint64 challengePeriod,uint64 appealPeriod,uint64 reviewerTimeout,uint256 nonce,uint64 consentExpiry)',
);
export const bindingAbi = parseAbi([
  'function register((bytes32 agreementId,bytes32 termsDigest,uint32 version,address vendor,address customer,address beneficiary,address reviewer,address backupReviewer,address decisionApprover,uint256 cap,uint64 startsAt,uint64 endsAt,uint64 noticeDeadline,uint64 curePeriod,uint64 challengePeriod,uint64 appealPeriod,uint64 reviewerTimeout,uint256 nonce,uint64 consentExpiry) t,bytes vendorSignature,bytes customerSignature)',
  'function terms(bytes32) view returns ((bytes32 agreementId,bytes32 termsDigest,uint32 version,address vendor,address customer,address beneficiary,address reviewer,address backupReviewer,address decisionApprover,uint256 cap,uint64 startsAt,uint64 endsAt,uint64 noticeDeadline,uint64 curePeriod,uint64 challengePeriod,uint64 appealPeriod,uint64 reviewerTimeout,uint256 nonce,uint64 consentExpiry))',
  'function acceptanceDigest((bytes32 agreementId,bytes32 termsDigest,uint32 version,address vendor,address customer,address beneficiary,address reviewer,address backupReviewer,address decisionApprover,uint256 cap,uint64 startsAt,uint64 endsAt,uint64 noticeDeadline,uint64 curePeriod,uint64 challengePeriod,uint64 appealPeriod,uint64 reviewerTimeout,uint256 nonce,uint64 consentExpiry)) view returns (bytes32)',
  'function proposeDecision(bytes32 id,uint256 amount,bytes32 commitment)',
  'function confirmDecision(bytes32 id,bytes32 commitment)',
  'function challenge(bytes32 id,bytes32 commitment)',
  'function appeal(bytes32 id,bytes32 commitment)',
  'function finalizeDecision(bytes32 id)',
  'event Registered(bytes32 indexed agreementId,bytes32 indexed termsDigest,uint32 version,address vendor,address customer,address beneficiary,uint256 cap)',
]);
export type FinancialTerms = {
  agreementId: Hex;
  termsDigest: Hex;
  version: number;
  vendor: Address;
  customer: Address;
  beneficiary: Address;
  reviewer: Address;
  backupReviewer: Address;
  decisionApprover: Address;
  cap: string;
  startsAt: string;
  endsAt: string;
  noticeDeadline: string;
  curePeriod: string;
  challengePeriod: string;
  appealPeriod: string;
  reviewerTimeout: string;
  nonce: string;
  consentExpiry: string;
};
export function exactSeconds(instant: string | Date | number): bigint {
  const milliseconds = typeof instant === 'number' ? instant : new Date(instant).getTime();
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds % 1000 !== 0)
    throw new Error('EXACT_SECOND_PRECISION_REQUIRED');
  return BigInt(milliseconds) / 1000n;
}
export function contractTerms(t: FinancialTerms) {
  return {
    ...t,
    cap: BigInt(t.cap),
    startsAt: BigInt(t.startsAt),
    endsAt: BigInt(t.endsAt),
    noticeDeadline: BigInt(t.noticeDeadline),
    curePeriod: BigInt(t.curePeriod),
    challengePeriod: BigInt(t.challengePeriod),
    appealPeriod: BigInt(t.appealPeriod),
    reviewerTimeout: BigInt(t.reviewerTimeout),
    nonce: BigInt(t.nonce),
    consentExpiry: BigInt(t.consentExpiry),
  };
}
export function acceptanceTypedData(chainId: number, escrow: Address, t: FinancialTerms) {
  return {
    domain: { name: 'ExitBondEscrow', version: '1', chainId, verifyingContract: getAddress(escrow) },
    types: {
      AgreementAcceptance: [
        { name: 'termsHash', type: 'bytes32' },
        { name: 'nonce', type: 'uint256' },
        { name: 'expiry', type: 'uint64' },
      ],
    },
    primaryType: 'AgreementAcceptance' as const,
    message: {
      termsHash: keccak256(encodeAbiParameters(termsParameter, [contractTerms(t)])),
      nonce: BigInt(t.nonce),
      expiry: BigInt(t.consentExpiry),
    },
  } as const;
}
export const jsonFinancial = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item)),
  ) as Record<string, unknown>;
export class FinancialBindingGateway {
  constructor(
    readonly config: SettlementConfiguration,
    readonly secondaryRpcUrl: string,
  ) {
    if (config.rpcUrl === secondaryRpcUrl) throw new Error('SECOND_OBSERVATION_REQUIRED');
  }
  async ready() {
    await Promise.all([
      inspectSettlement(this.config),
      inspectSettlement({ ...this.config, rpcUrl: this.secondaryRpcUrl }),
    ]);
  }
  async verifyMessage(address: Address, message: string, signature: Hex) {
    await this.ready();
    return (
      await Promise.all(
        [this.config.rpcUrl, this.secondaryRpcUrl].map((rpcUrl) =>
          settlementClient({ ...this.config, rpcUrl }).verifyMessage({ address, message, signature }),
        ),
      )
    ).every(Boolean);
  }
  async verifyConsent(address: Address, t: FinancialTerms, signature: Hex) {
    await this.ready();
    const data = acceptanceTypedData(this.config.chainId, this.config.escrow, t);
    return (
      await Promise.all(
        [this.config.rpcUrl, this.secondaryRpcUrl].map((rpcUrl) =>
          settlementClient({ ...this.config, rpcUrl }).verifyTypedData({ address, ...data, signature }),
        ),
      )
    ).every(Boolean);
  }
  async observeTransaction(
    preview: { from: Address; to: Address; data: Hex; value: '0'; chainId: number },
    transactionHash: Hex,
    originalHash?: Hex,
    retainedOriginal?: VerifiedTransactionEnvelope,
  ): Promise<{
    state: 'NOT_OBSERVED' | 'MISMATCH' | 'REVERTED' | 'INCLUDED' | 'FINALIZED' | 'ORPHANED';
    blockNumber?: string;
    blockHash?: Hex;
    hash: Hex;
    envelope?: VerifiedTransactionEnvelope;
    originalEnvelope?: VerifiedTransactionEnvelope;
  }> {
    await this.ready();
    if (preview.chainId !== this.config.chainId) throw new Error('WRONG_INTENT_NETWORK');
    const client = settlementClient(this.config),
      other = settlementClient({ ...this.config, rpcUrl: this.secondaryRpcUrl });
    let envelope: VerifiedTransactionEnvelope | undefined,
      originalEnvelope: VerifiedTransactionEnvelope | undefined;
    try {
      envelope =
        (await readVerifiedEnvelope(client, other, transactionHash, this.config.chainId)) ?? undefined;
      if (!envelope) return { state: 'NOT_OBSERVED', hash: transactionHash };
      if (!matchesEnvelopePreview(envelope, preview)) return { state: 'MISMATCH', hash: transactionHash };
      if (originalHash && originalHash !== transactionHash) {
        const observedOriginal = await readVerifiedEnvelope(client, other, originalHash, this.config.chainId);
        if (
          retainedOriginal &&
          (retainedOriginal.hash !== originalHash.toLowerCase() ||
            !matchesEnvelopePreview(retainedOriginal, preview) ||
            (observedOriginal && !sameEnvelope(retainedOriginal, observedOriginal)))
        )
          throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
        originalEnvelope = observedOriginal ?? retainedOriginal;
        if (!originalEnvelope) return { state: 'NOT_OBSERVED', hash: transactionHash, envelope };
        if (
          !matchesEnvelopePreview(originalEnvelope, preview) ||
          originalEnvelope.nonce !== envelope.nonce ||
          originalEnvelope.from !== envelope.from
        )
          return { state: 'MISMATCH', hash: transactionHash };
      }
      const [one, two] = await Promise.all([
        client.getTransactionReceipt({ hash: transactionHash }),
        other.getTransactionReceipt({ hash: transactionHash }),
      ]);
      if (one.blockHash !== two.blockHash || one.status !== two.status)
        throw new Error('RPC_RECEIPT_DISAGREEMENT');
      if (one.status === 'reverted')
        return {
          state: 'REVERTED',
          hash: transactionHash,
          blockNumber: one.blockNumber.toString(),
          blockHash: one.blockHash,
          envelope,
          originalEnvelope,
        };
      const result = await finalizedReceipt(this.config, this.secondaryRpcUrl, transactionHash);
      return {
        state: result.state === 'FINALIZED' ? 'FINALIZED' : 'INCLUDED',
        hash: transactionHash,
        blockNumber: one.blockNumber.toString(),
        blockHash: one.blockHash,
        envelope,
        originalEnvelope,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        ['TransactionNotFoundError', 'TransactionReceiptNotFoundError'].includes(error.name)
      )
        return { state: 'NOT_OBSERVED', hash: transactionHash, envelope, originalEnvelope };
      if (error instanceof Error && error.message === 'RPC_CANONICAL_DISAGREEMENT')
        return { state: 'ORPHANED', hash: transactionHash, envelope, originalEnvelope };
      throw error;
    }
  }
  async registrationRequest(t: FinancialTerms, signatures: { vendor: Hex; customer: Hex }, from: Address) {
    await this.ready();
    if (
      !(await this.verifyConsent(t.vendor, t, signatures.vendor)) ||
      !(await this.verifyConsent(t.customer, t, signatures.customer))
    )
      throw new Error('CONSENT_SIGNATURE_INVALID_OR_REVOKED');
    return this.preview(
      from,
      encodeFunctionData({
        abi: bindingAbi,
        functionName: 'register',
        args: [contractTerms(t), signatures.vendor, signatures.customer],
      }),
    );
  }
  async preview(from: Address, data: Hex, to: Address = this.config.escrow, existingRights = false) {
    if (this.config.chainId === 8453 && !existingRights)
      throw new Error('MAINNET_NEW_FINANCIAL_AUTHORITY_DISABLED');
    await this.ready();
    const client = settlementClient(this.config);
    const request = { account: from, to, value: 0n, data };
    const [gas, gasPrice, balance] = await Promise.all([
      client.estimateGas(request),
      client.getGasPrice(),
      client.getBalance({ address: from }),
    ]);
    const totalFee = this.config.chainId === 31337 ? gas * gasPrice : await estimateTotalFee(client, request);
    if (balance < totalFee) throw new Error('INSUFFICIENT_GAS');
    return {
      chainId: this.config.chainId,
      environment:
        this.config.chainId === 31337
          ? 'LOCAL_SIMULATION'
          : this.config.chainId === 8453
            ? 'BASE_MAINNET_EXISTING_RIGHTS_ONLY'
            : 'BASE_SEPOLIA_EXTERNAL',
      from,
      to,
      value: '0',
      data,
      gasUnits: gas.toString(),
      estimatedExecutionFeeWei: (gas * gasPrice).toString(),
      estimatedTotalFeeWei: totalFee.toString(),
      feeCaveat: 'Estimate only; wallet must show final fees before signing.',
      status: 'UNSIGNED_NOT_SUBMITTED',
    };
  }
  async reserve(id: Hex) {
    const values = await Promise.all(
      [this.config.rpcUrl, this.secondaryRpcUrl].map((rpcUrl) =>
        settlementClient({ ...this.config, rpcUrl }).readContract({
          address: this.config.escrow,
          abi: escrowAbi,
          functionName: 'reserve',
          args: [id],
        }),
      ),
    );
    if (JSON.stringify(jsonFinancial(values[0])) !== JSON.stringify(jsonFinancial(values[1])))
      throw new Error('RPC_RESERVE_DISAGREEMENT');
    if (!values[0]) throw new Error('RESERVE_OBSERVATION_MISSING');
    return values[0];
  }
  async observeRegistration(t: FinancialTerms, transactionHash: Hex) {
    await this.ready();
    const observed = await finalizedReceipt(this.config, this.secondaryRpcUrl, transactionHash);
    const client = settlementClient(this.config);
    const transaction = await client.getTransaction({ hash: transactionHash });
    if (transaction.to?.toLowerCase() !== this.config.escrow.toLowerCase())
      throw new Error('REGISTRATION_TRANSACTION_MISMATCH');
    const targetHash = acceptanceTypedData(this.config.chainId, this.config.escrow, t).message.termsHash;
    for (const rpcUrl of [this.config.rpcUrl, this.secondaryRpcUrl]) {
      const onchain = await settlementClient({ ...this.config, rpcUrl }).readContract({
        address: this.config.escrow,
        abi: bindingAbi,
        functionName: 'terms',
        args: [t.agreementId],
        blockNumber: observed.receipt.blockNumber,
      });
      if (keccak256(encodeAbiParameters(termsParameter, [onchain])) !== targetHash)
        throw new Error('REGISTERED_TERMS_MISMATCH');
    }
    const events = await client.getContractEvents({
      address: this.config.escrow,
      abi: bindingAbi,
      eventName: 'Registered',
      args: { agreementId: t.agreementId, termsDigest: t.termsDigest },
      fromBlock: observed.receipt.blockNumber,
      toBlock: observed.receipt.blockNumber,
      strict: true,
    });
    if (
      !events.some(
        (event) =>
          event.transactionHash === transactionHash && event.blockHash === observed.receipt.blockHash,
      )
    )
      throw new Error('REGISTRATION_EVENT_REQUIRED');
    return {
      state: observed.state,
      blockNumber: observed.receipt.blockNumber.toString(),
      blockHash: observed.receipt.blockHash,
      transactionHash,
      termsHash: targetHash,
    };
  }
}
