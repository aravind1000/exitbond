import { createHash } from 'node:crypto';
import { encodeAbiParameters, type Hex, keccak256 } from 'viem';
import { canonicalTerms } from '../../domain/src/agreement.ts';
import {
  inspectSettlement,
  type SettlementConfiguration,
  settlementClient,
  settlementNetwork,
} from './chain.ts';
import { bindingAbi, contractTerms, type FinancialTerms, termsParameter } from './chain-binding.ts';
export type CustomerSettlementKit = {
  format: 'exitbond-customer-settlement-v1';
  acceptedAgreement: Record<string, unknown>;
  termsDigest: string;
  termsHash: Hex;
  onchainTerms: FinancialTerms;
  customerConfiguration: SettlementConfiguration;
  asset: { symbol: string; token: Hex; decimals: 6 };
};
export function verifyKitCommitments(kit: CustomerSettlementKit) {
  if (kit.format !== 'exitbond-customer-settlement-v1') throw new Error('UNSUPPORTED_KIT_FORMAT');
  const digest = createHash('sha256').update(canonicalTerms(kit.acceptedAgreement)).digest('hex');
  if (digest !== kit.termsDigest || kit.onchainTerms.termsDigest !== '0x' + digest)
    throw new Error('ACCEPTED_TERMS_DIGEST_MISMATCH');
  if (keccak256(encodeAbiParameters(termsParameter, [contractTerms(kit.onchainTerms)])) !== kit.termsHash)
    throw new Error('ONCHAIN_TERMS_HASH_MISMATCH');
  const network = settlementNetwork(kit.customerConfiguration);
  if (
    network.token.toLowerCase() !== kit.asset.token.toLowerCase() ||
    network.symbol !== kit.asset.symbol ||
    kit.asset.decimals !== 6
  )
    throw new Error('KIT_ASSET_MISMATCH');
  return {
    termsDigest: digest,
    termsHash: kit.termsHash,
    chainId: kit.customerConfiguration.chainId,
    environment: network.label,
  };
}
export async function verifyCustomerKit(kit: CustomerSettlementKit, rpcUrl: string) {
  const commitment = verifyKitCommitments(kit),
    config = { ...kit.customerConfiguration, rpcUrl };
  const inspected = await inspectSettlement(config);
  const actual = await settlementClient(config).readContract({
    address: config.escrow,
    abi: bindingAbi,
    functionName: 'terms',
    args: [kit.onchainTerms.agreementId],
    blockTag: 'finalized',
  });
  if (keccak256(encodeAbiParameters(termsParameter, [actual])) !== kit.termsHash)
    throw new Error('DIRECT_CONTRACT_TERMS_MISMATCH');
  return {
    ...commitment,
    escrow: config.escrow,
    token: inspected.token,
    beneficiary: actual.beneficiary,
    noticeDeadlineSeconds: actual.noticeDeadline.toString(),
    verifiedUsing: 'CUSTOMER_SELECTED_RPC_NO_PLATFORM_API',
  };
}
