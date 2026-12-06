import { parseUnits } from 'viem'
import { loadNetwork, type NetworkConfig } from '@config'
import { EnvError, envBool, envInt, envString, rpcFor, parsePrivateKey, resolveVault, type Env, type VaultTarget } from '@phoenix/common'

export interface ApiConfig {
  cfg: NetworkConfig
  target: VaultTarget
  host: string
  port: number
  operatorKey: `0x${string}` | null
  agentToken: string | undefined
  monitorUrl: string | null
  internalSecret: string | undefined
  /** The agent id registered for this vault's operator, if the owner set one. */
  agentId: string | null
  /** An https gateway ending in /ipfs/ used to load ipfs:// registration files. */
  ipfsGateway: string | undefined
  /** The RPC URL to read the chain through. It may carry a token, so it is also listed in `secrets`. */
  rpcUrl: string
  trust: {
    /** Refuse a payment whose payee names no registered agent. */
    requireAgent: boolean
    /** When set, only these reviewers count toward an agent's score. */
    trustedClients: `0x${string}`[] | null
    /** Extra feedback tags to read, as { name: 'percent' | 'binary' }, on top of the built-in ones. */
    extraTags: Record<string, 'percent' | 'binary'>
  }
  payRate: { max: number; windowMs: number }
  idempotencyFile: string
  /** Payments waiting for the owner are kept here, so a restart does not lose them. */
  approvalsFile: string
  approvals: { ttlMs: number; maxPending: number }
  x402: {
    /** USDC base units. */
    maxPerCall: bigint
    sessionBudget: bigint
    maxDeposit: bigint
    /** HBAR (tinybar) the buyer account always keeps for its own fees. */
    hederaReserve: bigint
    allowUnknownSellers: boolean
    /** Where the paywall publishes its sales, so the dashboard can show earnings. Null hides them. */
    paywallUrl: string | null
  }
  secrets: string[]
}

/** An amount from the environment in the network's asset, as base units. Strict: bad text stops the start. */
function envAmount(env: Env, name: string, fallback: string, decimals: number): bigint {
  const raw = envString(env, name) ?? fallback
  if (!new RegExp(`^\\d{1,9}(\\.\\d{1,${decimals}})?$`).test(raw)) throw new EnvError(`${name} must be an amount such as ${fallback}`)
  const units = parseUnits(raw, decimals)
  if (units <= 0n) throw new EnvError(`${name} must be above zero`)
  return units
}

export function loadApiConfig(env: Env): ApiConfig {
  const cfg = loadNetwork(env)
  const x402Hedera = cfg.x402?.kind === 'hedera-exact'
  const x402Decimals = x402Hedera ? 8 : 6
  const target = resolveVault(cfg, env)
  const operatorRaw = envString(env, 'OPERATOR_PRIVATE_KEY')
  const agentToken = envString(env, 'API_AGENT_TOKEN')
  const internalSecret = envString(env, 'MONITOR_INTERNAL_SECRET')
  const monitorUrl = envString(env, 'MONITOR_URL') ?? 'http://127.0.0.1:8787'
  const rpc = rpcFor(cfg, env)
  const trustedRaw = envString(env, 'TRUST_FEEDBACK_CLIENTS')
  const trustedClients = trustedRaw
    ? trustedRaw.split(',').map((a) => a.trim()).filter((a) => a.length > 0)
    : null
  if (trustedClients?.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(a))) {
    throw new EnvError('TRUST_FEEDBACK_CLIENTS must be a comma-separated list of addresses')
  }
  const extraTags: Record<string, 'percent' | 'binary'> = {}
  for (const part of (envString(env, 'TRUST_FEEDBACK_TAGS') ?? '').split(',').map((x) => x.trim()).filter((x) => x.length > 0)) {
    const [name, kind] = part.split(':')
    if (!name || (kind !== 'percent' && kind !== 'binary')) {
      throw new EnvError('TRUST_FEEDBACK_TAGS must look like "payment_reliability:percent,reachable:binary"')
    }
    extraTags[name] = kind
  }
  const agentId = envString(env, 'PHOENIX_AGENT_ID')
  if (agentId !== undefined && !/^\d{1,18}$/.test(agentId)) throw new EnvError('PHOENIX_AGENT_ID must be a whole number')
  return {
    agentId: agentId ?? null,
    ipfsGateway: envString(env, 'IPFS_GATEWAY_URL'),
    rpcUrl: rpc.url,
    trust: { requireAgent: envBool(env, 'TRUST_REQUIRE_AGENT', false), trustedClients: trustedClients as `0x${string}`[] | null, extraTags },
    cfg,
    target,
    host: envString(env, 'API_HOST') ?? '127.0.0.1',
    port: envInt(env, 'API_PORT', 8788, { min: 0, max: 65535 }),
    operatorKey: operatorRaw ? parsePrivateKey(operatorRaw, 'OPERATOR_PRIVATE_KEY') : null,
    agentToken,
    monitorUrl,
    internalSecret,
    payRate: {
      max: envInt(env, 'API_PAY_RATE_MAX', 30, { min: 1 }),
      windowMs: envInt(env, 'API_PAY_RATE_WINDOW_MINUTES', 1, { min: 1 }) * 60_000,
    },
    idempotencyFile: envString(env, 'API_STATE_FILE') ?? `services/api/.state/${cfg.name}.json`,
    approvalsFile: envString(env, 'API_APPROVALS_FILE') ?? `services/api/.state/${cfg.name}.approvals.json`,
    // Amounts are in the asset the network pays x402 in: USDC on Arc, HBAR on Hedera.
    x402: {
      maxPerCall: envAmount(env, 'X402_MAX_PER_CALL', x402Hedera ? '0.5' : '0.05', x402Decimals),
      sessionBudget: envAmount(env, 'X402_SESSION_BUDGET', x402Hedera ? '5' : '1', x402Decimals),
      maxDeposit: envAmount(env, 'X402_MAX_DEPOSIT', '5', x402Decimals),
      hederaReserve: envAmount(env, 'X402_HEDERA_RESERVE', '1', 8),
      allowUnknownSellers: envBool(env, 'X402_ALLOW_UNKNOWN_SELLERS', false),
      paywallUrl: envString(env, 'PAYWALL_URL') ?? 'http://127.0.0.1:8789',
    },
    approvals: {
      ttlMs: envInt(env, 'APPROVAL_TTL_MINUTES', 30, { min: 1, max: 1440 }) * 60_000,
      maxPending: envInt(env, 'APPROVAL_MAX_PENDING', 10, { min: 1, max: 100 }),
    },
    secrets: [operatorRaw, agentToken, internalSecret, envString(env, 'PHOENIX_RPC_URL'), rpc.secret ? rpc.url : undefined].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    ),
  }
}
