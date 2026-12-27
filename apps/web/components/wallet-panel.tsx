'use client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { type EIP1193Provider, formatEther, formatUnits, getAddress, type Hex } from 'viem';
import {
  createConfig,
  createStorage,
  http,
  noopStorage,
  useConnect,
  useConnection,
  useConnectors,
  useDisconnect,
  usePublicClient,
  useSignMessage,
  useSwitchChain,
  WagmiProvider,
} from 'wagmi';
import { baseSepolia } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';
import type { WalletPreview } from '../../../packages/domain/src/wallet';
import {
  mayRequestSignature,
  type WalletAction,
  type WalletProgress,
  walletFailure,
  walletProgress,
} from '../../../packages/domain/src/wallet';
import { broadcastExactWalletRequest } from '../../../packages/integrations/src/wallet-broadcast';

export type WalletPanelProps = {
  organizationId: string;
  agreementId?: string;
  csrfToken: string;
  onObservation?: () => void;
};
type Preview = WalletPreview & { id: string; status: string };
const initialProgress: WalletProgress = { submission: 'PREPARED', chain: 'NOT_OBSERVED' };
const labels: Record<WalletAction, string> = {
  APPROVE_EXACT: 'Approve exact USDC cap',
  FUND: 'Fund accepted reserve',
  CREDIT_REFUND: 'Request permitted refund credit',
  WITHDRAW_REFUND: 'Withdraw vendor refund',
  WITHDRAW_PAYOUT: 'Withdraw customer payout',
};
async function api<T>(path: string, csrf: string, body?: unknown, method = 'POST'): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-csrf-token': csrf,
      'idempotency-key': crypto.randomUUID(),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const value = (await response.json().catch(() => null)) as T & {
    error?: { message?: string; code?: string };
  };
  if (!response.ok) throw new Error(value?.error?.message ?? 'The request could not be completed');
  return value;
}
export function WalletPanel(props: WalletPanelProps) {
  const [config] = useState(() =>
    createConfig({
      chains: [baseSepolia],
      connectors: [injected()],
      transports: { [baseSepolia.id]: http('https://sepolia.base.org', { retryCount: 0, timeout: 15000 }) },
      ssr: true,
      storage: createStorage({ storage: noopStorage }),
    }),
  );
  const [query] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
          mutations: { retry: false },
        },
      }),
  );
  return (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={query}>
        <WalletControls key={`${props.organizationId}:${props.agreementId ?? ''}`} {...props} />
      </QueryClientProvider>
    </WagmiProvider>
  );
}
function WalletControls({ organizationId, agreementId, csrfToken, onObservation }: WalletPanelProps) {
  const connection = useConnection(),
    connect = useConnect(),
    connectors = useConnectors(),
    disconnect = useDisconnect(),
    signMessage = useSignMessage(),
    switchChain = useSwitchChain(),
    publicClient = usePublicClient({ chainId: 84532 });
  const [binding, setBinding] = useState<{ id: string; address: string; organizationId: string } | null>(
      null,
    ),
    [action, setAction] = useState<WalletAction>('APPROVE_EXACT'),
    [preview, setPreview] = useState<Preview | null>(null),
    [progress, setProgress] = useState<WalletProgress>(initialProgress),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState(''),
    [acknowledged, setAcknowledged] = useState(false),
    [expired, setExpired] = useState(false);
  const [history, setHistory] = useState<
    Array<{
      id: string;
      action: WalletAction;
      submission: string;
      transactionHash: string | null;
      replacementHash: string | null;
    }>
  >([]);
  const wrongNetwork = connection.isConnected && connection.chainId !== 84532;
  useEffect(() => {
    const address = connection.address?.toLowerCase();
    setBinding((current) => (current?.address.toLowerCase() === address ? current : null));
    setPreview((current) => (current?.from.toLowerCase() === address ? current : null));
    setAcknowledged(false);
    setProgress(initialProgress);
  }, [connection.address]);
  useEffect(() => {
    if (!preview) {
      setExpired(false);
      return;
    }
    const update = () => setExpired(Date.now() >= Date.parse(preview.expiresAt));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [preview]);
  const bound = useMemo(
    () =>
      Boolean(
        binding &&
          connection.address &&
          binding.organizationId === organizationId &&
          getAddress(binding.address) === getAddress(connection.address),
      ),
    [binding, connection.address, organizationId],
  );
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The wallet operation failed');
    } finally {
      setBusy(false);
    }
  }
  async function verify() {
    if (!connection.address || wrongNetwork) throw new Error('Connect a wallet on Base Sepolia first.');
    const challenge = await api<{ id: string; message: string; address: string }>(
      '/wallets/challenges',
      csrfToken,
      { organizationId, address: connection.address, chainId: 84532 },
    );
    setMessage(
      'Your wallet will sign an ownership-only message. It does not spend funds or change beneficiary addresses.',
    );
    const signature = await signMessage.mutateAsync({ message: challenge.message });
    const verified = await api<{ id: string; address: string; organizationId: string }>(
      '/wallets/verify',
      csrfToken,
      { challengeId: challenge.id, signature },
    );
    setBinding(verified);
    setMessage(
      'Wallet control verified for this organization. Account permissions remain independently enforced.',
    );
  }
  async function prepare() {
    if (!binding || !agreementId || !bound || wrongNetwork)
      throw new Error('Select an accepted agreement and prove this organization’s wallet control.');
    const result = await api<Preview>(`/agreements/${agreementId}/settlement/prepare`, csrfToken, {
      organizationId,
      walletId: binding.id,
      action,
    });
    setPreview(result);
    setProgress(initialProgress);
    setAcknowledged(false);
    setMessage('Review the exact transaction below. Nothing has been broadcast.');
  }
  async function refreshHistory() {
    const result = await api<{ items: typeof history }>('/wallet-transactions', csrfToken, undefined, 'GET');
    setHistory(result.items);
  }
  async function reconcile(intentId: string) {
    const result = await api<{ state: string; financialProjection: string }>(
      `/wallet-transactions/${intentId}/reconcile`,
      csrfToken,
      {},
    );
    setMessage(
      `Independent RPC observation: ${result.state}. Agreement funding and payout displays still require the settlement indexer’s reconciliation.`,
    );
    if (
      preview?.id === intentId &&
      progress.hash &&
      ['INCLUDED', 'FINALIZED', 'REVERTED', 'ORPHANED'].includes(result.state)
    )
      setProgress((current) => {
        const hash = current.replacementHash ?? current.hash;
        if (!hash) return current;
        return walletProgress(current, {
          type: 'OBSERVE',
          hash,
          state: result.state as 'INCLUDED' | 'FINALIZED' | 'REVERTED' | 'ORPHANED',
        });
      });
    onObservation?.();
    await refreshHistory();
  }
  async function submit() {
    if (
      !preview ||
      !connection.address ||
      wrongNetwork ||
      !bound ||
      !acknowledged ||
      expired ||
      !mayRequestSignature(progress)
    )
      throw new Error(
        'A current verified preview, matching wallet/network and explicit confirmation are required.',
      );
    if (getAddress(connection.address) !== getAddress(preview.from) || preview.chainId !== 84532)
      throw new Error('The connected wallet or network changed. Refresh the transaction preview.');
    setProgress((current) => walletProgress(current, { type: 'SIGN' }));
    setMessage(
      'Awaiting explicit wallet confirmation. Review network, token, amount and recipient in your wallet.',
    );
    let hash: Hex;
    try {
      const provider = (await connection.connector?.getProvider()) as EIP1193Provider | undefined;
      if (!provider) throw new Error('Connected wallet provider unavailable');
      hash = await broadcastExactWalletRequest(provider, {
        chainId: 84532,
        from: connection.address,
        to: preview.to,
        data: preview.data,
      });
    } catch (problem) {
      const failure = walletFailure(problem);
      setProgress((current) => walletProgress(current, { type: failure.rejected ? 'REJECT' : 'UNKNOWN' }));
      await api(`/wallet-transactions/${preview.id}/broadcast`, csrfToken, {
        status: failure.rejected ? 'REJECTED' : 'BROADCAST_UNKNOWN',
      });
      throw new Error(failure.message);
    }
    setProgress((current) => walletProgress(current, { type: 'BROADCAST', hash }));
    setMessage('Wallet reported a transaction hash. It is not finalized protection or payment.');
    await api(`/wallet-transactions/${preview.id}/broadcast`, csrfToken, { status: 'SUBMITTED', hash });
    await refreshHistory();
    if (!publicClient)
      throw new Error(
        'Transaction submitted; receipt lookup unavailable. Use transaction history to reconcile without resubmitting.',
      );
    try {
      let observedHash = hash;
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: 120000,
        onReplaced: (replacement) => {
          observedHash = replacement.transaction.hash;
          const cancelled = replacement.reason === 'cancelled';
          setProgress((current) =>
            walletProgress(current, { type: 'REPLACE', hash: replacement.transaction.hash, cancelled }),
          );
          setMessage(
            cancelled
              ? 'Wallet cancellation was included; original financial action is not assumed successful.'
              : 'Wallet transaction was replaced; its exact calldata and finality still require verification.',
          );
          void api(`/wallet-transactions/${preview.id}/broadcast`, csrfToken, {
            status: cancelled ? 'CANCELLED' : 'REPLACED',
            hash: replacement.transaction.hash,
          }).catch(() =>
            setError(
              'Replacement history could not be saved. Inspect the wallet and retry reconciliation; do not resubmit.',
            ),
          );
        },
      });
      setProgress((current) =>
        walletProgress(current, {
          type: 'OBSERVE',
          hash: observedHash,
          state: receipt.status === 'success' ? 'INCLUDED' : 'REVERTED',
        }),
      );
      setMessage(
        receipt.status === 'success'
          ? 'Included in a block, not yet independently finalized. Reconcile below.'
          : 'The transaction reverted. No successful action is assumed; inspect the cause before preparing another transaction.',
      );
    } catch {
      setMessage(
        'Receipt lookup timed out or failed after submission. Keep the transaction hash and reconcile later; do not automatically retry the transfer.',
      );
    }
  }
  return (
    <section className="panel" aria-labelledby="wallet-panel-heading">
      <h2 id="wallet-panel-heading">Wallet and settlement</h2>
      <p>
        Enterprise login controls organization access. Wallet signatures control financial actions. Base
        Sepolia test network only; mainnet is disabled.
      </p>
      {!connection.isConnected ? (
        <div>
          {connectors.map((connector) => (
            <button
              key={connector.uid}
              type="button"
              disabled={busy || connect.isPending}
              onClick={() =>
                void run(async () => {
                  await connect.mutateAsync({ connector });
                  setMessage('Wallet connected. Ownership has not yet been verified.');
                })
              }
            >
              Connect {connector.name}
            </button>
          ))}
          {connectors.length === 0 && (
            <p>
              No browser wallet detected. Install your independently selected wallet, or use the customer
              settlement CLI.
            </p>
          )}
        </div>
      ) : (
        <>
          <p>
            <strong>Connected wallet:</strong> <code>{connection.address}</code>
            <br />
            <strong>Wallet network:</strong>{' '}
            {connection.chainId === 84532
              ? 'Base Sepolia (84532)'
              : `${connection.chainId ?? 'unknown'} — signing disabled`}
          </p>
          {wrongNetwork && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await switchChain.mutateAsync({ chainId: 84532 });
                })
              }
            >
              Switch to Base Sepolia
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await disconnect.mutateAsync();
                setMessage(
                  'Wallet disconnected. Existing escrow terms and beneficiary addresses are unchanged.',
                );
              })
            }
          >
            Disconnect wallet
          </button>
          <button type="button" disabled={busy || wrongNetwork || bound} onClick={() => void run(verify)}>
            {bound ? 'Ownership verified' : 'Prove wallet control'}
          </button>
          {!agreementId ? (
            <p>Select an accepted agreement to prepare a financial action.</p>
          ) : (
            <div>
              <label htmlFor="settlement-action">Financial action</label>
              <select
                id="settlement-action"
                value={action}
                onChange={(event) => {
                  setAction(event.target.value as WalletAction);
                  setPreview(null);
                }}
              >
                {Object.entries(labels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy || wrongNetwork || !bound}
                onClick={() => void run(prepare)}
              >
                Validate and preview transaction
              </button>
            </div>
          )}
        </>
      )}
      {preview && (
        <section className="notice" aria-label="Transaction preview">
          <h3>{labels[preview.action]}</h3>
          <dl>
            <dt>Network</dt>
            <dd>Base Sepolia — chain 84532</dd>
            <dt>Native USDC token</dt>
            <dd>
              <code>{preview.token}</code>
            </dd>
            <dt>Escrow</dt>
            <dd>
              <code>{preview.escrow}</code>
            </dd>
            <dt>Wallet</dt>
            <dd>
              <code>{preview.from}</code>
            </dd>
            <dt>Amount / approval cap</dt>
            <dd>
              {formatUnits(BigInt(preview.amountUnits), 6)} USDC ({preview.amountUnits} base units)
            </dd>
            <dt>Recipient or spender</dt>
            <dd>
              <code>{preview.recipient}</code>
            </dd>
            <dt>Transaction destination</dt>
            <dd>
              <code>{preview.to}</code>
            </dd>
            <dt>Estimated total fees</dt>
            <dd>{formatEther(BigInt(preview.estimatedFeeWei))} ETH — estimate, not a guaranteed maximum</dd>
            <dt>ETH balance</dt>
            <dd>{formatEther(BigInt(preview.nativeBalanceWei))}</dd>
            <dt>USDC balance / allowance</dt>
            <dd>
              {formatUnits(BigInt(preview.tokenBalanceUnits), 6)} /{' '}
              {formatUnits(BigInt(preview.allowanceUnits), 6)} USDC
            </dd>
            <dt>Preview expires</dt>
            <dd>
              <time dateTime={preview.expiresAt}>{new Date(preview.expiresAt).toLocaleString()}</time>
            </dd>
          </dl>
          <p>{preview.consequence}</p>
          <details>
            <summary>Exact calldata and terms digest</summary>
            <code style={{ overflowWrap: 'anywhere' }}>{preview.data}</code>
            <p>
              Terms digest: <code>{preview.termsDigest}</code>
            </p>
          </details>
          <label>
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />{' '}
            I reviewed the network, token, amount, recipient, fees and consequences.
          </label>
          <button
            type="button"
            disabled={
              busy || expired || wrongNetwork || !bound || !acknowledged || !mayRequestSignature(progress)
            }
            onClick={() => void run(submit)}
          >
            Open wallet to sign
          </button>
          {expired && <p>Preview expired. Request a new preflight before signing.</p>}
          <p>
            Wallet state: {progress.submission}. Chain state: {progress.chain}.
          </p>
          {(progress.replacementHash ?? progress.hash) && (
            <p>
              Transaction:{' '}
              <a
                href={`https://sepolia.basescan.org/tx/${progress.replacementHash ?? progress.hash}`}
                target="_blank"
                rel="noreferrer"
              >
                {progress.replacementHash ?? progress.hash}
              </a>
            </p>
          )}
          {progress.hash && (
            <button type="button" disabled={busy} onClick={() => void run(() => reconcile(preview.id))}>
              Check independent finality
            </button>
          )}
        </section>
      )}
      <p role="status" aria-live="polite">
        {busy ? 'Working… ' : ''}
        {message}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button type="button" disabled={busy} onClick={() => void run(refreshHistory)}>
        Refresh transaction history
      </button>
      {history.length > 0 && (
        <ul>
          {history.map((item) => (
            <li key={item.id}>
              {labels[item.action]} — {item.submission}
              {item.transactionHash && (
                <>
                  {' '}
                  <code>{item.replacementHash ?? item.transactionHash}</code>{' '}
                  <button type="button" disabled={busy} onClick={() => void run(() => reconcile(item.id))}>
                    Reconcile
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
