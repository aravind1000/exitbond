import { createHash, randomBytes } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type Hex, isAddress } from 'viem';
import {
  inspectSettlement,
  noticeRequest,
  type SettlementConfiguration,
  settlementNetwork,
  withdrawalRequest,
} from '../../packages/integrations/src/chain.ts';
import {
  type CustomerSettlementKit,
  verifyCustomerKit,
  verifyKitCommitments,
} from '../../packages/integrations/src/settlement-kit.ts';

const [command, path, ...args] = process.argv.slice(2);
if (!path)
  throw new Error(
    'Usage: customer-settlement.mjs inspect|verify-kit|notice|notice-new|payout|refund config-or-private-kit.json [arguments]',
  );
const loaded = JSON.parse(await readFile(path, 'utf8'));
const kit = loaded.format === 'exitbond-customer-settlement-v1' ? (loaded as CustomerSettlementKit) : null;
if (kit) verifyKitCommitments(kit);
const config = (kit?.customerConfiguration ?? loaded) as SettlementConfiguration;
if (![31337, 8453, 84532].includes(config.chainId) || !isAddress(config.escrow))
  throw new Error('INVALID_CUSTOMER_CONFIGURATION');
const bytes32 = (value: string | undefined): Hex => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value ?? '')) throw new Error('EXPECTED_BYTES32');
  return value as Hex;
};
const network = settlementNetwork(config);
const print = (value: unknown) =>
  console.log(JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? item.toString() : item), 2));
if (command === 'verify-kit') {
  if (!kit || !args[0]) throw new Error('Private kit and independently selected RPC URL required');
  print(await verifyCustomerKit(kit, args[0]));
} else if (command === 'inspect')
  print(await inspectSettlement({ ...config, ...(args[0] ? { rpcUrl: args[0] } : {}) }));
else {
  let request: ReturnType<typeof noticeRequest>;
  if (command === 'notice-new') {
    if (!kit || !args[0] || !args[1] || !args[2] || !/^\d+$/.test(args[2]))
      throw new Error('notice-new PRIVATE_KIT PRIVATE_OPENING_PATH EVIDENCE_SHA256 INCIDENT_UNIX_SECONDS');
    if (!/^[a-f0-9]{64}$/.test(args[1])) throw new Error('EVIDENCE_SHA256_REQUIRED');
    const claimId = `0x${randomBytes(32).toString('hex')}` as Hex,
      salt = randomBytes(32),
      payload = {
        domain: 'exitbond.claim.notice',
        version: 2,
        termsDigest: kit.termsDigest,
        claimId,
        evidenceDigests: [args[1]],
      };
    const commitment =
      `0x${createHash('sha256').update(salt).update(JSON.stringify(payload)).digest('hex')}` as Hex;
    const target = resolve(args[0]),
      file = await open(target, 'wx', 0o600);
    try {
      await file.writeFile(
        JSON.stringify(
          {
            format: 'EXITBOND_CLAIM_COMMITMENT_V2',
            noticeSaltHex: salt.toString('hex'),
            payload,
            commitment,
          },
          null,
          2,
        ),
      );
    } finally {
      await file.close();
    }
    request = noticeRequest(
      config.escrow,
      kit.onchainTerms.agreementId,
      claimId,
      BigInt(args[2]),
      commitment,
    );
    print({
      privateOpeningFile: target,
      warning:
        'Opening file is private. Restrict directory ACLs, encrypt and retain it; never publish its salt/evidence hash.',
    });
  } else if (command === 'notice') {
    if (!/^\d+$/.test(args[2] ?? '')) throw new Error('Incident time must be exact integer Unix seconds');
    request = noticeRequest(
      config.escrow,
      bytes32(args[0]),
      bytes32(args[1]),
      BigInt(args[2] ?? ''),
      bytes32(args[3]),
    );
  } else if (command === 'payout' || command === 'refund')
    request = withdrawalRequest(
      config.escrow,
      args[0] ? bytes32(args[0]) : kit ? kit.onchainTerms.agreementId : bytes32(undefined),
      command,
    );
  else throw new Error('UNKNOWN_COMMAND');
  print({
    chainId: config.chainId,
    environment: network.label,
    asset: network.symbol,
    token: network.token,
    ...request,
    warning:
      'UNSIGNED ONLY. Independently inspect contract, network, token, exact deadline and wallet fees before signing. No broadcast or platform approval is performed. Existing rights still depend on the chain, token and agreed reviewers.',
  });
}
