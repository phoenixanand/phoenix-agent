import { arcTestnet } from './arc-testnet'
import { hederaTestnet } from './hedera-testnet'
import { local } from './local'
import type { NetworkConfig, NetworkName } from './types'

export type * from './types'

export type EnvLike = Record<string, string | undefined>

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export const NETWORKS: Readonly<Record<NetworkName, NetworkConfig>> = {
  'arc-testnet': arcTestnet,
  'hedera-testnet': hederaTestnet,
  local,
}

export const NETWORK_NAMES = Object.keys(NETWORKS) as NetworkName[]

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/

export function isNetworkName(value: string): value is NetworkName {
  return (NETWORK_NAMES as string[]).includes(value)
}

function defaultEnv(): EnvLike {
  return typeof process !== 'undefined' ? process.env : {}
}

/**
 * Pick the active network. Fails closed: an unset or unknown name throws instead of
 * falling back to a default chain. Browser code passes its own env object.
 */
export function loadNetwork(env: EnvLike = defaultEnv(), key = 'PHOENIX_NETWORK'): NetworkConfig {
  const name = env[key]?.trim()
  if (!name) {
    throw new ConfigError(`${key} is not set. Use one of: ${NETWORK_NAMES.join(', ')}`)
  }
  if (!isNetworkName(name)) {
    throw new ConfigError(`${key}="${name}" is not a known network. Use one of: ${NETWORK_NAMES.join(', ')}`)
  }
  return applyOverrides(NETWORKS[name], env)
}

/** Optional private RPC (PHOENIX_RPC_URL) and local test token (PHOENIX_STABLECOIN_ADDRESS). */
function applyOverrides(base: NetworkConfig, env: EnvLike): NetworkConfig {
  let next = base
  const rpc = env.PHOENIX_RPC_URL?.trim()
  if (rpc) {
    let url: URL
    try {
      url = new URL(rpc)
    } catch {
      throw new ConfigError('PHOENIX_RPC_URL is not a valid URL')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ConfigError('PHOENIX_RPC_URL must use http or https')
    }
    next = { ...next, rpcUrl: rpc }
  }
  const token = env.PHOENIX_STABLECOIN_ADDRESS?.trim()
  if (token) {
    if (next.name !== 'local') {
      throw new ConfigError('PHOENIX_STABLECOIN_ADDRESS may only override the local network')
    }
    if (!ADDRESS_RE.test(token)) throw new ConfigError('PHOENIX_STABLECOIN_ADDRESS is not a valid address')
    next = { ...next, stablecoin: { ...next.stablecoin, address: token } }
  }
  validateConfig(next)
  return next
}

/** Structural checks only. A null value is allowed here and rejected by the require* helpers. */
export function validateConfig(cfg: NetworkConfig): void {
  const fail = (msg: string): never => {
    throw new ConfigError(`${cfg.name}: ${msg}`)
  }
  if (!Number.isInteger(cfg.chainId) || cfg.chainId <= 0) fail('chainId must be a positive integer')
  if (!/^https?:\/\//.test(cfg.rpcUrl)) fail('rpcUrl must be an http(s) URL')
  for (const p of [cfg.explorerTxPath, cfg.explorerAddressPath]) {
    if (!p.startsWith('/') || !p.endsWith('/')) fail('explorer paths must start and end with "/"')
  }
  if (cfg.explorerUrl !== null && !/^https:\/\/[^/]+(\/[^/]+)*$/.test(cfg.explorerUrl)) {
    fail('explorerUrl must be an https URL without a trailing slash')
  }
  const { nativeToken: n, stablecoin: s } = cfg
  for (const d of [n.decimals, n.sdkDecimals, s.decimals]) {
    if (!Number.isInteger(d) || d < 0 || d > 36) fail('decimals must be integers between 0 and 36')
  }
  if (n.sdkDecimals > n.decimals) fail('nativeToken.sdkDecimals cannot exceed nativeToken.decimals')
  if (s.address !== null && !ADDRESS_RE.test(s.address)) fail('stablecoin.address is not a valid address')
  if (s.standard === 'HTS' && s.htsTokenId === null) fail('an HTS stablecoin needs htsTokenId')
  if (s.htsTokenId !== null && !/^0\.0\.\d+$/.test(s.htsTokenId)) fail('htsTokenId must look like 0.0.123')
  if (cfg.registries) {
    for (const k of ['identity', 'reputation', 'validation'] as const) {
      if (!ADDRESS_RE.test(cfg.registries[k])) fail(`registries.${k} is not a valid address`)
    }
  }
  if (!Number.isInteger(cfg.rpc.maxLogRange) || cfg.rpc.maxLogRange < 1) fail('rpc.maxLogRange must be >= 1')
  if (!Number.isInteger(cfg.rpc.pollIntervalMs) || cfg.rpc.pollIntervalMs < 250) {
    fail('rpc.pollIntervalMs must be >= 250')
  }
  if (cfg.x402?.kind === 'gateway-nanopayments' && !cfg.features.gatewayNanopayments) {
    fail('x402 kind gateway-nanopayments needs features.gatewayNanopayments')
  }
  if (cfg.x402?.facilitatorUrl && !/^https:\/\//.test(cfg.x402.facilitatorUrl)) {
    fail('x402.facilitatorUrl must be https')
  }
  if (cfg.faucetUrl !== null && !/^https:\/\//.test(cfg.faucetUrl)) fail('faucetUrl must be https')
  if (cfg.mirrorNodeUrl !== null && !/^https:\/\//.test(cfg.mirrorNodeUrl)) fail('mirrorNodeUrl must be https')
  if (cfg.x402?.kind === 'hedera-exact' && cfg.mirrorNodeUrl === null) fail('x402 kind hedera-exact needs mirrorNodeUrl')
}

// ---- require* helpers: a null value on a path that needs it is an error, never a guess ----

export function requireStablecoinAddress(cfg: NetworkConfig): string {
  if (cfg.stablecoin.address === null) {
    throw new ConfigError(`${cfg.name}: stablecoin address is not set. Deploy or verify it first.`)
  }
  return cfg.stablecoin.address
}

export function requireRegistries(cfg: NetworkConfig) {
  if (cfg.registries === null) throw new ConfigError(`${cfg.name}: ERC-8004 registries are not configured`)
  return cfg.registries
}

export function requireX402(cfg: NetworkConfig) {
  if (cfg.x402 === null || cfg.x402.facilitatorUrl === null) {
    throw new ConfigError(`${cfg.name}: x402 is not configured (facilitator unverified)`)
  }
  return { ...cfg.x402, facilitatorUrl: cfg.x402.facilitatorUrl }
}

/** Resolved description of what the vault pays in. The ERC-20 path needs an address; native does not. */
export function requirePaymentAsset(cfg: NetworkConfig) {
  if (cfg.paymentAsset === 'native') {
    return {
      kind: 'native' as const,
      symbol: cfg.nativeToken.symbol,
      evmDecimals: cfg.nativeToken.decimals,
      sdkDecimals: cfg.nativeToken.sdkDecimals,
    }
  }
  return {
    kind: 'erc20' as const,
    symbol: cfg.stablecoin.symbol,
    decimals: cfg.stablecoin.decimals,
    address: requireStablecoinAddress(cfg),
  }
}

// ---- explorer links, always generated from config ----

function joinUrl(cfg: NetworkConfig, path: string, value: string): string | null {
  if (cfg.explorerUrl === null) return null
  return `${cfg.explorerUrl}${path}${value}`
}

export function txUrl(cfg: NetworkConfig, hash: string): string | null {
  if (!TX_HASH_RE.test(hash)) throw new ConfigError('txUrl: not a 32-byte transaction hash')
  return joinUrl(cfg, cfg.explorerTxPath, hash)
}

export function addressUrl(cfg: NetworkConfig, address: string): string | null {
  if (!ADDRESS_RE.test(address)) throw new ConfigError('addressUrl: not an address')
  return joinUrl(cfg, cfg.explorerAddressPath, address)
}

// ---- what the active network can do, for the dashboard and services ----

export interface Capabilities {
  identity: boolean
  reputation: boolean
  approvals: boolean
  x402: boolean
  gatewayNanopayments: boolean
}

export function capabilities(cfg: NetworkConfig): Capabilities {
  return {
    identity: cfg.registries !== null,
    reputation: cfg.registries !== null,
    approvals: true,
    x402: cfg.x402 !== null && cfg.x402.facilitatorUrl !== null,
    gatewayNanopayments: cfg.features.gatewayNanopayments,
  }
}
