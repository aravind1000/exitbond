import pg from 'pg';
import { getAddress, type Hex } from 'viem';
import { type SettlementConfiguration, settlementClient, settlementNetwork } from './chain.ts';
import { FinancialBindingGateway } from './chain-binding.ts';

/** Operator configuration only. No customer-provided RPC URLs, server signing keys or approval flags. */
export async function runtimeSettlement(env: NodeJS.ProcessEnv = process.env) {
  if (!env.SETTLEMENT_ESCROW_ADDRESS && !env.SETTLEMENT_CHAIN_ID) return undefined;
  const chainId = Number(env.SETTLEMENT_CHAIN_ID);
  if (chainId !== 8453 && chainId !== 84532 && chainId !== 31337)
    throw new Error('EXPLICIT_ALLOWED_SETTLEMENT_NETWORK_REQUIRED');
  if (
    !env.FINANCE_DATABASE_URL ||
    !env.SETTLEMENT_ESCROW_ADDRESS ||
    !env.SETTLEMENT_PRIMARY_RPC_URL ||
    !env.SETTLEMENT_SECONDARY_RPC_URL
  )
    throw new Error('COMPLETE_SETTLEMENT_CONFIGURATION_REQUIRED');
  if (chainId === 31337 && (env.APP_ENV !== 'development' || !env.LOCAL_SIMULATION_TOKEN_ADDRESS))
    throw new Error('EXPLICIT_LOCAL_SIMULATION_REQUIRED');
  const pool = new pg.Pool({
    connectionString: env.FINANCE_DATABASE_URL,
    max: 4,
    connectionTimeoutMillis: 5000,
    application_name: 'exitbond-financial-authority',
  });
  try {
    const role = (
      await pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
      )
    ).rows[0];
    if (role?.rolname !== 'exitbond_finance' || role.rolsuper || role.rolbypassrls)
      throw new Error('DEDICATED_FINANCE_ROLE_REQUIRED');
    const escrow = getAddress(env.SETTLEMENT_ESCROW_ADDRESS);
    const deployment = (
      await pool.query<{ code_hash: Hex; deployment_block: string; token: string; environment: string }>(
        'SELECT code_hash,deployment_block,token,environment FROM escrow_deployments WHERE chain_id=$1 AND contract=$2',
        [chainId, escrow.toLowerCase()],
      )
    ).rows[0];
    if (!deployment) throw new Error('REVIEWED_NETWORK_DEPLOYMENT_REQUIRED');
    const config: SettlementConfiguration = {
      chainId,
      rpcUrl: env.SETTLEMENT_PRIMARY_RPC_URL,
      escrow,
      expectedEscrowCodeHash: deployment.code_hash,
      ...(chainId === 31337
        ? {
            localSimulation: {
              environment: 'development' as const,
              token: getAddress(env.LOCAL_SIMULATION_TOKEN_ADDRESS ?? ''),
            },
          }
        : {}),
    };
    const network = settlementNetwork(config);
    if (network.token.toLowerCase() !== deployment.token || network.label !== deployment.environment)
      throw new Error('REGISTERED_ASSET_CONFIGURATION_MISMATCH');
    settlementClient(config);
    settlementClient({ ...config, rpcUrl: env.SETTLEMENT_SECONDARY_RPC_URL });
    const gateway = new FinancialBindingGateway(config, env.SETTLEMENT_SECONDARY_RPC_URL);
    return {
      gateway,
      financePool: pool,
      publicOrigin: env.WEB_ORIGIN,
      config,
      deployment,
      secondaryRpcUrl: env.SETTLEMENT_SECONDARY_RPC_URL,
      close: () => pool.end(),
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
