'use client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { custom, type EIP1193Provider, formatEther, type Hex } from 'viem';
import {
  createConfig,
  createStorage,
  noopStorage,
  useConnect,
  useConnection,
  useConnectors,
  useDisconnect,
  useSignMessage,
  useSignTypedData,
  useSwitchChain,
  WagmiProvider,
} from 'wagmi';
import { base, baseSepolia, foundry } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';
import { acceptanceTypedData, type FinancialTerms } from '../../../packages/integrations/src/chain-binding';
import { broadcastExactWalletRequest } from '../../../packages/integrations/src/wallet-broadcast';

type Seat = 'VENDOR' | 'CUSTOMER' | 'REVIEWER' | 'BACKUP' | 'APPROVER';
type Binding = {
  agreementId: string;
  termsDigest: string;
  terms: Record<string, unknown>;
  chainId: number;
  escrow: Hex;
  allowedSeats: Seat[];
  network: { symbol: string; label: string; token: Hex };
  proofs: { seat: Seat; address: Hex }[];
  registration: null | {
    id: string;
    terms: FinancialTerms;
    consents: { seat: Seat }[];
    observations: { state: string; transactionHash: Hex }[];
  };
};
type Preview = {
  id: string;
  chainId: number;
  environment: string;
  from: Hex;
  to: Hex;
  data: Hex;
  value: string;
  gasUnits: string;
  estimatedTotalFeeWei: string;
  asset: string;
  amountUnits: string;
  beneficiary: Hex;
  tokenAddress: Hex;
  escrow: Hex;
  action: string;
  termsDigest: string;
};
type History = {
  id: string;
  action: string;
  seat: Seat;
  submission: string;
  transactionHash: Hex | null;
  replacementHash: Hex | null;
  observation: null | { state: string; observedAt: string };
  preview: Preview;
};
const actions: Record<Seat, string[]> = {
  VENDOR: [
    'REGISTER',
    'APPROVE_EXACT',
    'FUND',
    'CHALLENGE',
    'APPEAL',
    'FINALIZE',
    'CREDIT_REFUND',
    'WITHDRAW_REFUND',
  ],
  CUSTOMER: ['REGISTER', 'NOTICE', 'CHALLENGE', 'APPEAL', 'FINALIZE', 'WITHDRAW_PAYOUT'],
  REVIEWER: ['PROPOSE', 'FINALIZE'],
  BACKUP: ['PROPOSE', 'FINALIZE'],
  APPROVER: ['CONFIRM', 'FINALIZE'],
};
function walletTransport() {
  return custom({
    request: async (args) => {
      const provider = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
      if (!provider) throw new Error('An injected wallet is required');
      return provider.request(args as Parameters<EIP1193Provider['request']>[0]);
    },
  });
}
async function api<T>(path: string, csrf: string, method = 'GET', body?: unknown, key?: string): Promise<T> {
  const response = await fetch('/api/v1' + path, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      'x-csrf-token': csrf,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'idempotency-key': key ?? crypto.randomUUID() } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error?.message ?? 'Financial request failed');
  return value as T;
}
export function FinancialBindingPanel(props: { agreementId: string; csrfToken: string }) {
  const [config] = useState(() =>
    createConfig({
      chains: [foundry, baseSepolia, base],
      connectors: [injected()],
      transports: {
        [foundry.id]: walletTransport(),
        [baseSepolia.id]: walletTransport(),
        [base.id]: walletTransport(),
      },
      ssr: true,
      storage: createStorage({ storage: noopStorage }),
    }),
  );
  const [query] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
  );
  return (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <QueryClientProvider client={query}>
        <Controls key={props.agreementId} {...props} />
      </QueryClientProvider>
    </WagmiProvider>
  );
}
function Controls({ agreementId, csrfToken }: { agreementId: string; csrfToken: string }) {
  const connection = useConnection(),
    connect = useConnect(),
    connectors = useConnectors(),
    disconnect = useDisconnect(),
    switchChain = useSwitchChain(),
    signMessage = useSignMessage(),
    signTyped = useSignTypedData();
  const [binding, setBinding] = useState<Binding | null>(null),
    [seat, setSeat] = useState<Seat>('CUSTOMER'),
    [action, setAction] = useState('NOTICE'),
    [claimId, setClaimId] = useState(''),
    [expiry, setExpiry] = useState(''),
    [preview, setPreview] = useState<Preview | null>(null),
    [history, setHistory] = useState<History[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [ack, setAck] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [hash, setHash] = useState(''),
    [intentId, setIntentId] = useState(''),
    [broadcastState, setBroadcastState] = useState('SUBMITTED');
  const keys = useRef(new Map<string, string>());
  const request = useCallback(
    async <T,>(path: string, body?: unknown) => {
      const identity = path + JSON.stringify(body);
      let key = keys.current.get(identity);
      if (!key) {
        key = crypto.randomUUID();
        keys.current.set(identity, key);
      }
      const result = await api<T>(path, csrfToken, body === undefined ? 'GET' : 'POST', body, key);
      keys.current.delete(identity);
      return result;
    },
    [csrfToken],
  );
  const refresh = useCallback(async () => {
    const [b, h] = await Promise.all([
      request<Binding>('/agreements/' + agreementId + '/financial-binding'),
      request<{ items: History[]; nextCursor: string | null }>(
        '/agreements/' + agreementId + '/financial-transactions',
      ),
    ]);
    setBinding(b);
    setHistory(h.items);
    setCursor(h.nextCursor);
    setSeat((previous) => (b.allowedSeats.includes(previous) ? previous : (b.allowedSeats[0] ?? 'CUSTOMER')));
  }, [agreementId, request]);
  useEffect(() => {
    void refresh().catch((e) => setError(e instanceof Error ? e.message : 'Financial view unavailable'));
  }, [refresh]);
  async function run(fn: () => Promise<void>, reload = true) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Wallet request failed');
    } finally {
      if (reload) {
        try {
          await refresh();
        } catch (e) {
          setError((prior) => prior || (e instanceof Error ? e.message : 'Financial history refresh failed'));
        }
      }
      setBusy(false);
    }
  }
  const address = connection.address,
    chainCorrect = binding && connection.chainId === binding.chainId,
    proof = binding?.proofs.find((p) => p.seat === seat);
  const basePath = '/agreements/' + agreementId;
  if (!binding)
    return (
      <section>
        <h3>Agreement-bound financial authority</h3>
        <p role={error ? 'alert' : 'status'}>{error || 'Loading reviewed settlement configuration...'}</p>
        <button type="button" onClick={() => void run(refresh)}>
          Retry configuration
        </button>
      </section>
    );
  return (
    <section className="fields wallet-controls">
      <h3>Agreement-bound wallets and settlement</h3>
      <p className="notice">
        {binding.network.label} / {binding.network.symbol}. Local simulation and testnet funds are not real
        protection. No platform server holds your wallet key.
      </p>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <p>
        Network {binding.chainId}; token <code>{binding.network.token}</code>; escrow{' '}
        <code>{binding.escrow}</code>.
      </p>
      <details>
        <summary>Exact accepted terms and commitment</summary>
        <p className="mono">{binding.termsDigest}</p>
        <pre>{JSON.stringify(binding.terms, null, 2)}</pre>
      </details>
      {binding.allowedSeats.includes('CUSTOMER') && binding.registration && (
        <p>
          <a href={'/api/v1/agreements/' + agreementId + '/financial-escape-kit'} download>
            Download private settlement kit (recent MFA required)
          </a>
          . Retain every opening page. Separately download{' '}
          <a href="/downloads/customer-settlement.mjs" download>
            standalone customer CLI
          </a>
          ,{' '}
          <a href="/downloads/distribution.json" download>
            bundle digest
          </a>{' '}
          and{' '}
          <a href="/downloads/README.md" download>
            independent instructions
          </a>{' '}
          and{' '}
          <a href="/downloads/THIRD_PARTY_NOTICES.txt" download>
            third-party license notices
          </a>{' '}
          before an outage. The private kit contains salts and must not be published.
        </p>
      )}
      <label>
        Authorized agreement seat
        <select
          value={seat}
          onChange={(e) => {
            const next = e.target.value as Seat;
            setSeat(next);
            setAction(actions[next][0] ?? 'NOTICE');
            setPreview(null);
            setAck(false);
          }}
        >
          {binding.allowedSeats.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
      </label>
      {connection.status !== 'connected' ? (
        connectors.map((connector) => (
          <button
            type="button"
            key={connector.uid}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await connect.connectAsync({ connector });
              })
            }
          >
            Connect {connector.name}
          </button>
        ))
      ) : (
        <>
          <p>
            Connected wallet: <code>{address}</code>. Login authority is checked separately.
          </p>
          <button
            type="button"
            onClick={() => {
              disconnect.disconnect();
              setPreview(null);
              setAck(false);
            }}
          >
            Disconnect wallet
          </button>
        </>
      )}
      {address && !chainCorrect && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await switchChain.switchChainAsync({ chainId: binding.chainId as 31337 | 84532 | 8453 });
            })
          }
        >
          Switch wallet to network {binding.chainId}
        </button>
      )}
      <p>
        {proof
          ? 'Immutable ' + seat + ' wallet: ' + proof.address
          : 'This seat has no exact agreement-bound wallet proof yet.'}
      </p>
      {!proof && (
        <button
          type="button"
          disabled={busy || !address || !chainCorrect}
          onClick={() =>
            void run(async () => {
              if (!address) throw Error('Connect your wallet');
              const challenge = await request<{ id: string; message: string }>(
                basePath + '/financial-wallet-challenges',
                { seat, address },
              );
              const signature = await signMessage.signMessageAsync({ message: challenge.message });
              await request(basePath + '/financial-wallet-proofs', { challengeId: challenge.id, signature });
              setMessage('Ownership proven for this exact seat and terms; no funds authorized.');
            })
          }
        >
          Prove this wallet for this agreement
        </button>
      )}
      <label>
        <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />I reviewed the exact
        terms, network, action, amount, beneficiary and fees. Wallet approval may create an irreversible
        financial authorization.
      </label>
      {!binding.registration && ['VENDOR', 'CUSTOMER'].includes(seat) && (
        <>
          <label>
            Consent expiry, exact UTC seconds
            <input
              value={expiry}
              placeholder="2026-10-01T12:00:00Z"
              onChange={(e) => setExpiry(e.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={busy || !ack || !expiry}
            onClick={() =>
              void run(async () => {
                await request(basePath + '/financial-registration', { consentExpiry: expiry });
                setMessage('Registration prepared, awaiting both exact wallet consents.');
              })
            }
          >
            Prepare immutable registration
          </button>
        </>
      )}
      {binding.registration && (
        <>
          <p>
            Recorded consent seats: {binding.registration.consents.map((c) => c.seat).join(', ') || 'None'}.
            Recorded registration observations do not imply funding.
          </p>
          <details>
            <summary>Inspect exact on-chain terms</summary>
            <pre>{JSON.stringify(binding.registration.terms, null, 2)}</pre>
          </details>
          {['VENDOR', 'CUSTOMER'].includes(seat) &&
            !binding.registration.consents.some((c) => c.seat === seat) && (
              <button
                type="button"
                disabled={
                  busy || !ack || !chainCorrect || address?.toLowerCase() !== proof?.address.toLowerCase()
                }
                onClick={() =>
                  void run(async () => {
                    if (!binding.registration) throw Error('Registration unavailable');
                    const signature = await signTyped.signTypedDataAsync(
                      acceptanceTypedData(binding.chainId, binding.escrow, binding.registration.terms),
                    );
                    await request(basePath + '/financial-consents', { seat, signature });
                    setMessage('Exact financial consent recorded; no transaction submitted.');
                  })
                }
              >
                Sign exact financial consent
              </button>
            )}
          <label>
            Action
            <select
              value={actions[seat].includes(action) ? action : actions[seat][0]}
              onChange={(e) => {
                setAction(e.target.value);
                setPreview(null);
                setAck(false);
              }}
            >
              {actions[seat].map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Claim ID for notice, review, challenge or appeal
            <input
              value={claimId}
              onChange={(e) => {
                setClaimId(e.target.value);
                setPreview(null);
              }}
              placeholder="Use the assigned claim reference from Claims & decisions"
            />
          </label>
          <button
            type="button"
            disabled={busy || !proof}
            onClick={() =>
              void run(async () => {
                const selectedAction = actions[seat].includes(action) ? action : actions[seat][0];
                const p = await request<Preview>(basePath + '/financial-transactions', {
                  seat,
                  action: selectedAction,
                  ...(claimId ? { claimId } : {}),
                });
                setPreview(p);
                setIntentId(p.id);
                setAck(false);
                setMessage('Unsigned preview created; no transaction sent.');
              })
            }
          >
            Prepare and inspect transaction
          </button>
        </>
      )}
      {preview && (
        <div className="notice">
          <h4>Unsigned transaction preview</h4>
          <p>
            {preview.action} on {preview.environment} ({preview.chainId}); amount {preview.amountUnits}{' '}
            {preview.asset} integer base units. Recipient {preview.beneficiary}.
          </p>
          <p>
            Token {preview.tokenAddress}; escrow {preview.escrow}; from {preview.from}; estimated total fee{' '}
            {formatEther(BigInt(preview.estimatedTotalFeeWei))} ETH. Wallet must show final fees.
          </p>
          <details>
            <summary>Exact transaction data and terms digest</summary>
            <pre>{JSON.stringify(preview, null, 2)}</pre>
          </details>
          <button
            type="button"
            disabled={busy || !ack || !chainCorrect || address?.toLowerCase() !== preview.from.toLowerCase()}
            onClick={() =>
              void run(async () => {
                let sent: Hex | undefined;
                try {
                  const provider = (await connection.connector?.getProvider()) as EIP1193Provider | undefined;
                  if (!provider) throw new Error('Connected wallet provider unavailable');
                  sent = await broadcastExactWalletRequest(provider, {
                    from: preview.from,
                    to: preview.to,
                    data: preview.data,
                    gasUnits: preview.gasUnits,
                    chainId: preview.chainId as 31337 | 84532 | 8453,
                  });
                  setHash(sent);
                  setIntentId(preview.id);
                  await request('/financial-transactions/' + preview.id + '/broadcast', {
                    status: 'SUBMITTED',
                    hash: sent,
                  });
                  setPreview(null);
                  setMessage('Transaction broadcast, not finalized. Reconcile this hash; do not resend.');
                } catch (e) {
                  if (!sent) {
                    const rejected =
                      (e as { code?: number; cause?: { code?: number } })?.code === 4001 ||
                      (e as { cause?: { code?: number } })?.cause?.code === 4001;
                    await request('/financial-transactions/' + preview.id + '/broadcast', {
                      status: rejected ? 'REJECTED' : 'BROADCAST_UNKNOWN',
                    });
                    if (!rejected)
                      setMessage(
                        'Broadcast outcome unknown. Inspect wallet history and recover the existing hash; do not send again.',
                      );
                  } else
                    setMessage(
                      'Wallet returned ' +
                        sent +
                        '. Record and reconcile this existing hash; do not send again.',
                    );
                  setPreview(null);
                  throw e;
                }
              })
            }
          >
            Authorize this exact transaction in wallet
          </button>
        </div>
      )}
      <h4>Durable transaction history</h4>
      <p>
        Transaction finality is not a paid-claim assertion; claim payment requires current canonical event
        reconciliation. Stale observations must be refreshed.
      </p>
      <ul>
        {history.map((item) => (
          <li key={item.id}>
            <code>{item.id}</code> {item.action}: {item.submission};{' '}
            {item.observation?.state ?? 'NOT_OBSERVED'} {item.observation?.observedAt ?? ''}
            <button
              type="button"
              disabled={busy || !item.transactionHash}
              onClick={() =>
                void run(async () => {
                  const result = await request<{ displayState: string }>(
                    '/financial-transactions/' + item.id + '/reconcile',
                    {},
                  );
                  setMessage(result.displayState + '; inspect current claim settlement separately.');
                })
              }
            >
              Reconcile existing transaction
            </button>
            <button
              type="button"
              onClick={() => {
                setIntentId(item.id);
                setHash(item.transactionHash ?? '');
              }}
            >
              Select history item
            </button>
          </li>
        ))}
      </ul>
      {cursor && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const page = await request<{ items: History[]; nextCursor: string | null }>(
                basePath + '/financial-transactions?cursor=' + cursor,
              );
              setHistory((previous) => [...previous, ...page.items]);
              setCursor(page.nextCursor);
            }, false)
          }
        >
          Load more requests
        </button>
      )}
      <label>
        Existing intent ID
        <input value={intentId} onChange={(e) => setIntentId(e.target.value)} />
      </label>
      <label>
        Existing wallet transaction hash
        <input value={hash} onChange={(e) => setHash(e.target.value)} />
      </label>
      <label>
        Wallet outcome
        <select value={broadcastState} onChange={(e) => setBroadcastState(e.target.value)}>
          <option>SUBMITTED</option>
          <option>REPLACED</option>
          <option>CANCELLED</option>
        </select>
      </label>
      <button
        type="button"
        disabled={busy || !intentId || !/^0x[a-fA-F0-9]{64}$/.test(hash)}
        onClick={() =>
          void run(async () => {
            await request('/financial-transactions/' + intentId + '/broadcast', {
              status: broadcastState,
              hash,
            });
            const result = await request<{ displayState: string }>(
              '/financial-transactions/' + intentId + '/reconcile',
              {},
            );
            setMessage(result.displayState + '; no new transaction broadcast by this action.');
          })
        }
      >
        Record existing hash and reconcile
      </button>
      <button type="button" disabled={busy} onClick={() => void run(refresh)}>
        Refresh financial evidence
      </button>
    </section>
  );
}
export function FinancialAssignmentsPanel({ csrfToken }: { csrfToken: string }) {
  const [items, setItems] = useState<{ agreementId: string; termsVersion: number; seats: Seat[] }[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [selected, setSelected] = useState(''),
    [error, setError] = useState('');
  const load = useCallback(
    async (after?: string) => {
      try {
        const page = await api<{ items: typeof items; nextCursor: string | null }>(
          '/financial-assignments' + (after ? '?cursor=' + after : ''),
          csrfToken,
        );
        setItems((previous) => (after ? [...previous, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setError('');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Assignments unavailable');
      }
    },
    [csrfToken],
  );
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section className="surface">
      <div className="surface-body fields">
        <h2>Independent reviewer assignments</h2>
        <p>
          No vendor or customer organization membership is required or granted. Only explicitly assigned
          agreement references are listed.
        </p>
        {error && <p role="alert">{error}</p>}
        <button type="button" onClick={() => void load()}>
          Refresh assignments
        </button>
        <label>
          Assigned agreement
          <select value={selected} onChange={(e) => setSelected(e.target.value)}>
            <option value="">Choose an assigned agreement</option>
            {items.map((item) => (
              <option key={item.agreementId} value={item.agreementId}>
                {item.agreementId} - version {item.termsVersion} - {item.seats.join(', ')}
              </option>
            ))}
          </select>
        </label>
        {cursor && (
          <button type="button" onClick={() => void load(cursor)}>
            More assigned agreements
          </button>
        )}
        {selected && <FinancialBindingPanel agreementId={selected} csrfToken={csrfToken} />}
      </div>
    </section>
  );
}
