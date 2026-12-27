import { type EIP1193Provider, type Hex, toHex } from 'viem';

export type ExactWalletRequest = { chainId: number; from: Hex; to: Hex; data: Hex; gasUnits?: string };

/** One explicit EIP1193 send only. Generic wallet helpers may retry another RPC namespace
 * after an ambiguous provider error; a possibly broadcast financial action must not do that. */
export async function broadcastExactWalletRequest(
  provider: EIP1193Provider,
  input: ExactWalletRequest,
): Promise<Hex> {
  if (
    !Number.isSafeInteger(input.chainId) ||
    ![31337, 84532, 8453].includes(input.chainId) ||
    !/^0x[a-fA-F0-9]{40}$/.test(input.from) ||
    !/^0x[a-fA-F0-9]{40}$/.test(input.to) ||
    !/^0x(?:[a-fA-F0-9]{2})*$/.test(input.data) ||
    (input.gasUnits !== undefined && !/^[1-9][0-9]*$/.test(input.gasUnits))
  )
    throw new Error('INVALID_EXACT_WALLET_REQUEST');
  const chain = await provider.request({ method: 'eth_chainId' });
  if (BigInt(chain) !== BigInt(input.chainId)) throw new Error('WALLET_NETWORK_CHANGED');
  const accounts = await provider.request({ method: 'eth_accounts' });
  if (!accounts.some((account) => account.toLowerCase() === input.from.toLowerCase()))
    throw new Error('WALLET_ACCOUNT_CHANGED');
  // Do not catch, retry, switch namespaces, replace or guess the broadcast outcome here.
  const hash = await provider.request({
    method: 'eth_sendTransaction',
    params: [
      {
        from: input.from,
        to: input.to,
        data: input.data,
        value: '0x0',
        chainId: toHex(input.chainId),
        ...(input.gasUnits ? { gas: toHex(BigInt(input.gasUnits)) } : {}),
      },
    ],
  });
  if (!/^0x[a-fA-F0-9]{64}$/.test(hash)) throw new Error('WALLET_BROADCAST_OUTCOME_UNKNOWN');
  return hash;
}
