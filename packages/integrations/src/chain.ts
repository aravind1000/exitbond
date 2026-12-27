import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  parseAbi,
} from 'viem';
import { base, baseSepolia, foundry } from 'viem/chains';

export const NETWORKS = {
  8453: { chain: base, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  84532: { chain: baseSepolia, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
} as const;
export const escrowAbi = parseAbi([
  'function token() view returns (address)',
  'function network() view returns (uint256)',
  'function paused() view returns (bool)',
  'function outstandingLiabilities() view returns (uint256)',
  'function fund(bytes32 id)',
  'function notice(bytes32 id, bytes32 claimId, uint64 incidentAt, bytes32 evidenceCommitment)',
  'function withdrawPayout(bytes32 id)',
  'function withdrawRefund(bytes32 id)',
  'function creditRefund(bytes32 id)',
  'function finalizeDecision(bytes32 id)',
  'function reserve(bytes32 id) view returns ((uint256 funded,uint256 availableLocked,uint256 claimEncumbered,uint256 payoutCredits,uint256 refundCredits,uint256 paid,uint256 refunded))',
  'event Funded(bytes32 indexed agreementId,uint256 amount)',
  'event Notice(bytes32 indexed agreementId,bytes32 indexed claimId,bytes32 evidenceCommitment,uint64 incidentAt,uint256 encumbered)',
  'event Credited(bytes32 indexed agreementId,bytes32 indexed claimId,uint256 payout,uint256 released)',
  'event PayoutWithdrawn(bytes32 indexed agreementId,address indexed beneficiary,uint256 amount)',
  'event RefundCredited(bytes32 indexed agreementId,uint256 amount)',
  'event RefundWithdrawn(bytes32 indexed agreementId,address indexed vendor,uint256 amount)',
]);
export const erc20Abi = parseAbi([
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
export type SettlementConfiguration = {
  chainId: 8453 | 84532 | 31337;
  rpcUrl: string;
  escrow: Address;
  expectedEscrowCodeHash?: Hex;
  localSimulation?: { environment: 'test' | 'development'; token: Address };
};
export function settlementNetwork(config: SettlementConfiguration) {
  if (![8453, 84532, 31337].includes(config.chainId)) throw new Error('UNSUPPORTED_NETWORK');
  if (config.chainId === 31337) {
    if (!config.localSimulation || !['test', 'development'].includes(config.localSimulation.environment))
      throw new Error('EXPLICIT_LOCAL_SIMULATION_REQUIRED');
    return {
      chain: foundry,
      token: getAddress(config.localSimulation.token),
      symbol: 'TESTUSDC',
      label: 'LOCAL_SIMULATION',
      name: 'Local Anvil simulation',
    } as const;
  }
  if (config.localSimulation) throw new Error('LOCAL_TOKEN_FORBIDDEN_ON_EXTERNAL_NETWORK');
  return {
    chain: NETWORKS[config.chainId].chain,
    token: getAddress(NETWORKS[config.chainId].usdc),
    symbol: 'USDC',
    label: config.chainId === 8453 ? 'BASE_MAINNET' : 'BASE_SEPOLIA_EXTERNAL',
    name: config.chainId === 8453 ? 'Base mainnet' : 'Base Sepolia',
  } as const;
}
export function settlementClient(config: SettlementConfiguration) {
  if (![8453, 84532, 31337].includes(config.chainId)) throw new Error('UNSUPPORTED_NETWORK');
  const network = settlementNetwork(config);
  const endpoint = new URL(config.rpcUrl);
  const local =
    config.chainId === 31337 &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) &&
    endpoint.protocol === 'http:';
  if (
    (!local && endpoint.protocol !== 'https:') ||
    endpoint.username ||
    endpoint.password ||
    (config.chainId === 31337 && !local)
  )
    throw new Error('RPC_HTTPS_REQUIRED');
  // RPC URLs are operator configuration, never customer supplied or accepted from API payloads.
  return createPublicClient({
    chain: network.chain,
    transport: http(config.rpcUrl, { timeout: 15_000, retryCount: 0 }),
  });
}
export async function inspectSettlement(config: SettlementConfiguration) {
  const client = settlementClient(config);
  const chainId = await client.getChainId();
  if (chainId !== config.chainId) throw new Error('RPC_WRONG_NETWORK');
  const address = getAddress(config.escrow);
  const expectedToken = settlementNetwork(config).token;
  const [code, token, configuredNetwork, decimals, tokenCode, paused] = await Promise.all([
    client.getCode({ address }),
    client.readContract({ address, abi: escrowAbi, functionName: 'token' }),
    client.readContract({ address, abi: escrowAbi, functionName: 'network' }),
    client.readContract({ address: expectedToken, abi: erc20Abi, functionName: 'decimals' }),
    client.getCode({ address: expectedToken }),
    client.readContract({ address, abi: escrowAbi, functionName: 'paused' }),
  ]);
  if (
    !code ||
    code === '0x' ||
    !tokenCode ||
    tokenCode === '0x' ||
    getAddress(token) !== expectedToken ||
    configuredNetwork !== BigInt(config.chainId) ||
    decimals !== 6
  )
    throw new Error('SETTLEMENT_CONFIGURATION_MISMATCH');
  if (config.expectedEscrowCodeHash) {
    const { keccak256 } = await import('viem');
    if (keccak256(code) !== config.expectedEscrowCodeHash) throw new Error('ESCROW_BYTECODE_MISMATCH');
  }
  return {
    chainId,
    token: expectedToken,
    escrow: address,
    decimals,
    paused,
    observedAt: new Date().toISOString(),
  };
}
/** Returns unsigned calldata only. API keys do not authorize spending. */
export function noticeRequest(
  escrow: Address,
  agreementId: Hex,
  claimId: Hex,
  incidentAt: bigint,
  evidenceCommitment: Hex,
) {
  return {
    to: getAddress(escrow),
    value: 0n,
    data: encodeFunctionData({
      abi: escrowAbi,
      functionName: 'notice',
      args: [agreementId, claimId, incidentAt, evidenceCommitment],
    }),
  };
}
export function withdrawalRequest(escrow: Address, agreementId: Hex, kind: 'payout' | 'refund') {
  return {
    to: getAddress(escrow),
    value: 0n,
    data: encodeFunctionData({
      abi: escrowAbi,
      functionName: kind === 'payout' ? 'withdrawPayout' : 'withdrawRefund',
      args: [agreementId],
    }),
  };
}
export function exactApprovalRequest(chainId: 8453 | 84532, escrow: Address, amount: bigint) {
  if (amount <= 0n) throw new Error('INVALID_AMOUNT');
  return {
    to: getAddress(NETWORKS[chainId].usdc),
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress(escrow), amount] }),
  };
}

export type Finality = 'OBSERVED' | 'INCLUDED' | 'POLICY_CONFIRMED' | 'FINALIZED';
export type ChainHead = Readonly<{ number: bigint; hash: Hex; parentHash: Hex; timestamp: bigint }>;
export function classifyFinality(
  block: ChainHead,
  safe: ChainHead,
  finalized: ChainHead,
  canonicalHash: Hex,
): Finality {
  if (block.hash !== canonicalHash) throw new Error('ORPHANED_BLOCK');
  if (finalized.number > safe.number) throw new Error('INCONSISTENT_RPC_HEADS');
  if (block.number <= finalized.number) return 'FINALIZED';
  return block.number <= safe.number ? 'POLICY_CONFIRMED' : 'INCLUDED';
}
export async function finalizedReceipt(config: SettlementConfiguration, secondaryRpcUrl: string, hash: Hex) {
  const primary = settlementClient(config),
    secondary = settlementClient({ ...config, rpcUrl: secondaryRpcUrl });
  const [a, b] = await Promise.all([primary.getChainId(), secondary.getChainId()]);
  if (a !== config.chainId || b !== config.chainId) throw new Error('RPC_WRONG_NETWORK');
  const receipt = await primary.getTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('TRANSACTION_REVERTED');
  const [headA, headB, blockA, blockB] = await Promise.all([
    primary.getBlock({ blockTag: 'finalized' }),
    secondary.getBlock({ blockTag: 'finalized' }),
    primary.getBlock({ blockNumber: receipt.blockNumber }),
    secondary.getBlock({ blockNumber: receipt.blockNumber }),
  ]);
  if (blockA.hash !== receipt.blockHash || blockB.hash !== receipt.blockHash)
    throw new Error('RPC_CANONICAL_DISAGREEMENT');
  const common = headA.number < headB.number ? headA : headB;
  const [commonA, commonB] = await Promise.all([
    primary.getBlock({ blockNumber: common.number }),
    secondary.getBlock({ blockNumber: common.number }),
  ]);
  if (commonA.hash !== commonB.hash) throw new Error('RPC_FINALITY_DISAGREEMENT');
  return {
    receipt,
    state: receipt.blockNumber <= common.number ? 'FINALIZED' : 'INCLUDED',
    observedAt: new Date().toISOString(),
    finalizedBlock: common.number.toString(),
  };
}
